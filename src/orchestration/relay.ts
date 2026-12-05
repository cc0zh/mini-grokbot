import type { z } from "zod";
import type {
  Bot,
  BotId,
  BotOrder,
  HandoffResult,
  MemoryWriteResult,
  Message,
  mentionErrorSchema,
  Page,
  PageChange,
  PageWriteResult,
  RunFailure,
  RunningRun,
} from "../contracts/index.js";

export interface RelayTurn {
  assertActive(): void;
  noteThinking(): void;
  appendText(text: string): void;
  commitMessage(): void;
  writePage(change: PageChange): PageWriteResult;
  writeMemory?(content: string): MemoryWriteResult;
  handoffToBot(botId: BotId, handoffNote?: string): HandoffResult;
  toolStarted(toolCallId: string, toolName: string, phrase: string): void;
  toolFinished(toolCallId: string, toolName: string, durationMs: number, success: boolean): void;
  setSteerHandler(handler: ((text: string) => boolean) | undefined): void;
}

export interface PendingSteer {
  id: string;
  text: string;
}

export interface RunRoster {
  bots: readonly Bot[];
  memberIds: readonly BotId[];
}

// T1 owns routing and execution. The service binds these side effects to the admitted Run.
export interface Relay {
  resolveBotOrder(
    text: string,
    members: readonly Bot[],
  ): BotOrder | z.infer<typeof mentionErrorSchema>;
  execute(
    input: RunRoster & {
      run: RunningRun;
      threadId: string;
      messages: readonly Message[];
      page: Page | null;
      botMemory?: string;
      signal: AbortSignal;
      pendingSteers?: readonly PendingSteer[];
      startBot(botId: BotId): RelayTurn;
    },
  ): Promise<RunFailure | undefined>;
}
