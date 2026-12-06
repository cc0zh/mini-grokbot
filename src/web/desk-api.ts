import {
  type CreateTopicBody,
  type DeskResolveAttentionDecision,
  type DeskSendMessageBody,
  type DeskSseEvent,
  deskSseEvents,
  httpEndpoints,
} from "../contracts/index.js";
import { ApiError } from "./api.js";
import { RequestError } from "./client.js";

export function createDeskApi(request: typeof fetch, accessToken?: string) {
  const {
    deskSnapshot,
    createTopic,
    deskSession,
    deskSendMessage,
    deskResolveAttention,
    deskHandBackWorker,
    deskStopWorker,
    deskGetPage,
    deskEvents,
  } = httpEndpoints;

  async function call<T>(
    method: string,
    path: string,
    body?: unknown,
    errorSchemas?: Record<
      number,
      { safeParse: (v: unknown) => { success: boolean; data?: unknown } }
    >,
  ): Promise<T> {
    const headers = new Headers();
    if (accessToken) headers.set("Authorization", `Bearer ${accessToken}`);
    if (body !== undefined) headers.set("Content-Type", "application/json");
    const response = await request(path, {
      method,
      headers,
      body: body === undefined ? null : JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
      cache: "no-store",
    });
    const data: unknown = await response.json().catch(() => null);
    if (!response.ok) {
      const schema = errorSchemas?.[response.status];
      const parsed = schema?.safeParse(data);
      const errObj =
        parsed?.success && parsed.data && typeof parsed.data === "object" && "error" in parsed.data
          ? (parsed.data as { error?: { code?: unknown } }).error
          : undefined;
      if (typeof errObj?.code === "string") {
        throw new ApiError(response.status, errObj.code);
      }
      throw new RequestError(response.status);
    }
    return data as T;
  }

  return {
    async getDeskSnapshot() {
      const data = await call(deskSnapshot.method, deskSnapshot.path, undefined, deskSnapshot.json);
      return deskSnapshot.json[200].parse(data);
    },

    async createTopic(body: CreateTopicBody) {
      const validBody = createTopic.request.body.parse(body);
      const data = await call(createTopic.method, createTopic.path, validBody, createTopic.json);
      return createTopic.json[201].parse(data);
    },

    async getSessionSnapshot(threadId: string) {
      const data = await call(
        deskSession.method,
        deskSession.path.replace(":threadId", encodeURIComponent(threadId)),
        undefined,
        deskSession.json,
      );
      return deskSession.json[200].parse(data);
    },

    async sendMessage(threadId: string, body: DeskSendMessageBody) {
      const validBody = deskSendMessage.request.body.parse(body);
      const data = await call(
        deskSendMessage.method,
        deskSendMessage.path.replace(":threadId", encodeURIComponent(threadId)),
        validBody,
        deskSendMessage.json,
      );
      return deskSendMessage.json[200].parse(data);
    },

    async resolveAttention(attentionId: string, decision: DeskResolveAttentionDecision) {
      const validBody = deskResolveAttention.request.body.parse({ decision });
      const data = await call(
        deskResolveAttention.method,
        deskResolveAttention.path.replace(":attentionId", encodeURIComponent(attentionId)),
        validBody,
        deskResolveAttention.json,
      );
      return deskResolveAttention.json[200].parse(data);
    },

    async handBackWorker(workerId: string) {
      const data = await call(
        deskHandBackWorker.method,
        deskHandBackWorker.path.replace(":workerId", encodeURIComponent(workerId)),
        undefined,
        deskHandBackWorker.json,
      );
      return deskHandBackWorker.json[200].parse(data);
    },

    async stopWorker(workerId: string) {
      const data = await call(
        deskStopWorker.method,
        deskStopWorker.path.replace(":workerId", encodeURIComponent(workerId)),
        undefined,
        deskStopWorker.json,
      );
      return deskStopWorker.json[200].parse(data);
    },

    async getPage(pageId: string) {
      const data = await call(
        deskGetPage.method,
        deskGetPage.path.replace(":pageId", encodeURIComponent(pageId)),
        undefined,
        deskGetPage.json,
      );
      return deskGetPage.json[200].parse(data);
    },

    async *subscribeDeskEvents(
      epoch: string,
      cursor: number,
      signal: AbortSignal,
    ): AsyncGenerator<DeskSseEvent> {
      const headers = new Headers({ Accept: "text/event-stream" });
      if (accessToken) headers.set("Authorization", `Bearer ${accessToken}`);
      if (cursor > 0) headers.set("Last-Event-ID", `${epoch}:${cursor}`);
      const response = await request(deskEvents.path, { headers, signal, cache: "no-store" });
      if (!response.ok || !response.body) {
        throw new RequestError(response.status || 500);
      }
      const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
      let buffer = "";
      let eventName = "";
      let eventId = "";
      let dataLines: string[] = [];

      const flush = (): DeskSseEvent | undefined => {
        if (!dataLines.length || !eventName || !eventId) {
          eventName = "";
          eventId = "";
          dataLines = [];
          return undefined;
        }
        const match = /^(?:[^:]+:)?(\d+)$/.exec(eventId.trim());
        const id = match ? Number(match[1]) : 0;
        const name = eventName.trim() as keyof typeof deskSseEvents;
        const payload = dataLines.join("\n");
        eventName = "";
        eventId = "";
        dataLines = [];
        if (!(name in deskSseEvents) || !id) return undefined;
        const parsed = deskSseEvents[name].parse(JSON.parse(payload));
        return { id, event: name, data: parsed } as DeskSseEvent;
      };

      while (!signal.aborted) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += value;
        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop() ?? "";
        for (const line of lines) {
          if (line === "") {
            const evt = flush();
            if (evt) yield evt;
            continue;
          }
          if (line.startsWith(":")) continue;
          const idx = line.indexOf(":");
          const field = idx === -1 ? line : line.slice(0, idx);
          const rawVal = idx === -1 ? "" : line.slice(idx + 1).replace(/^ /, "");
          if (field === "event") eventName = rawVal;
          else if (field === "id") eventId = rawVal;
          else if (field === "data") dataLines.push(rawVal);
        }
      }
    },
  };
}
