/**
 * Minimal zero-dependency standard 5-field cron parser (UTC/local Date semantics).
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

export function nextCronTimeMs(expr: string, afterMs: number): number {
  const cron = parseCronExpression(expr);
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
