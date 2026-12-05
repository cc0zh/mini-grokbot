import type { RunFailure } from "../contracts/index.js";
import { resolveBotOrder } from "../contracts/mentions.js";
import type { ToolGatePolicy } from "../governance/tool-gate.js";
import type { Relay } from "../orchestration/relay.js";
import {
  ContextOverflowError,
  createPiTurn,
  type MockScript,
  ModelConfigError,
  ModelError,
  ModelOutputTruncatedError,
} from "./pi.js";

export async function createRelay({
  env = process.env,
  mockScript,
  beforeToolExecution,
  toolGatePolicy,
}: {
  env?: NodeJS.ProcessEnv;
  mockScript?: MockScript;
  beforeToolExecution?: (toolName: string) => Promise<void>;
  toolGatePolicy?: ToolGatePolicy;
} = {}): Promise<Relay> {
  const modelTurn = await createPiTurn(env, mockScript, toolGatePolicy);
  return {
    resolveBotOrder,
    async execute({
      run,
      threadId,
      bots,
      memberIds,
      messages,
      page,
      botMemory,
      signal,
      pendingSteers,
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
        const botsById = new Map(bots.map((bot) => [bot.id, bot]));
        const botId = run.botIds[0];
        const bot = botId && botsById.get(botId);
        if (!bot) throw new Error("Run contains an unknown Bot");
        const turn = startBot(botId);
        signal.throwIfAborted();
        signal.addEventListener("abort", abort, { once: true });
        const text = await Promise.race([
          stopped,
          modelTurn({
            runId: run.id,
            threadId,
            hop: run.hop,
            bot,
            botsById,
            memberIds,
            messages,
            input,
            page,
            ...(botMemory ? { botMemory } : {}),
            signal,
            assertActive: turn.assertActive,
            onThinking: () => turn.noteThinking(),
            onText: (delta) => turn.appendText(delta),
            onToolStarted: (toolCallId, toolName, phrase) =>
              turn.toolStarted(toolCallId, toolName, phrase),
            onToolFinished: (toolCallId, toolName, durationMs, success) =>
              turn.toolFinished(toolCallId, toolName, durationMs, success),
            ...(beforeToolExecution ? { beforeToolExecution } : {}),
            ...(pendingSteers?.length ? { pendingSteers } : {}),
            ...(run.handoffNote ? { handoffNote: run.handoffNote } : {}),
            handoffToBot: turn.handoffToBot,
            writePage: (change) => turn.writePage(change),
            ...(turn.writeMemory
              ? {
                  writeMemory: (content) =>
                    turn.writeMemory?.(content) ?? { accepted: false, code: "inactive_run" },
                }
              : {}),
            setSteerHandler: turn.setSteerHandler,
          }),
        ]);
        signal.removeEventListener("abort", abort);
        signal.throwIfAborted();
        if (!text.trim()) return "model_error";
        turn.commitMessage();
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
