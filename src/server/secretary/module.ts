import type { SseEvent } from "../../shared/protocol.js";
import type { DecisionService } from "../core/decisions.js";
import type { BusinessModule } from "../core/module.js";
import type { DecisionResolveContext, DecisionResolveOutcome } from "../core/tools.js";
import type { KernelDb } from "../db.js";
import { type Clock, systemClock } from "../infra/timers.js";
import type { ToolExecutionContext } from "../tools/types.js";
import { createSecretaryTools, type SecretaryEngineAdapter } from "./tools.js";

export const GLOBAL_THREAD_ID = "global";

export interface SecretaryModuleDeps {
  readonly db: KernelDb;
  readonly getEngine: () => SecretaryEngineAdapter;
  readonly decisionService?: DecisionService;
  readonly getDecisionService?: () => DecisionService;
  readonly settleDecision?: DecisionService["settle"];
  readonly resolveDecision?: (ctx: DecisionResolveContext) => Promise<DecisionResolveOutcome>;
  readonly defaultWorkspacePath: string;
  readonly clock?: Clock;
  readonly canContinueTurn?: boolean;
  readonly emit?: (event: SseEvent) => void;
}

/**
 * Vertically closed cross-project Secretary & proxy-answer business module.
 * Seeds the protected global orchestrator thread and contributes `orchestratorOnly` tools.
 */
export function createSecretaryModule(
  deps: SecretaryModuleDeps,
): BusinessModule<ToolExecutionContext> {
  const clock = deps.clock ?? systemClock;
  const tools = createSecretaryTools<ToolExecutionContext>(deps);

  return {
    id: "secretary",
    protectedThreadIds: [GLOBAL_THREAD_ID],
    initDb(db: KernelDb) {
      if (!db.getThread(GLOBAL_THREAD_ID)) {
        const now = clock.nowMs();
        db.upsertThread({
          id: GLOBAL_THREAD_ID,
          title: "Global Orchestrator",
          defaultPolicy: { orchestrator: true, readOnly: true },
          createdAt: now,
          updatedAt: now,
        });
      }
    },
    createTools() {
      return tools;
    },
  };
}
