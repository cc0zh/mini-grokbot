import type { z } from "zod";
import type {
  Bot,
  BotId,
  BotOrder,
  Message,
  mentionErrorSchema,
  Page,
  PageChange,
  PageWriteResult,
  RunFailure,
  RunningRun,
} from "../contracts.js";

export interface RelayTurn {
  appendText(text: string): void;
  commitMessage(): void;
  writePage(change: PageChange): PageWriteResult;
  toolStarted(toolName: string, phrase: string): void;
  toolFinished(toolName: string, durationMs: number, success: boolean): void;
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
      signal: AbortSignal;
      startBot(botId: BotId): RelayTurn;
    },
  ): Promise<RunFailure | undefined>;
}
