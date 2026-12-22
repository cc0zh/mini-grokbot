/**
 * Zero-dependency deterministic simulation, async interleaving, fault injection,
 * and bounded model checking harness for Core Protocol Layer verification.
 */

export function isFormalFull(): boolean {
  return process.env.FORMAL_FULL === "1";
}

export function resolveFormalBounds<T>(fast: T, full: T): T {
  return isFormalFull() ? full : fast;
}

export interface SimulationFailureDetails {
  readonly kind: "invariant" | "liveness" | "runtime";
  readonly modelName?: string;
  readonly propertyName: string;
  readonly reason: string;
  readonly seed?: number;
  readonly step?: number;
  readonly trace: readonly string[];
  readonly originalTraceLength?: number;
  readonly stateSummary?: string;
}

export function formatSimulationFailure(details: SimulationFailureDetails): string {
  const headerParts = [
    details.modelName ? `[${details.modelName}]` : "[sim-harness]",
    `${details.kind} violation: ${details.propertyName}`,
  ];
  const lines: string[] = [headerParts.join(" "), `Reason: ${details.reason}`];
  if (details.seed !== undefined) {
    lines.push(`Seed: ${details.seed} (reproduce with SIM_SEED=${details.seed})`);
  }
  if (details.step !== undefined) {
    lines.push(`Step: ${details.step}`);
  }
  if (
    details.originalTraceLength !== undefined &&
    details.originalTraceLength !== details.trace.length
  ) {
    lines.push(
      `Trace (${details.trace.length} step(s), shrunk from ${details.originalTraceLength}):`,
    );
  } else {
    lines.push(`Trace (${details.trace.length} step(s)):`);
  }
  if (details.trace.length === 0) {
    lines.push("  <initial state>");
  } else {
    for (let i = 0; i < details.trace.length; i++) {
      lines.push(`  ${i}: ${details.trace[i]}`);
    }
  }
  if (details.stateSummary) {
    lines.push(`State: ${details.stateSummary}`);
  }
  return lines.join("\n");
}

export class SimulationFailureError extends Error {
  readonly details: SimulationFailureDetails;

  constructor(details: SimulationFailureDetails, cause?: unknown) {
    super(formatSimulationFailure(details), cause !== undefined ? { cause } : undefined);
    this.name = "SimulationFailureError";
    this.details = details;
  }
}

