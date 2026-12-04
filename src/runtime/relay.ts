import type { RunFailure } from "../contracts.js";
import type { Relay } from "../service/relay.js";
import { resolveBotOrder } from "./mentions.js";
import {
  ContextOverflowError,
  createPiTurn,
  type HistoryMessage,
  type MockScript,
  ModelConfigError,
  ModelError,
  ModelOutputTruncatedError,
} from "./pi.js";

export async function createRelay({
  env = process.env,
  mockScript,
  beforeToolExecution,
}: {
  env?: NodeJS.ProcessEnv;
  mockScript?: MockScript;
  beforeToolExecution?: (toolName: string) => Promise<void>;
} = {}): Promise<Relay> {
  const modelTurn = await createPiTurn(env, mockScript);
  return {
    resolveBotOrder,
    async execute({
      run,
      threadId,
      bots,
      memberIds,
      messages,
      page,
      signal,
      startBot,
    }): Promise<RunFailure | undefined> {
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
        const botsById = new Map(bots.map((bot) => [bot.id, bot]));
        for (const botId of run.botIds) {
          signal.throwIfAborted();
          const bot = botsById.get(botId);
          if (!bot) throw new Error("Run contains an unknown Bot");
          const turn = startBot(botId);
          signal.throwIfAborted();
          signal.addEventListener("abort", abort, { once: true });
          const text = await Promise.race([
            stopped,
            modelTurn({
              runId: run.id,
              threadId,
              bot,
              botsById,
              memberIds,
              messages: history,
              input,
              page,
              signal,
              onThinking: () => turn.noteThinking(),
              onText: (delta) => turn.appendText(delta),
              onToolStarted: (toolCallId, toolName, phrase) =>
                turn.toolStarted(toolCallId, toolName, phrase),
              onToolFinished: (toolCallId, toolName, durationMs, success) =>
                turn.toolFinished(toolCallId, toolName, durationMs, success),
              ...(beforeToolExecution ? { beforeToolExecution } : {}),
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
        if (error instanceof ContextOverflowError) return "context_overflow";
        if (error instanceof ModelConfigError) return "model_config";
        if (error instanceof ModelOutputTruncatedError) return "model_output_truncated";
        return error instanceof ModelError ? "model_error" : "internal_error";
      } finally {
        signal.removeEventListener("abort", abort);
      }
    },
  };
}
