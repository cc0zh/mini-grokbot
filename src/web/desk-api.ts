import {
  type CreateTopicBody,
  type DeskCreatePageAnnotationBody,
  type DeskCreateScheduleBody,
  type DeskCreateTopicPageBody,
  type DeskResolveAttentionDecision,
  type DeskResolvePageSuggestionBody,
  type DeskResolveTopicDecisionBody,
  type DeskReverifyTopicClaimBody,
  type DeskRevertPageBlockBody,
  type DeskRunScheduleBody,
  type DeskSendMessageBody,
  type DeskSseEvent,
  type DeskSupersedeTopicDecisionBody,
  type DeskTopicTrackActionBody,
  type DeskUpdatePageMetaBody,
  type DeskUpdateScheduleBody,
  type DeskUserEditPageBlockBody,
  type DeskUserMutatePageBlocksBody,
  deskSseEvents,
  httpEndpoints,
  type UpdateTopicBody,
} from "../contracts/index.js";

export class RequestError extends Error {
  constructor(readonly status: number) {
    super(`HTTP ${status}`);
  }
}

export class ApiError extends RequestError {
  constructor(
    status: number,
    readonly code: string,
  ) {
    super(status);
  }
}

export function createDeskApi(request: typeof fetch, accessToken?: string) {
  const {
    deskSnapshot,
    createTopic,
    updateTopic,
    deskSession,
    deskSendMessage,
    deskResolveAttention,
    deskHandBackWorker,
    deskStopWorker,
    deskGetPage,
    deskDeletePage,
    deskExportPageMarkdown,
    deskSetPageCheckState,
    deskCreatePageAnnotation,
    deskDeletePageAnnotation,
    deskSubmitPageAnnotations,
    deskCreateTopicPage,
    deskUpdatePageMeta,
    deskListSchedules,
    deskCreateSchedule,
    deskUpdateSchedule,
    deskDeleteSchedule,
    deskRunScheduleNow,
    deskUserEditPageBlock,
    deskUserMutatePageBlocks,
    deskRevertPageBlock,
    deskResolvePageSuggestion,
    deskGetTopicSurface,
    deskResolveTopicDecision,
    deskSupersedeTopicDecision,
    deskTopicTrackAction,
    deskReverifyTopicClaim,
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
      signal: AbortSignal.timeout(30_000),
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

    async updateTopic(topicId: string, body: UpdateTopicBody) {
      const validBody = updateTopic.request.body.parse(body);
      const data = await call(
        updateTopic.method,
        updateTopic.path.replace(":topicId", encodeURIComponent(topicId)),
        validBody,
        updateTopic.json,
      );
      return updateTopic.json[200].parse(data);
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

    async resolveAttention(
      attentionId: string,
      decision: DeskResolveAttentionDecision,
      note?: string,
    ) {
      const validBody = deskResolveAttention.request.body.parse({
        decision,
        ...(note?.trim() ? { note: note.trim() } : {}),
      });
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

    async deletePage(pageId: string) {
      const data = await call(
        deskDeletePage.method,
        deskDeletePage.path.replace(":pageId", encodeURIComponent(pageId)),
        undefined,
        deskDeletePage.json,
      );
      return deskDeletePage.json[200].parse(data);
    },

    async exportPageMarkdown(pageId: string) {
      const data = await call(
        deskExportPageMarkdown.method,
        deskExportPageMarkdown.path.replace(":pageId", encodeURIComponent(pageId)),
        undefined,
        deskExportPageMarkdown.json,
      );
      return deskExportPageMarkdown.json[200].parse(data);
    },

    async setPageCheckState(pageId: string, blockId: string, checked: boolean) {
      const validBody = deskSetPageCheckState.request.body.parse({ checked });
      const data = await call(
        deskSetPageCheckState.method,
        deskSetPageCheckState.path
          .replace(":pageId", encodeURIComponent(pageId))
          .replace(":blockId", encodeURIComponent(blockId)),
        validBody,
        deskSetPageCheckState.json,
      );
      return deskSetPageCheckState.json[200].parse(data);
    },

    async createPageAnnotation(pageId: string, body: DeskCreatePageAnnotationBody) {
      const validBody = deskCreatePageAnnotation.request.body.parse(body);
      const data = await call(
        deskCreatePageAnnotation.method,
        deskCreatePageAnnotation.path.replace(":pageId", encodeURIComponent(pageId)),
        validBody,
        deskCreatePageAnnotation.json,
      );
      return deskCreatePageAnnotation.json[201].parse(data);
    },

    async deletePageAnnotation(pageId: string, annotationId: string) {
      const data = await call(
        deskDeletePageAnnotation.method,
        deskDeletePageAnnotation.path
          .replace(":pageId", encodeURIComponent(pageId))
          .replace(":annotationId", encodeURIComponent(annotationId)),
        undefined,
        deskDeletePageAnnotation.json,
      );
      return deskDeletePageAnnotation.json[200].parse(data);
    },

    async submitPageAnnotations(pageId: string, submissionId: string) {
      const validBody = deskSubmitPageAnnotations.request.body.parse({ submissionId });
      const data = await call(
        deskSubmitPageAnnotations.method,
        deskSubmitPageAnnotations.path.replace(":pageId", encodeURIComponent(pageId)),
        validBody,
        deskSubmitPageAnnotations.json,
      );
      return deskSubmitPageAnnotations.json[200].parse(data);
    },

    async createTopicPage(topicId: string, body: DeskCreateTopicPageBody) {
      const validBody = deskCreateTopicPage.request.body.parse(body);
      const data = await call(
        deskCreateTopicPage.method,
        deskCreateTopicPage.path.replace(":topicId", encodeURIComponent(topicId)),
        validBody,
        deskCreateTopicPage.json,
      );
      return deskCreateTopicPage.json[201].parse(data);
    },

    async updatePageMeta(pageId: string, body: DeskUpdatePageMetaBody) {
      const validBody = deskUpdatePageMeta.request.body.parse(body);
      const data = await call(
        deskUpdatePageMeta.method,
        deskUpdatePageMeta.path.replace(":pageId", encodeURIComponent(pageId)),
        validBody,
        deskUpdatePageMeta.json,
      );
      return deskUpdatePageMeta.json[200].parse(data);
    },

    async editPageBlock(pageId: string, blockId: string, body: DeskUserEditPageBlockBody) {
      const validBody = deskUserEditPageBlock.request.body.parse(body);
      const data = await call(
        deskUserEditPageBlock.method,
        deskUserEditPageBlock.path
          .replace(":pageId", encodeURIComponent(pageId))
          .replace(":blockId", encodeURIComponent(blockId)),
        validBody,
        deskUserEditPageBlock.json,
      );
      return deskUserEditPageBlock.json[200].parse(data);
    },

    async mutatePageBlocks(pageId: string, body: DeskUserMutatePageBlocksBody) {
      const validBody = deskUserMutatePageBlocks.request.body.parse(body);
      const data = await call(
        deskUserMutatePageBlocks.method,
        deskUserMutatePageBlocks.path.replace(":pageId", encodeURIComponent(pageId)),
        validBody,
        deskUserMutatePageBlocks.json,
      );
      return deskUserMutatePageBlocks.json[200].parse(data);
    },

    async revertPageBlock(pageId: string, blockId: string, body: DeskRevertPageBlockBody = {}) {
      const validBody = deskRevertPageBlock.request.body.parse(body);
      const data = await call(
        deskRevertPageBlock.method,
        deskRevertPageBlock.path
          .replace(":pageId", encodeURIComponent(pageId))
          .replace(":blockId", encodeURIComponent(blockId)),
        validBody,
        deskRevertPageBlock.json,
      );
      return deskRevertPageBlock.json[200].parse(data);
    },

    async resolvePageSuggestion(
      pageId: string,
      suggestionId: string,
      decision: DeskResolvePageSuggestionBody["decision"],
    ) {
      const validBody = deskResolvePageSuggestion.request.body.parse({ decision });
      const data = await call(
        deskResolvePageSuggestion.method,
        deskResolvePageSuggestion.path
          .replace(":pageId", encodeURIComponent(pageId))
          .replace(":suggestionId", encodeURIComponent(suggestionId)),
        validBody,
        deskResolvePageSuggestion.json,
      );
      return deskResolvePageSuggestion.json[200].parse(data);
    },

    async listSchedules(topicId?: string) {
      const qs = topicId ? `?topicId=${encodeURIComponent(topicId)}` : "";
      const data = await call(
        deskListSchedules.method,
        `${deskListSchedules.path}${qs}`,
        undefined,
        deskListSchedules.json,
      );
      return deskListSchedules.json[200].parse(data);
    },

    async createSchedule(body: DeskCreateScheduleBody) {
      const validBody = deskCreateSchedule.request.body.parse(body);
      const data = await call(
        deskCreateSchedule.method,
        deskCreateSchedule.path,
        validBody,
        deskCreateSchedule.json,
      );
      return deskCreateSchedule.json[201].parse(data);
    },

    async updateSchedule(scheduleId: string, body: DeskUpdateScheduleBody) {
      const validBody = deskUpdateSchedule.request.body.parse(body);
      const data = await call(
        deskUpdateSchedule.method,
        deskUpdateSchedule.path.replace(":scheduleId", encodeURIComponent(scheduleId)),
        validBody,
        deskUpdateSchedule.json,
      );
      return deskUpdateSchedule.json[200].parse(data);
    },

    async deleteSchedule(scheduleId: string) {
      const data = await call(
        deskDeleteSchedule.method,
        deskDeleteSchedule.path.replace(":scheduleId", encodeURIComponent(scheduleId)),
        undefined,
        deskDeleteSchedule.json,
      );
      return deskDeleteSchedule.json[200].parse(data);
    },

    async runScheduleNow(scheduleId: string, body: DeskRunScheduleBody = {}) {
      const validBody = deskRunScheduleNow.request.body.parse(body);
      const data = await call(
        deskRunScheduleNow.method,
        deskRunScheduleNow.path.replace(":scheduleId", encodeURIComponent(scheduleId)),
        validBody,
        deskRunScheduleNow.json,
      );
      return deskRunScheduleNow.json[200].parse(data);
    },

    async getTopicSurface(topicId: string) {
      const data = await call(
        deskGetTopicSurface.method,
        deskGetTopicSurface.path.replace(":topicId", encodeURIComponent(topicId)),
        undefined,
        deskGetTopicSurface.json,
      );
      return deskGetTopicSurface.json[200].parse(data);
    },

    async resolveTopicDecision(
      topicId: string,
      decisionId: string,
      body: DeskResolveTopicDecisionBody,
    ) {
      const validBody = deskResolveTopicDecision.request.body.parse(body);
      const data = await call(
        deskResolveTopicDecision.method,
        deskResolveTopicDecision.path
          .replace(":topicId", encodeURIComponent(topicId))
          .replace(":decisionId", encodeURIComponent(decisionId)),
        validBody,
        deskResolveTopicDecision.json,
      );
      return deskResolveTopicDecision.json[200].parse(data);
    },

    async supersedeTopicDecision(
      topicId: string,
      decisionId: string,
      body: DeskSupersedeTopicDecisionBody,
    ) {
      const validBody = deskSupersedeTopicDecision.request.body.parse(body);
      const data = await call(
        deskSupersedeTopicDecision.method,
        deskSupersedeTopicDecision.path
          .replace(":topicId", encodeURIComponent(topicId))
          .replace(":decisionId", encodeURIComponent(decisionId)),
        validBody,
        deskSupersedeTopicDecision.json,
      );
      return deskSupersedeTopicDecision.json[200].parse(data);
    },

    async topicTrackAction(topicId: string, trackId: string, body: DeskTopicTrackActionBody) {
      const validBody = deskTopicTrackAction.request.body.parse(body);
      const data = await call(
        deskTopicTrackAction.method,
        deskTopicTrackAction.path
          .replace(":topicId", encodeURIComponent(topicId))
          .replace(":trackId", encodeURIComponent(trackId)),
        validBody,
        deskTopicTrackAction.json,
      );
      return deskTopicTrackAction.json[200].parse(data);
    },

    async reverifyTopicClaim(
      topicId: string,
      claimId: string,
      body: DeskReverifyTopicClaimBody = {},
    ) {
      const validBody = deskReverifyTopicClaim.request.body.parse(body);
      const data = await call(
        deskReverifyTopicClaim.method,
        deskReverifyTopicClaim.path
          .replace(":topicId", encodeURIComponent(topicId))
          .replace(":claimId", encodeURIComponent(claimId)),
        validBody,
        deskReverifyTopicClaim.json,
      );
      return deskReverifyTopicClaim.json[200].parse(data);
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
