import type {
  BotId,
  Message,
  Page,
  PageChange,
  PageWriteResult,
  RunFailure,
  RunningRun,
} from "../contracts.js";
import { BOT_TEMPLATES } from "../roles.js";
import { resolveBotOrder } from "./mentions.js";
import { createPiTurn, type HistoryMessage, type MockScript, ModelError } from "./pi.js";

// The service binds these ports to an admitted Run and owns durable state and its deadline.
export interface RuntimePorts {
  run: RunningRun;
  messages: readonly Message[];
  page: Page | null;
  signal: AbortSignal;
  startBot(botId: BotId): {
    appendText(text: string): void;
    // Synchronous durability boundary; the next Bot must not see an uncommitted draft.
    commitMessage(): void;
    writePage(change: PageChange): PageWriteResult;
  };
}

export function createRelay({
  env = process.env,
  mockScript,
}: {
  env?: NodeJS.ProcessEnv;
  mockScript?: MockScript;
} = {}) {
  const modelTurn = createPiTurn(env, mockScript);
  return {
    resolveBotOrder,
    async execute({
      run,
      messages,
      page,
      signal,
      startBot,
    }: RuntimePorts): Promise<RunFailure | undefined> {
      let abort = () => {};
      const stopped = new Promise<never>((_, reject) => {
        abort = () => reject(signal.reason);
      });
      try {
        signal.throwIfAborted();
        const input = messages.find(
          (message) => message.author === "user" && message.id === run.inputMessageId,
        );
        if (input?.author !== "user") throw new Error("Run input missing from committed history");
        const history: HistoryMessage[] = [...messages];
        for (const botId of run.botIds) {
          signal.throwIfAborted();
          const bot = BOT_TEMPLATES.find((template) => template.id === botId);
          if (!bot) throw new Error("Run contains an unknown Bot");
          const turn = startBot(botId);
          signal.throwIfAborted();
          signal.addEventListener("abort", abort, { once: true });
          const text = await Promise.race([
            stopped,
            modelTurn({
              bot,
              messages: history,
              input,
              page,
              signal,
              onText: (delta) => turn.appendText(delta),
              writePage: (change) => turn.writePage(change),
            }),
          ]);
          signal.removeEventListener("abort", abort);
          signal.throwIfAborted();
          turn.commitMessage();
          // Commit synchronously before adding the exact submitted reply to the next prompt.
          history.push({ author: "bot", botId, text });
        }
      } catch (error) {
        if (signal.aborted)
          return signal.reason?.name === "TimeoutError" ? "timeout" : "interrupted";
        return error instanceof ModelError ? "model_error" : "internal_error";
      } finally {
        signal.removeEventListener("abort", abort);
      }
    },
  };
}
