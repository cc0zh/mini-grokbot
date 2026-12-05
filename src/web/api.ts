import {
  type CreateBot,
  type CreateGroup,
  httpEndpoints,
  type SteerRun,
  type UpdateBot,
  type UpdateGroup,
} from "../contracts/index.js";
import { createClient, RequestError } from "./client.js";

export class ApiError extends RequestError {
  constructor(
    status: number,
    readonly code: string,
  ) {
    super(status);
  }
}

export function createApi(request: typeof fetch, accessToken?: string) {
  const {
    createBot,
    updateBot,
    deleteBot,
    getBotMemory,
    updateBotMemory,
    createGroup,
    updateGroup,
    submitRun,
    cancelRun,
    steerRun,
  } = httpEndpoints;

  // The existing SSE client owns transport/reconnect. Preserve submit error codes at
  // its fetch boundary, since its public RequestError only exposes the status.
  const client = createClient(async (input, init) => {
    const response = await request(input, init);
    if (init?.method === submitRun.method && (response.status === 409 || response.status === 422)) {
      const problem = submitRun.json[response.status].safeParse(
        await response.json().catch(() => null),
      );
      if (problem.success) throw new ApiError(response.status, problem.data.error.code);
    }
    return response;
  }, accessToken);

  async function mutate(
    endpoint:
      | typeof createBot
      | typeof updateBot
      | typeof deleteBot
      | typeof getBotMemory
      | typeof updateBotMemory
      | typeof createGroup
      | typeof updateGroup
      | typeof cancelRun
      | typeof steerRun,
    path: string,
    body?: unknown,
  ) {
    const headers = new Headers();
    if (accessToken) headers.set("Authorization", `Bearer ${accessToken}`);
    if (body !== undefined) headers.set("Content-Type", "application/json");
    const response = await request(path, {
      method: endpoint.method,
      headers,
      body: body === undefined ? null : JSON.stringify(endpoint.request.body?.parse(body)),
      signal: AbortSignal.timeout(10_000),
      cache: "no-store",
    });
    const data: unknown = await response.json().catch(() => null);
    if (!response.ok) {
      const status = response.status;
      const schemas = endpoint.json;
      const schema =
        status === 401 || status === 500
          ? schemas[status]
          : status === 409 && 409 in schemas
            ? schemas[409]
            : status === 400 && 400 in schemas
              ? schemas[400]
              : status === 404 && 404 in schemas
                ? schemas[404]
                : undefined;
      const problem = schema?.safeParse(data);
      if (problem?.success) {
        throw new ApiError(response.status, problem.data.error.code);
      }
      throw new RequestError(response.status);
    }
    return data;
  }

  return {
    ...client,
    cancelRun: async (threadId: string, runId: string) =>
      cancelRun.json[200].parse(
        await mutate(
          cancelRun,
          cancelRun.path
            .replace(":threadId", encodeURIComponent(threadId))
            .replace(":runId", encodeURIComponent(runId)),
        ),
      ),
    steerRun: async (threadId: string, runId: string, body: SteerRun) =>
      steerRun.json[200].parse(
        await mutate(
          steerRun,
          steerRun.path
            .replace(":threadId", encodeURIComponent(threadId))
            .replace(":runId", encodeURIComponent(runId)),
          body,
        ),
      ),
    createBot: async (body: CreateBot) =>
      createBot.json[201].parse(await mutate(createBot, createBot.path, body)),
    updateBot: async (id: string, body: UpdateBot) =>
      updateBot.json[200].parse(
        await mutate(updateBot, updateBot.path.replace(":botId", encodeURIComponent(id)), body),
      ),
    deleteBot: async (id: string) =>
      deleteBot.json[200].parse(
        await mutate(deleteBot, deleteBot.path.replace(":botId", encodeURIComponent(id))),
      ),
    getBotMemory: async (id: string) =>
      getBotMemory.json[200].parse(
        await mutate(getBotMemory, getBotMemory.path.replace(":botId", encodeURIComponent(id))),
      ),
    updateBotMemory: async (id: string, content: string) =>
      updateBotMemory.json[200].parse(
        await mutate(
          updateBotMemory,
          updateBotMemory.path.replace(":botId", encodeURIComponent(id)),
          { content },
        ),
      ),
    createGroup: async (body: CreateGroup) =>
      createGroup.json[201].parse(await mutate(createGroup, createGroup.path, body)),
    updateGroup: async (id: string, body: UpdateGroup) =>
      updateGroup.json[200].parse(
        await mutate(
          updateGroup,
          updateGroup.path.replace(":groupId", encodeURIComponent(id)),
          body,
        ),
      ),
  };
}
