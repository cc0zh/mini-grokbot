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
  SECRETARY_CALLBACK_INTERRUPT_CONFIG,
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

  for (const cfg of [...activeConfigs, SECRETARY_CALLBACK_INTERRUPT_CONFIG]) {
    it(`verifies safety, replay determinism, and quiescent convergence for ${cfg.name}`, async () => {
      const t0 = Date.now();
      const res = await exploreEngineConfig(cfg, deps);
      const dt = Date.now() - t0;
      console.log(`[formal/${cfg.name}] states=${res.states} min=${cfg.minStates} elapsed=${dt}ms`);
      expect(res.counterexample).toBeUndefined();
      expect(res.states).toBeGreaterThan(cfg.minStates);
    }, 60_000);
  }
});
