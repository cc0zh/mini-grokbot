/**
 * Minimal zero-dependency standard 5-field cron parser (local Date or IANA timezone via native Intl).
 * Format: minute(0-59) hour(0-23) day-of-month(1-31) month(1-12) day-of-week(0-7, 7=0)
 * Supports: wildcard, step, N, N-M, N-M/step, comma-separated lists.
 */

export interface ParsedCron {
  readonly minutes: Set<number>;
  readonly hours: Set<number>;
  readonly doms: Set<number>;
  readonly months: Set<number>;
  readonly dows: Set<number>;
  readonly domWildcard: boolean;
  readonly dowWildcard: boolean;
}

function parseField(
  field: string,
  min: number,
  max: number,
  normalize?: (v: number) => number,
): Set<number> {
  const values = new Set<number>();
  const parts = field.split(",");
  for (const rawPart of parts) {
    const part = rawPart.trim();
    if (!part) throw new Error(`Invalid cron field segment in "${field}"`);
    const [rangePart, stepStr] = part.split("/");
    if (part.split("/").length > 2) {
      throw new Error(`Invalid cron step syntax in "${part}"`);
    }
    const step = stepStr === undefined ? 1 : Number(stepStr);
    if (!Number.isInteger(step) || step <= 0) {
      throw new Error(`Invalid cron step value "${stepStr}"`);
    }

    let start = min;
    let end = max;
    if (rangePart === "*") {
      start = min;
      end = max;
    } else if (rangePart?.includes("-")) {
      const bounds = rangePart.split("-");
      if (bounds.length !== 2) throw new Error(`Invalid cron range "${rangePart}"`);
      start = Number(bounds[0]);
      end = Number(bounds[1]);
      if (!Number.isInteger(start) || !Number.isInteger(end) || start > end) {
        throw new Error(`Invalid cron range "${rangePart}"`);
      }
      if (start < min || end > max) {
        throw new Error(`Cron value out of range [${min}, ${max}] in "${rangePart}"`);
      }
    } else {
      const n = Number(rangePart);
      if (!Number.isInteger(n) || n < min || n > max) {
        throw new Error(`Cron value out of range [${min}, ${max}] in "${rangePart}"`);
      }
      start = n;
      end = stepStr !== undefined ? max : n;
    }

    for (let v = start; v <= end; v += step) {
      values.add(normalize ? normalize(v) : v);
    }
  }
  if (values.size === 0) throw new Error(`Empty cron field "${field}"`);
  return values;
}

export function parseCronExpression(expr: string): ParsedCron {
  const trimmed = expr.trim();
  const fields = trimmed.split(/\s+/);
  if (fields.length !== 5) {
    throw new Error(`Cron expression must have exactly 5 fields, got ${fields.length}: "${expr}"`);
  }
  const [minF, hourF, domF, monthF, dowF] = fields as [string, string, string, string, string];
  return {
    minutes: parseField(minF, 0, 59),
    hours: parseField(hourF, 0, 23),
    doms: parseField(domF, 1, 31),
    months: parseField(monthF, 1, 12),
    dows: parseField(dowF, 0, 7, (v) => (v === 7 ? 0 : v)),
    domWildcard: domF === "*",
    dowWildcard: dowF === "*",
  };
}

const WEEKDAY_MAP: Readonly<Record<string, number>> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

interface ZonedCalendarParts {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly hour: number;
  readonly minute: number;
  readonly dow: number;
}

function createZonedFormatter(timeZone: string): Intl.DateTimeFormat {
  return new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    weekday: "short",
    hourCycle: "h23",
  });
}

function getZonedCalendarParts(ms: number, formatter: Intl.DateTimeFormat): ZonedCalendarParts {
  const parts = formatter.formatToParts(new Date(ms));
  let year = 0;
  let month = 0;
  let day = 0;
  let hour = 0;
  let minute = 0;
  let dow = 0;
  for (const part of parts) {
    if (part.type === "year") year = Number(part.value);
    else if (part.type === "month") month = Number(part.value);
    else if (part.type === "day") day = Number(part.value);
    else if (part.type === "hour") hour = Number(part.value) % 24;
    else if (part.type === "minute") minute = Number(part.value);
    else if (part.type === "weekday") dow = WEEKDAY_MAP[part.value] ?? 0;
  }
  return { year, month, day, hour, minute, dow };
}

function nextCronTimeMsInTimeZone(cron: ParsedCron, afterMs: number, timeZone: string): number {
  const formatter = createZonedFormatter(timeZone);
  // Start at the next whole minute strictly after afterMs.
  let ts = Math.floor(afterMs / 60_000) * 60_000 + 60_000;
  const startParts = getZonedCalendarParts(ts, formatter);
  const limitYear = startParts.year + 4;

  while (true) {
    const p = getZonedCalendarParts(ts, formatter);
    if (p.year > limitYear) break;

    if (!cron.months.has(p.month)) {
      if (p.day < 27) {
        ts += (27 - p.day) * 86_400_000;
      } else if (p.hour < 21) {
        ts += (21 - p.hour) * 3_600_000;
      } else {
        ts += (60 - p.minute) * 60_000;
      }
      continue;
    }

    const domMatch = cron.doms.has(p.day);
    const dowMatch = cron.dows.has(p.dow);
    const dayMatches =
      cron.domWildcard || cron.dowWildcard ? domMatch && dowMatch : domMatch || dowMatch;
    if (!dayMatches) {
      if (p.hour < 21) {
        ts += (21 - p.hour) * 3_600_000;
      } else {
        ts += (60 - p.minute) * 60_000;
      }
      continue;
    }

    if (!cron.hours.has(p.hour)) {
      // Advance at most 30 minutes so 30-min DST transitions cannot skip a matching hour boundary.
      const stepMinutes = p.minute < 30 ? 30 - p.minute : 60 - p.minute;
      ts += stepMinutes * 60_000;
      continue;
    }

    if (!cron.minutes.has(p.minute)) {
      ts += 60_000;
      continue;
    }

    return ts;
  }

  throw new Error(`Unable to compute next run time for cron expression in timeZone "${timeZone}"`);
}

export function nextCronTimeMs(expr: string, afterMs: number, timeZone?: string): number {
  const cron = parseCronExpression(expr);
  const trimmedTz = timeZone?.trim();
  if (trimmedTz) {
    return nextCronTimeMsInTimeZone(cron, afterMs, trimmedTz);
  }

  const d = new Date(afterMs);
  d.setSeconds(0, 0);
  d.setMinutes(d.getMinutes() + 1);

  const limitYear = d.getFullYear() + 4;
  while (d.getFullYear() <= limitYear) {
    const month = d.getMonth() + 1;
    if (!cron.months.has(month)) {
      d.setMonth(d.getMonth() + 1, 1);
      d.setHours(0, 0, 0, 0);
      continue;
    }

    const domMatch = cron.doms.has(d.getDate());
    const dowMatch = cron.dows.has(d.getDay());
    const dayMatches =
      cron.domWildcard || cron.dowWildcard ? domMatch && dowMatch : domMatch || dowMatch;
    if (!dayMatches) {
      d.setDate(d.getDate() + 1);
      d.setHours(0, 0, 0, 0);
      continue;
    }

    if (!cron.hours.has(d.getHours())) {
      d.setHours(d.getHours() + 1, 0, 0, 0);
      continue;
    }

    if (!cron.minutes.has(d.getMinutes())) {
      d.setMinutes(d.getMinutes() + 1, 0, 0);
      continue;
    }

    return d.getTime();
  }

  throw new Error(`Unable to compute next run time for cron expression: "${expr}"`);
}
