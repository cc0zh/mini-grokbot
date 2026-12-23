import type { DecisionServiceDeps } from "./core/decisions.js";
import { type CoreRoutesDeps, createCoreRoutes } from "./core/routes.js";
import { createKernelRuntime } from "./core/runtime.js";
import { onTestFinished } from "./infra/test-scope-fixture.js";

/** Use the same durable settlement path as the composed application. */
export function testRoutes<TExtraEvent extends { readonly type: string } = never>(
  deps: Omit<CoreRoutesDeps<TExtraEvent>, "decisionService"> &
    Pick<DecisionServiceDeps, "resolveDecision" | "decisionResolvers" | "continuationHandlers"> & {
      canContinueTurn: boolean;
    },
) {
  const runtime = createKernelRuntime({
    db: deps.db,
    clock: deps.clock,
    defaultWorkspacePath: deps.defaultWorkspacePath,
    canContinueTurn: deps.canContinueTurn,
    engine: {
      runTurn: (req) => deps.engine.runTurn(req),
      resolveDecision: deps.resolveDecision,
      ...(deps.engine.executeApprovedTool
        ? { executeApprovedTool: deps.engine.executeApprovedTool.bind(deps.engine) }
        : {}),
      ...(deps.decisionResolvers ? { decisionResolvers: deps.decisionResolvers } : {}),
    },
    ...(deps.continuationHandlers ? { continuationHandlers: deps.continuationHandlers } : {}),
  });
  runtime.listeners.add(deps.emit);
  onTestFinished(() => runtime.close());
  return createCoreRoutes({
    ...deps,
    decisionService: runtime.decisionService,
    jobs: runtime.jobs,
  });
}
