import type { z } from "zod";
import type {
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
}

// T1 owns routing and execution. The service binds these side effects to the admitted Run.
export interface Relay {
  resolveBotOrder(text: string): BotOrder | z.infer<typeof mentionErrorSchema>;
  execute(input: {
    run: RunningRun;
    messages: readonly Message[];
    page: Page | null;
    signal: AbortSignal;
    startBot(botId: BotId): RelayTurn;
  }): Promise<RunFailure | undefined>;
}
