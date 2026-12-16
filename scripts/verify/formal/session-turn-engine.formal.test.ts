import { describe, expect, it } from "vitest";
import { DeskCoordinator } from "../../../src/orchestration/desk-coordinator.js";
import {
  applyWorkerLifecycleInTx,
  reconcileStartupControlPlaneInTx,
} from "../../../src/orchestration/worker-lifecycle.js";
import { openDatabase } from "../../../src/state/db.js";
import {
  type EngineFormalDeps,
  exploreEngineConfig,
  FAST_CONFIGS,
  FULL_CONFIGS,
  KNOWN_FINDING_SECRETARY_CALLBACK_CONFIG,
} from "./session-turn-engine.formal.ts";

const FULL = process.env.FORMAL_FULL?.trim() === "1";
const deps: EngineFormalDeps = {
  openDatabase,
  DeskCoordinator,
  applyWorkerLifecycleInTx,
  reconcileStartupControlPlaneInTx,
};

describe("SessionTurnEngine & DeskCoordinator real-instance bounded model checking", () => {
  const activeConfigs = FULL ? FULL_CONFIGS : FAST_CONFIGS;

  for (const cfg of activeConfigs) {
    it(`verifies safety, replay determinism, and quiescent convergence for ${cfg.name}`, async () => {
      const t0 = Date.now();
      const res = await exploreEngineConfig(cfg, deps);
      const dt = Date.now() - t0;
      console.log(`[formal/${cfg.name}] states=${res.states} min=${cfg.minStates} elapsed=${dt}ms`);
      expect(res.counterexample).toBeUndefined();
      expect(res.states).toBeGreaterThan(cfg.minStates);
    }, 60_000);
  }

  it("已知发现：秘书回调轮内已调用 dispatch_worker 置 running 但回合完结前遭 interrupt 抢占会遗留无 activeRun 的 running Worker", async () => {
    const res = await exploreEngineConfig(KNOWN_FINDING_SECRETARY_CALLBACK_CONFIG, deps);
    expect(res.counterexample).toBeDefined();
    expect(res.counterexample).toContain("secretary_callback_dispatch");
    expect(res.counterexample).toContain("send_human(secretary,");
    expect(res.counterexample).toContain(
      "CONVERGENCE: worker W2 stuck in workerState='running' after all turns and timers drained",
    );
  });
});