/** Deterministic 32-bit unsigned seed normalization (FNV-1a for strings). */
export function hashSeed(input: number | string): number {
  if (typeof input === "number") {
    if (!Number.isFinite(input)) return 1;
    return Math.trunc(input) >>> 0;
  }
  let h = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

export interface SeededRng {
  readonly seed: number;
  /** Uniform float in [0, 1). */
  next(): number;
  /** Uniform integer in [min, maxInclusive]. */
  int(min: number, maxInclusive: number): number;
  /** Bernoulli trial with given probability (default 0.5). */
  bool(probability?: number): boolean;
  /** Uniformly pick one element from a non-empty array. */
  pick<T>(items: readonly T[]): T;
  /** Pick one element proportional to strictly positive weights. */
  pickWeighted<T>(entries: readonly { readonly value: T; readonly weight: number }[]): T;
  /** Return a deterministically shuffled shallow copy (Fisher-Yates). */
  shuffle<T>(items: readonly T[]): T[];
  /** Derive an independent deterministic child PRNG without advancing external callers unexpectedly. */
  fork(label?: string | number): SeededRng;
  /** Deterministic hex identifier suitable for reproducible simulations. */
  nextId(prefix?: string): string;
}

/**
 * Mulberry32 deterministic PRNG. Fast, zero-dependency, identical across platforms.
 */
export function createSeededRng(seed: number | string = 1): SeededRng {
  const normalizedSeed = hashSeed(seed);
  let state = normalizedSeed;
  let forkCounter = 0;

  const nextUint32 = (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return (t ^ (t >>> 14)) >>> 0;
  };

  const next = (): number => nextUint32() / 0x1_0000_0000;

  const rng: SeededRng = {
    seed: normalizedSeed,
    next,
    int(min: number, maxInclusive: number): number {
      if (!Number.isInteger(min) || !Number.isInteger(maxInclusive) || maxInclusive < min) {
        throw new RangeError(`Invalid integer range [${min}, ${maxInclusive}]`);
      }
      const span = maxInclusive - min + 1;
      return min + Math.floor(next() * span);
    },
    bool(probability = 0.5): boolean {
      if (probability <= 0) return false;
      if (probability >= 1) return true;
      return next() < probability;
    },
    pick<T>(items: readonly T[]): T {
      if (items.length === 0) {
        throw new RangeError("Cannot pick from an empty list");
      }
      const chosen = items[Math.floor(next() * items.length)];
      if (chosen === undefined) {
        throw new RangeError("Cannot pick from an empty list");
      }
      return chosen;
    },
    pickWeighted<T>(entries: readonly { readonly value: T; readonly weight: number }[]): T {
      let total = 0;
      for (const entry of entries) {
        if (entry.weight > 0) total += entry.weight;
      }
      if (total <= 0) {
        throw new RangeError("pickWeighted requires at least one entry with positive weight");
      }
      let target = next() * total;
      for (const entry of entries) {
        if (entry.weight <= 0) continue;
        target -= entry.weight;
        if (target < 0) return entry.value;
      }
      for (let i = entries.length - 1; i >= 0; i--) {
        const entry = entries[i];
        if (entry && entry.weight > 0) return entry.value;
      }
      throw new RangeError("pickWeighted failed to select entry");
    },
    shuffle<T>(items: readonly T[]): T[] {
      const copy = [...items];
      for (let i = copy.length - 1; i > 0; i--) {
        const j = Math.floor(next() * (i + 1));
        const a = copy[i];
        const b = copy[j];
        if (a !== undefined && b !== undefined) {
          copy[i] = b;
          copy[j] = a;
        }
      }
      return copy;
    },
    fork(label?: string | number): SeededRng {
      const tag = label !== undefined ? String(label) : `fork:${forkCounter++}`;
      const derived = hashSeed(`${normalizedSeed}:${tag}`);
      return createSeededRng(derived);
    },
    nextId(prefix = "sim"): string {
      const a = nextUint32().toString(16).padStart(8, "0");
      const b = nextUint32().toString(16).padStart(8, "0");
      return `${prefix}_${a}${b.slice(0, 4)}`;
    },
  };

  return rng;
}

/** Flush queued Promise microtasks without relying on real wall-clock timers. */
export async function flushMicrotasks(turns = 8): Promise<void> {
  for (let i = 0; i < turns; i++) {
    await Promise.resolve();
  }
}

export interface DeterministicGate<T = void> {
  readonly promise: Promise<T>;
  /** Resolves once at least one caller has entered `wait()`. */
  readonly arrived: Promise<void>;
  readonly settled: boolean;
  readonly status: "pending" | "resolved" | "rejected";
  readonly waiterCount: number;
  wait(): Promise<T>;
  resolve(value: T): void;
  reject(reason: unknown): void;
}

/**
 * Deferred rendezvous gate for pinning exact async races (stream chunks, tool calls,
 * aborts, decision resolutions) without wall-clock sleeps.
 */
export function createDeterministicGate<T = void>(): DeterministicGate<T> {
  let resolveFn!: (value: T) => void;
  let rejectFn!: (reason: unknown) => void;
  let markArrived!: () => void;
  let status: "pending" | "resolved" | "rejected" = "pending";
  let waiters = 0;
  let hasArrived = false;

  const promise = new Promise<T>((resolve, reject) => {
    resolveFn = resolve;
    rejectFn = reject;
  });

  const arrived = new Promise<void>((resolve) => {
    markArrived = resolve;
  });

  return {
    promise,
    arrived,
    get settled() {
      return status !== "pending";
    },
    get status() {
      return status;
    },
    get waiterCount() {
      return waiters;
    },
    wait() {
      waiters += 1;
      if (!hasArrived) {
        hasArrived = true;
        markArrived();
      }
      return promise;
    },
    resolve(value: T) {
      if (status !== "pending") return;
      status = "resolved";
      resolveFn(value);
    },
    reject(reason: unknown) {
      if (status !== "pending") return;
      status = "rejected";
      rejectFn(reason);
    },
  };
}

interface ParkedTask {
  readonly label: string;
  readonly run: () => Promise<void>;
  readonly fail: (error: unknown) => void;
}

export interface InterleavingSchedulerOptions {
  readonly rng?: SeededRng;
  readonly microtaskTurns?: number;
}

export interface InterleavingScheduler {
  /** Enqueue a labeled task and pause until released by the scheduler. */
  schedule<T>(label: string, fn?: () => T | Promise<T>): Promise<T>;
  /** Park execution at a named interleaving checkpoint until released. */
  pause(label: string): Promise<void>;
  /** Snapshot of currently parked task labels in registration order. */
  pending(): readonly string[];
  size(): number;
  has(selector: string | RegExp): boolean;
  /** Flush microtasks until a matching task parks in the scheduler. */
  waitFor(selector: string | RegExp, maxMicrotasks?: number): Promise<string>;
  /** Flush microtasks until at least `count` tasks are parked. */
  waitForCount(count: number, maxMicrotasks?: number): Promise<void>;
  /** Release one parked task (default FIFO index 0), await completion, and flush microtasks. */
  step(selector?: number | string | RegExp): Promise<string | null>;
  /** Release one parked task selected uniformly via deterministic RNG. */
  stepRandom(rng?: SeededRng): Promise<string | null>;
  /** Reject a parked task with a deterministic injected fault and flush microtasks. */
  stepWithFault(selector: number | string | RegExp, error: unknown): Promise<string>;
  /** Drain all parked tasks (including tasks newly enqueued during draining). */
  drain(opts?: {
    readonly order?: "fifo" | "lifo" | "random";
    readonly maxSteps?: number;
    readonly rng?: SeededRng;
  }): Promise<string[]>;
  /** Chronological history of released/faulted task labels. */
  readonly history: readonly string[];
}

function matchesSelector(label: string, selector: string | RegExp): boolean {
  return typeof selector === "string" ? label === selector : selector.test(label);
}

/**
 * Controlled async interleaving scheduler. Tasks pause at named checkpoints and
 * execute only when explicitly stepped (FIFO, by label/regex, randomly via SeededRng,
 * or fault-injected), making concurrent race reproduction 100% deterministic.
 */
export function createInterleavingScheduler(
  opts?: InterleavingSchedulerOptions,
): InterleavingScheduler {
  const defaultRng = opts?.rng ?? createSeededRng(1);
  const microtaskTurns = opts?.microtaskTurns ?? 8;
  const queue: ParkedTask[] = [];
  const history: string[] = [];

  const findIndex = (selector?: number | string | RegExp): number => {
    if (selector === undefined) return queue.length > 0 ? 0 : -1;
    if (typeof selector === "number") {
      return selector >= 0 && selector < queue.length ? selector : -1;
    }
    return queue.findIndex((item) => matchesSelector(item.label, selector));
  };

  const scheduler: InterleavingScheduler = {
    schedule<T>(label: string, fn?: () => T | Promise<T>): Promise<T> {
      return new Promise<T>((resolve, reject) => {
        const task: ParkedTask = {
          label,
          async run() {
            try {
              const value = fn ? await fn() : (undefined as T);
              resolve(value);
            } catch (err) {
              reject(err);
            }
          },
          fail(error: unknown) {
            reject(error);
          },
        };
        queue.push(task);
      });
    },
    pause(label: string): Promise<void> {
      return scheduler.schedule(label);
    },
    pending() {
      return queue.map((item) => item.label);
    },
    size() {
      return queue.length;
    },
    has(selector: string | RegExp) {
      return queue.some((item) => matchesSelector(item.label, selector));
    },
    async waitFor(selector: string | RegExp, maxMicrotasks = 64): Promise<string> {
      for (let i = 0; i <= maxMicrotasks; i++) {
        const hit = queue.find((item) => matchesSelector(item.label, selector));
        if (hit) return hit.label;
        await Promise.resolve();
      }
      throw new Error(
        `InterleavingScheduler.waitFor(${String(selector)}) timed out; pending=[${queue.map((t) => t.label).join(", ")}]`,
      );
    },
    async waitForCount(count: number, maxMicrotasks = 64): Promise<void> {
      for (let i = 0; i <= maxMicrotasks; i++) {
        if (queue.length >= count) return;
        await Promise.resolve();
      }
      throw new Error(
        `InterleavingScheduler.waitForCount(${count}) timed out; pending=${queue.length} [${queue.map((t) => t.label).join(", ")}]`,
      );
    },
    async step(selector?: number | string | RegExp): Promise<string | null> {
      const idx = findIndex(selector);
      if (idx < 0) return null;
      const [task] = queue.splice(idx, 1);
      if (!task) return null;
      history.push(task.label);
      await task.run();
      await flushMicrotasks(microtaskTurns);
      return task.label;
    },
    async stepRandom(rng: SeededRng = defaultRng): Promise<string | null> {
      if (queue.length === 0) return null;
      const idx = rng.int(0, queue.length - 1);
      return scheduler.step(idx);
    },
    async stepWithFault(selector: number | string | RegExp, error: unknown): Promise<string> {
      const idx = findIndex(selector);
      if (idx < 0) {
        throw new Error(
          `InterleavingScheduler.stepWithFault(${String(selector)}) found no matching task; pending=[${queue.map((t) => t.label).join(", ")}]`,
        );
      }
      const [task] = queue.splice(idx, 1);
      if (!task) {
        throw new Error(`InterleavingScheduler.stepWithFault(${String(selector)}) failed to pop`);
      }
      history.push(`!fault:${task.label}`);
      task.fail(error);
      await flushMicrotasks(microtaskTurns);
      return task.label;
    },
    async drain(drainOpts): Promise<string[]> {
      const order = drainOpts?.order ?? "fifo";
      const maxSteps = drainOpts?.maxSteps ?? 10_000;
      const rng = drainOpts?.rng ?? defaultRng;
      const executed: string[] = [];
      for (let i = 0; i < maxSteps; i++) {
        if (queue.length === 0) return executed;
        const label =
          order === "fifo"
            ? await scheduler.step(0)
            : order === "lifo"
              ? await scheduler.step(queue.length - 1)
              : await scheduler.stepRandom(rng);
        if (label === null) return executed;
        executed.push(label);
      }
      throw new Error(
        `InterleavingScheduler.drain exceeded maxSteps=${maxSteps}; remaining=[${queue.map((t) => t.label).join(", ")}]`,
      );
    },
    get history() {
      return history;
    },
  };

  return scheduler;
}

export type FaultAction =
  | "pass"
  | "pause"
  | { readonly kind: "throw"; readonly error: Error | (() => Error) };

export interface FaultPlanEntry {
  readonly point: string | RegExp;
  /** Optional 1-indexed hit count on this point; if omitted, applies on every matching hit. */
  readonly onHit?: number;
  /** Optional probability in [0, 1] evaluated with the deterministic RNG. */
  readonly probability?: number;
  readonly action: FaultAction;
}

export interface FaultInjector {
  checkpoint(point: string): Promise<void>;
  hitCount(point: string): number;
  readonly hits: readonly string[];
  readonly scheduler: InterleavingScheduler;
}

/**
 * Deterministic fault injection controller for named execution points
 * (e.g. `llm.chunk`, `tool.execute`, `db.updateRun`, `decision.resolve`).
 */
export function createFaultInjector(opts: {
  readonly rules: readonly FaultPlanEntry[];
  readonly scheduler?: InterleavingScheduler;
  readonly rng?: SeededRng;
}): FaultInjector {
  const rng = opts.rng ?? createSeededRng(1);
  const scheduler = opts.scheduler ?? createInterleavingScheduler({ rng });
  const counts = new Map<string, number>();
  const hits: string[] = [];

  return {
    scheduler,
    get hits() {
      return hits;
    },
    hitCount(point: string) {
      return counts.get(point) ?? 0;
    },
    async checkpoint(point: string): Promise<void> {
      const hit = (counts.get(point) ?? 0) + 1;
      counts.set(point, hit);
      hits.push(`${point}#${hit}`);

      for (const rule of opts.rules) {
        if (!matchesSelector(point, rule.point)) continue;
        if (rule.onHit !== undefined && rule.onHit !== hit) continue;
        if (rule.probability !== undefined && !rng.bool(rule.probability)) continue;

        if (rule.action === "pass") return;
        if (rule.action === "pause") {
          await scheduler.pause(`${point}#${hit}`);
          return;
        }
        const err =
          typeof rule.action.error === "function" ? rule.action.error() : rule.action.error;
        throw err;
      }
    },
  };
}

export type PropertyCheckOutcome = boolean | string | undefined;

export type PropertyChecker<S> =
  | ((state: S) => PropertyCheckOutcome)
  | ((state: S) => void)
  | ((state: S) => Promise<PropertyCheckOutcome>)
  | ((state: S) => Promise<void>);

export interface SafetyInvariant<S> {
  readonly name: string;
  readonly check: PropertyChecker<S>;
}

export interface LivenessProperty<S> {
  readonly name: string;
  readonly check: PropertyChecker<S>;
}

interface PropertyViolation {
  readonly kind: "invariant" | "liveness";
  readonly propertyName: string;
  readonly reason: string;
  readonly cause?: unknown;
}

async function checkProperties<S>(
  kind: "invariant" | "liveness",
  properties: readonly (SafetyInvariant<S> | LivenessProperty<S>)[],
  state: S,
): Promise<PropertyViolation | null> {
  for (const prop of properties) {
    try {
      const outcome = await prop.check(state);
      if (outcome === false) {
        return { kind, propertyName: prop.name, reason: `${prop.name} returned false` };
      }
      if (typeof outcome === "string" && outcome.length > 0) {
        return { kind, propertyName: prop.name, reason: outcome };
      }
    } catch (err) {
      return {
        kind,
        propertyName: prop.name,
        reason: err instanceof Error ? err.message : String(err),
        cause: err,
      };
    }
  }
  return null;
}

function defaultFormatAction<A>(action: A): string {
  if (typeof action === "string") return action;
  try {
    return JSON.stringify(action);
  } catch {
    return String(action);
  }
}

export interface BoundedModelBounds {
  readonly maxDepth?: number;
  readonly maxStates?: number;
  readonly strategy?: "bfs" | "dfs";
}

export interface BoundedModelSpec<S, A> {
  readonly name?: string;
  initialState(): S | Promise<S>;
  actions(state: S): readonly A[] | Promise<readonly A[]>;
  apply(state: S, action: A): S | Promise<S>;
  /** Optional state equivalence key for visited-state deduplication. */
  stateKey?(state: S): string;
  /** Optional quiescence predicate; defaults to `enabledActions.length === 0`. */
  isQuiescent?(state: S, enabledActions: readonly A[]): boolean;
  /** Optional quiescence driver invoked before checking liveness properties. */
  quiesce?(state: S): S | Promise<S>;
  formatAction?(action: A): string;
  formatState?(state: S): string;
  readonly invariants: readonly SafetyInvariant<S>[];
  readonly liveness?: readonly LivenessProperty<S>[];
  readonly bounds?: BoundedModelBounds;
  readonly fullBounds?: BoundedModelBounds;
  /**
   * When true, reconstructs each frontier state by replaying its action prefix from a fresh
   * `initialState()` and calls `teardown(state)` after every check (ideal for mutable SUTs
   * such as SQLite `KernelDb` or `CoreSessionEngine`).
   */
  readonly replayFromInitial?: boolean;
  teardown?(state: S): void | Promise<void>;
}

export interface BoundedModelResult {
  readonly statesExplored: number;
  readonly transitionsExplored: number;
  readonly maxDepthReached: number;
  readonly quiescentStatesChecked: number;
  readonly truncated: boolean;
  readonly formalFull: boolean;
}

/**
 * Explicit-state Bounded Model Checker (BFS by default for shortest counterexample traces).
 * Checks all Safety invariants after every step and all Liveness properties at quiescent states.
 */
export async function exploreBoundedModel<S, A>(
  spec: BoundedModelSpec<S, A>,
): Promise<BoundedModelResult> {
  const formalFull = isFormalFull();
  const activeBounds = formalFull ? (spec.fullBounds ?? spec.bounds) : spec.bounds;
  const maxDepth = activeBounds?.maxDepth ?? (formalFull ? 10 : 6);
  const maxStates = activeBounds?.maxStates ?? (formalFull ? 2000 : 300);
  const strategy = activeBounds?.strategy ?? "bfs";
  const formatAction = spec.formatAction ?? defaultFormatAction;
  const liveness = spec.liveness ?? [];
  const visited = new Set<string>();

  let statesExplored = 0;
  let transitionsExplored = 0;
  let maxDepthReached = 0;
  let quiescentStatesChecked = 0;
  let truncated = false;

  const raiseViolation = (violation: PropertyViolation, actions: readonly A[], state: S): never => {
    const stateSummary = spec.formatState ? spec.formatState(state) : undefined;
    throw new SimulationFailureError(
      {
        kind: violation.kind,
        ...(spec.name ? { modelName: spec.name } : {}),
        propertyName: violation.propertyName,
        reason: violation.reason,
        step: actions.length,
        trace: actions.map(formatAction),
        ...(stateSummary !== undefined ? { stateSummary } : {}),
      },
      violation.cause,
    );
  };

  const checkQuiescentLiveness = async (state: S, actions: readonly A[]): Promise<void> => {
    const target = spec.quiesce ? await spec.quiesce(state) : state;
    if (spec.quiesce) {
      const safetyErr = await checkProperties("invariant", spec.invariants, target);
      if (safetyErr) raiseViolation(safetyErr, actions, target);
    }
    quiescentStatesChecked += 1;
    if (liveness.length === 0) return;
    const liveErr = await checkProperties("liveness", liveness, target);
    if (liveErr) raiseViolation(liveErr, actions, target);
  };

  if (spec.replayFromInitial) {
    const replay = async (actions: readonly A[]): Promise<S> => {
      let state = await spec.initialState();
      try {
        for (const action of actions) {
          state = await spec.apply(state, action);
        }
        return state;
      } catch (err) {
        await spec.teardown?.(state);
        throw err;
      }
    };

    const frontier: Array<{ readonly actions: readonly A[]; readonly depth: number }> = [
      { actions: [], depth: 0 },
    ];

    {
      const init = await spec.initialState();
      try {
        const initErr = await checkProperties("invariant", spec.invariants, init);
        if (initErr) raiseViolation(initErr, [], init);
        if (spec.stateKey) visited.add(spec.stateKey(init));
        statesExplored += 1;
      } finally {
        await spec.teardown?.(init);
      }
    }

    while (frontier.length > 0) {
      const node = strategy === "bfs" ? frontier.shift() : frontier.pop();
      if (!node) break;
      if (node.depth > maxDepthReached) maxDepthReached = node.depth;

      const currentState = await replay(node.actions);
      let enabled: readonly A[];
      try {
        enabled = await spec.actions(currentState);
        const quiescent = spec.isQuiescent
          ? spec.isQuiescent(currentState, enabled)
          : enabled.length === 0;
        if (quiescent) {
          await checkQuiescentLiveness(currentState, node.actions);
        }
      } finally {
        await spec.teardown?.(currentState);
      }

      if (node.depth >= maxDepth) {
        if (enabled.length > 0) truncated = true;
        continue;
      }

      for (const action of enabled) {
        const nextActions = [...node.actions, action];
        const nextState = await replay(nextActions);
        try {
          transitionsExplored += 1;
          const safetyErr = await checkProperties("invariant", spec.invariants, nextState);
          if (safetyErr) raiseViolation(safetyErr, nextActions, nextState);

          const key = spec.stateKey?.(nextState);
          if (key !== undefined && visited.has(key)) continue;
          if (statesExplored >= maxStates) {
            truncated = true;
            continue;
          }
          if (key !== undefined) visited.add(key);
          statesExplored += 1;
          frontier.push({ actions: nextActions, depth: node.depth + 1 });
        } finally {
          await spec.teardown?.(nextState);
        }
      }
    }

    return {
      statesExplored,
      transitionsExplored,
      maxDepthReached,
      quiescentStatesChecked,
      truncated,
      formalFull,
    };
  }

  const init = await spec.initialState();
  const initErr = await checkProperties("invariant", spec.invariants, init);
  if (initErr) raiseViolation(initErr, [], init);
  if (spec.stateKey) visited.add(spec.stateKey(init));
  statesExplored += 1;

  const frontier: Array<{
    readonly state: S;
    readonly actions: readonly A[];
    readonly depth: number;
  }> = [{ state: init, actions: [], depth: 0 }];

  while (frontier.length > 0) {
    const node = strategy === "bfs" ? frontier.shift() : frontier.pop();
    if (!node) break;
    if (node.depth > maxDepthReached) maxDepthReached = node.depth;

    const enabled = await spec.actions(node.state);
    const quiescent = spec.isQuiescent
      ? spec.isQuiescent(node.state, enabled)
      : enabled.length === 0;
    if (quiescent) {
      await checkQuiescentLiveness(node.state, node.actions);
    }

    if (node.depth >= maxDepth) {
      if (enabled.length > 0) truncated = true;
      continue;
    }

    for (const action of enabled) {
      const nextActions = [...node.actions, action];
      const nextState = await spec.apply(node.state, action);
      transitionsExplored += 1;

      const safetyErr = await checkProperties("invariant", spec.invariants, nextState);
      if (safetyErr) raiseViolation(safetyErr, nextActions, nextState);

      const key = spec.stateKey?.(nextState);
      if (key !== undefined && visited.has(key)) continue;
      if (statesExplored >= maxStates) {
        truncated = true;
        continue;
      }
      if (key !== undefined) visited.add(key);
      statesExplored += 1;
      frontier.push({ state: nextState, actions: nextActions, depth: node.depth + 1 });
    }
  }

  return {
    statesExplored,
    transitionsExplored,
    maxDepthReached,
    quiescentStatesChecked,
    truncated,
    formalFull,
  };
}

export interface PropertyTraceBounds {
  readonly runs?: number;
  readonly maxSteps?: number;
}

export interface PropertyTraceSpec<S, A> {
  readonly name?: string;
  readonly baseSeed?: number | string;
  readonly seeds?: readonly (number | string)[];
  setup(rng: SeededRng): S | Promise<S>;
  /** Return enabled actions to pick from uniformly via RNG (alternative to `nextAction`). */
  actions?(state: S, rng: SeededRng, step: number): readonly A[] | Promise<readonly A[]>;
  /** Custom action generator; returning `null`/`undefined` ends the trace at quiescence. */
  nextAction?(
    state: S,
    rng: SeededRng,
    step: number,
  ): A | null | undefined | Promise<A | null | undefined>;
  apply(state: S, action: A, rng: SeededRng): S | Promise<S>;
  /** Optional quiescence hook run after actions finish before checking liveness. */
  quiesce?(state: S, rng: SeededRng): S | Promise<S>;
  teardown?(state: S): void | Promise<void>;
  formatAction?(action: A): string;
  formatState?(state: S): string;
  readonly invariants: readonly SafetyInvariant<S>[];
  readonly liveness?: readonly LivenessProperty<S>[];
  readonly bounds?: PropertyTraceBounds;
  readonly fullBounds?: PropertyTraceBounds;
  /** Attempt greedy counterexample trace shrinking on failure (default true). */
  readonly shrink?: boolean;
}

export interface PropertyTraceResult {
  readonly runsExecuted: number;
  readonly totalSteps: number;
  readonly seedsTested: readonly number[];
  readonly formalFull: boolean;
}

function resolveTraceSeeds<S, A>(spec: PropertyTraceSpec<S, A>, runs: number): number[] {
  const envSeed = process.env.SIM_SEED?.trim();
  if (envSeed) {
    const asNumber = Number(envSeed);
    return [Number.isFinite(asNumber) ? hashSeed(asNumber) : hashSeed(envSeed)];
  }
  if (spec.seeds && spec.seeds.length > 0) {
    return spec.seeds.map(hashSeed);
  }
  const base = hashSeed(spec.baseSeed ?? 0x51a7_c0de);
  const out: number[] = [];
  for (let i = 0; i < runs; i++) {
    out.push((base + Math.imul(i, 0x9e37_79b1)) >>> 0);
  }
  return out;
}

/**
 * Seeded deterministic simulation / property-based trace runner.
 * Supports `FORMAL_FULL=1` bound scaling, `SIM_SEED=<seed>` single-seed reproduction,
 * per-step Safety invariant checks, quiescence Liveness checks, and minimal trace shrinking.
 */
export async function runPropertyTraces<S, A>(
  spec: PropertyTraceSpec<S, A>,
): Promise<PropertyTraceResult> {
  if (!spec.actions && !spec.nextAction) {
    throw new Error("runPropertyTraces requires either `actions` or `nextAction`");
  }
  const formalFull = isFormalFull();
  const activeBounds = formalFull ? (spec.fullBounds ?? spec.bounds) : spec.bounds;
  const runs = activeBounds?.runs ?? (formalFull ? 150 : 25);
  const maxSteps = activeBounds?.maxSteps ?? (formalFull ? 60 : 25);
  const formatAction = spec.formatAction ?? defaultFormatAction;
  const liveness = spec.liveness ?? [];
  const shouldShrink = spec.shrink !== false;
  const seeds = resolveTraceSeeds(spec, runs);

  const replayFixedTrace = async (
    seed: number,
    actions: readonly A[],
    checkLivenessAtEnd: boolean,
  ): Promise<{
    violation: PropertyViolation | null;
    runtimeError?: unknown;
    step: number;
    stateSummary?: string;
  }> => {
    const rootRng = createSeededRng(seed);
    const setupRng = rootRng.fork("setup");
    const applyRng = rootRng.fork("apply");
    const quiesceRng = rootRng.fork("quiesce");
    let state = await spec.setup(setupRng);
    try {
      const initErr = await checkProperties("invariant", spec.invariants, state);
      if (initErr) {
        const stateSummary = spec.formatState ? spec.formatState(state) : undefined;
        return {
          violation: initErr,
          step: 0,
          ...(stateSummary !== undefined ? { stateSummary } : {}),
        };
      }
      for (let i = 0; i < actions.length; i++) {
        state = await spec.apply(state, actions[i] as A, applyRng);
        const safetyErr = await checkProperties("invariant", spec.invariants, state);
        if (safetyErr) {
          const stateSummary = spec.formatState ? spec.formatState(state) : undefined;
          return {
            violation: safetyErr,
            step: i + 1,
            ...(stateSummary !== undefined ? { stateSummary } : {}),
          };
        }
      }
      if (checkLivenessAtEnd) {
        if (spec.quiesce) {
          state = await spec.quiesce(state, quiesceRng);
          const postQuiesceSafety = await checkProperties("invariant", spec.invariants, state);
          if (postQuiesceSafety) {
            const stateSummary = spec.formatState ? spec.formatState(state) : undefined;
            return {
              violation: postQuiesceSafety,
              step: actions.length,
              ...(stateSummary !== undefined ? { stateSummary } : {}),
            };
          }
        }
        if (liveness.length > 0) {
          const liveErr = await checkProperties("liveness", liveness, state);
          if (liveErr) {
            const stateSummary = spec.formatState ? spec.formatState(state) : undefined;
            return {
              violation: liveErr,
              step: actions.length,
              ...(stateSummary !== undefined ? { stateSummary } : {}),
            };
          }
        }
      }
      return { violation: null, step: actions.length };
    } catch (err) {
      const stateSummary = spec.formatState ? spec.formatState(state) : undefined;
      return {
        violation: null,
        runtimeError: err,
        step: actions.length,
        ...(stateSummary !== undefined ? { stateSummary } : {}),
      };
    } finally {
      await spec.teardown?.(state);
    }
  };

  const shrinkTrace = async (
    seed: number,
    originalActions: readonly A[],
    targetKind: "invariant" | "liveness",
    targetProperty: string,
  ): Promise<{
    actions: readonly A[];
    violation: PropertyViolation;
    stateSummary?: string;
  } | null> => {
    let best = [...originalActions];
    let bestViolation: PropertyViolation | null = null;
    let bestSummary: string | undefined;

    const matchesTarget = (
      res: Awaited<ReturnType<typeof replayFixedTrace>>,
    ): res is { violation: PropertyViolation; step: number; stateSummary?: string } =>
      res.violation !== null &&
      res.violation.kind === targetKind &&
      res.violation.propertyName === targetProperty;

    // Confirm replay reproduces before shrinking
    const baseline = await replayFixedTrace(seed, best, targetKind === "liveness");
    if (!matchesTarget(baseline)) return null;
    bestViolation = baseline.violation;
    bestSummary = baseline.stateSummary;
    if (baseline.step < best.length) {
      best = best.slice(0, baseline.step);
    }

    // Greedy 1-minimal removal (bounded passes to keep shrinking fast)
    let improved = true;
    let attempts = 0;
    const maxAttempts = Math.min(200, best.length * 4 + 16);
    while (improved && best.length > 0 && attempts < maxAttempts) {
      improved = false;
      for (let i = 0; i < best.length && attempts < maxAttempts; i++) {
        attempts += 1;
        const candidate = [...best.slice(0, i), ...best.slice(i + 1)];
        const res = await replayFixedTrace(seed, candidate, targetKind === "liveness");
        if (matchesTarget(res)) {
          best = candidate.slice(0, res.step);
          bestViolation = res.violation;
          bestSummary = res.stateSummary;
          improved = true;
          break;
        }
      }
    }

    return bestViolation
      ? {
          actions: best,
          violation: bestViolation,
          ...(bestSummary !== undefined ? { stateSummary: bestSummary } : {}),
        }
      : null;
  };

  let totalSteps = 0;

  for (const seed of seeds) {
    const rootRng = createSeededRng(seed);
    const setupRng = rootRng.fork("setup");
    const actionRng = rootRng.fork("actions");
    const applyRng = rootRng.fork("apply");
    const quiesceRng = rootRng.fork("quiesce");

    const trace: A[] = [];
    let state = await spec.setup(setupRng);
    let failure: {
      violation?: PropertyViolation;
      runtimeError?: unknown;
      stateSummary?: string;
    } | null = null;

    try {
      const initErr = await checkProperties("invariant", spec.invariants, state);
      if (initErr) {
        failure = {
          violation: initErr,
          ...(spec.formatState ? { stateSummary: spec.formatState(state) } : {}),
        };
      }

      for (let step = 0; !failure && step < maxSteps; step++) {
        let action: A | null | undefined;
        if (spec.nextAction) {
          action = await spec.nextAction(state, actionRng, step);
        } else if (spec.actions) {
          const candidates = await spec.actions(state, actionRng, step);
          action = candidates.length > 0 ? actionRng.pick(candidates) : null;
        }
        if (action === null || action === undefined) break;

        trace.push(action);
        totalSteps += 1;
        state = await spec.apply(state, action, applyRng);

        const safetyErr = await checkProperties("invariant", spec.invariants, state);
        if (safetyErr) {
          failure = {
            violation: safetyErr,
            ...(spec.formatState ? { stateSummary: spec.formatState(state) } : {}),
          };
          break;
        }
      }

      if (!failure) {
        if (spec.quiesce) {
          state = await spec.quiesce(state, quiesceRng);
          const postQuiesceSafety = await checkProperties("invariant", spec.invariants, state);
          if (postQuiesceSafety) {
            failure = {
              violation: postQuiesceSafety,
              ...(spec.formatState ? { stateSummary: spec.formatState(state) } : {}),
            };
          }
        }
        if (!failure && liveness.length > 0) {
          const liveErr = await checkProperties("liveness", liveness, state);
          if (liveErr) {
            failure = {
              violation: liveErr,
              ...(spec.formatState ? { stateSummary: spec.formatState(state) } : {}),
            };
          }
        }
      }
    } catch (err) {
      failure = {
        runtimeError: err,
        ...(spec.formatState ? { stateSummary: spec.formatState(state) } : {}),
      };
    } finally {
      await spec.teardown?.(state);
    }

    if (failure) {
      if (failure.violation) {
        const originalLen = trace.length;
        const shrunk =
          shouldShrink && trace.length > 0
            ? await shrinkTrace(seed, trace, failure.violation.kind, failure.violation.propertyName)
            : null;
        const finalActions = shrunk ? shrunk.actions : trace;
        const finalViolation = shrunk ? shrunk.violation : failure.violation;
        const finalSummary = shrunk ? shrunk.stateSummary : failure.stateSummary;

        throw new SimulationFailureError(
          {
            kind: finalViolation.kind,
            ...(spec.name ? { modelName: spec.name } : {}),
            propertyName: finalViolation.propertyName,
            reason: finalViolation.reason,
            seed,
            step: finalActions.length,
            trace: finalActions.map(formatAction),
            originalTraceLength: originalLen,
            ...(finalSummary !== undefined ? { stateSummary: finalSummary } : {}),
          },
          finalViolation.cause,
        );
      }
      throw new SimulationFailureError(
        {
          kind: "runtime",
          ...(spec.name ? { modelName: spec.name } : {}),
          propertyName: "no_unhandled_exception",
          reason:
            failure.runtimeError instanceof Error
              ? failure.runtimeError.message
              : String(failure.runtimeError),
          seed,
          step: trace.length,
          trace: trace.map(formatAction),
          ...(failure.stateSummary !== undefined ? { stateSummary: failure.stateSummary } : {}),
        },
        failure.runtimeError,
      );
    }
  }

  return {
    runsExecuted: seeds.length,
    totalSteps,
    seedsTested: seeds,
    formalFull,
  };
}
