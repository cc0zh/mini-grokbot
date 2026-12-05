import {
  type BotId,
  httpEndpoints,
  type SseEvent,
  type SseEventName,
  type SubmitRun,
  type SubmittedRun,
  sseEvents,
  type ThreadSnapshot,
} from "../contracts/index.js";

export class RequestError extends Error {
  constructor(readonly status: number) {
    super(`HTTP ${status}`);
  }
}

export function createClient(request: typeof fetch, accessToken?: string) {
  const { workspace, thread, submitRun, events } = httpEndpoints;
  const path = (pattern: string, id: string) =>
    pattern.replace(":threadId", encodeURIComponent(id));
  const get = async (url: string, options: RequestInit = {}) => {
    const headers = new Headers(options.headers);
    if (accessToken) headers.set("Authorization", `Bearer ${accessToken}`);
    const response = await request(url, {
      cache: "no-store",
      signal: AbortSignal.timeout(10_000),
      ...options,
      headers,
    });
    if (!response.ok) throw new RequestError(response.status);
    return response;
  };

  return {
    workspace: async () => workspace.json[200].parse(await (await get(workspace.path)).json()),
    snapshot: async (id: string) =>
      thread.json[200].parse(await (await get(path(thread.path, id))).json()),
    submit: async (id: string, body: SubmitRun) =>
      submitRun.json[202].parse(
        await (
          await get(path(submitRun.path, id), {
            method: submitRun.method,
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(submitRun.request.body.parse(body)),
          })
        ).json(),
      ),
    events: (id: string, cursor: number, epoch: string, signal: AbortSignal) =>
      get(path(events.path, id), {
        headers: { Accept: events.sse[200].contentType, "Last-Event-ID": `${epoch}:${cursor}` },
        signal,
      }),
  };
}

export type Client = ReturnType<typeof createClient>;

// A clean EOF reports the number of named events, not comments. T2 signals an
// expired cursor with a comment followed by EOF; a transport error is different.
export async function readEvents(
  response: Response,
  receive: (frame: SseEvent) => boolean,
  touch: () => void,
  expectedEpoch?: string,
) {
  if (!response.body || !response.headers.get("Content-Type")?.startsWith("text/event-stream")) {
    throw new Error("Invalid event stream");
  }

  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let count = 0;
  let line = "";
  let afterCR = false;
  let name = "";
  let id = "";
  let data: string[] = [];

  function consume() {
    if (line === "") {
      const event = name as SseEventName;
      const fields = { name, id, data };
      [name, id, data] = ["", "", []];
      if (!fields.data.length) return true;
      const [epoch, rawSequence, extra] = fields.id.split(":");
      const sequence = Number(rawSequence);
      if (
        !epoch ||
        extra !== undefined ||
        !/^\d+$/.test(rawSequence ?? "") ||
        !Number.isSafeInteger(sequence) ||
        sequence < 1 ||
        (expectedEpoch && epoch !== expectedEpoch)
      ) {
        throw new Error("Invalid event id");
      }
      if (!Object.hasOwn(sseEvents, event)) throw new Error("Invalid event name");
      const payload = sseEvents[event].parse(JSON.parse(fields.data.join("\n")));
      count += 1;
      return receive({ id: sequence, event, data: payload } as SseEvent);
    }
    const colon = line.indexOf(":");
    const field = colon < 0 ? line : line.slice(0, colon);
    const value = colon < 0 ? "" : line.slice(colon + 1).replace(/^ /, "");
    if (field === "event") name = value;
    if (field === "id") id = value;
    if (field === "data") data.push(value);
    return true;
  }

  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) return count;
      touch();
      for (const char of next.value) {
        if (char === "\n" && afterCR) {
          afterCR = false;
          continue;
        }
        afterCR = char === "\r";
        if (char === "\r" || char === "\n") {
          if (!consume()) return count;
          line = "";
        } else line += char;
      }
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

export function applyReceipt(
  snapshot: ThreadSnapshot,
  { run, input }: SubmittedRun,
): ThreadSnapshot {
  const latest = snapshot.latestRun;
  const isOlderThanSnapshot =
    latest !== null &&
    (latest.handoffChainId === run.handoffChainId
      ? latest.hop >= run.hop
      : latest.startedAt > run.startedAt);
  return {
    ...snapshot,
    latestRun: isOlderThanSnapshot ? latest : run,
    messages: snapshot.messages.some(({ id }) => id === input.id)
      ? snapshot.messages
      : [...snapshot.messages, input],
    drafts: isOlderThanSnapshot
      ? snapshot.drafts
      : snapshot.drafts.filter(({ runId }) => runId === run.id && run.status === "running"),
  };
}

export function applyEvent(snapshot: ThreadSnapshot, frame: SseEvent): ThreadSnapshot {
  if (frame.id <= snapshot.eventCursor) return snapshot;
  const next = { ...snapshot, eventCursor: frame.id };
  const run = next.latestRun;
  const matches = (runId: string, botId?: BotId) =>
    next.drafts.filter((draft) => draft.runId !== runId || (botId && draft.botId !== botId));

  switch (frame.event) {
    case "run.accepted":
      return applyReceipt(next, frame.data);
    case "run.bot_started":
      if (run?.status === "running" && run.id === frame.data.runId) {
        next.latestRun = { ...run, activeBotId: frame.data.botId };
      }
      break;
    case "run.text_delta": {
      const { runId, botId, text } = frame.data;
      if (run?.status !== "running" || run.id !== runId) break;
      const previous = next.drafts.find((draft) => draft.runId === runId && draft.botId === botId);
      next.drafts = [
        ...matches(runId, botId),
        { runId, botId, text: (previous?.text ?? "") + text },
      ];
      break;
    }
    case "run.tool_started":
    case "run.tool_finished":
      // Tool progress is intentionally ephemeral and absent from snapshots.
      break;
    case "message.committed": {
      const message = frame.data;
      if (!next.messages.some(({ id }) => id === message.id)) {
        next.messages = [...next.messages, message];
      }
      if (message.author === "bot") next.drafts = matches(message.runId, message.botId);
      break;
    }
    case "run.completed":
      next.latestRun = frame.data.nextRun ?? frame.data.run;
      next.page = frame.data.page ?? snapshot.page;
      next.drafts = matches(frame.data.run.id);
      if (frame.data.nextRun)
        next.drafts = next.drafts.filter(({ runId }) => runId === frame.data.nextRun?.id);
      break;
    case "run.failed":
      next.latestRun = frame.data;
      next.drafts = matches(frame.data.id);
      break;
  }
  return next;
}
