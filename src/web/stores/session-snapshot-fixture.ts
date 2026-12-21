import type { DeskSessionSnapshot } from "../../shared/http.js";
import {
  type Run,
  secretarySessionSchema,
  workerSessionSchema,
} from "../../shared/session-protocol.js";

const createdAt = "2026-12-15T00:00:00.000Z";
const fixtureMessageBaseMs = Date.parse(createdAt);
export const secretaryFixture = () =>
  secretarySessionSchema.parse({
    id: "secretary",
    name: "秘书",
    sessionKind: "secretary",
    topicId: null,
    parentThreadId: null,
    workerState: null,
    createdAt,
    updatedAt: createdAt,
  });
export const workerFixture = (id: string, running = false) =>
  workerSessionSchema.parse({
    id,
    name: `Worker ${id}`,
    sessionKind: "coworker",
    agentType: "worker",
    topicId: "t-1",
    parentThreadId: "secretary",
    workerState: running ? "running" : "done",
    lastReceipt: null,
    createdAt,
    updatedAt: createdAt,
  });

export function makeSessionSnapshot({
  threadId = "worker-1",
  msgCount = 0,
  latestRunId,
  latestRunStatus = "completed",
  epoch = "ep1",
  cursor = 0,
  messages,
  latestRun,
}: {
  threadId?: string;
  msgCount?: number;
  latestRunId?: string | null;
  latestRunStatus?: "running" | "completed";
  epoch?: string;
  cursor?: number;
  messages?: DeskSessionSnapshot["messages"];
  latestRun?: Run;
} = {}): DeskSessionSnapshot {
  const run: Run | null =
    latestRun ??
    (latestRunId
      ? {
          id: latestRunId,
          inputMessageId: "m-0",
          ownerKind: "human",
          startedAt: createdAt,
          ...(latestRunStatus === "running"
            ? { status: "running" }
            : { status: "completed", endedAt: "2026-12-15T00:00:05.000Z" }),
        }
      : null);
  return {
    session:
      threadId === "secretary"
        ? secretaryFixture()
        : workerFixture(threadId, run?.status === "running"),
    topic: null,
    messages:
      messages ??
      Array.from({ length: msgCount }, (_, i) => ({
        id: `${threadId}-m-${i}`,
        author: "user" as const,
        senderKind: "user" as const,
        text: `msg ${i}`,
        createdAt: new Date(fixtureMessageBaseMs + i * 1_000).toISOString(),
      })),
    runs: run ? [run] : [],
    toolReceipts: [],
    subagents: [],
    attentionItems: [],
    latestRun: run,
    availableSkills: [],
    eventCursor: cursor,
    eventEpoch: epoch,
  };
}
