export const MIN_PBT_TRIALS = 2;
const MAX_SHRINK_STEPS = 64;

export type PbtRng = () => number;

function sampleKey(value: unknown): string {
  try {
    return JSON.stringify(value, (_key, item) => (item instanceof Set ? [...item] : item));
  } catch {
    return String(value);
  }
}

export function makeRng(seed: number): PbtRng {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

export async function runProperty<T>(
  name: string,
  trials: number,
  gen: (rng: PbtRng, trialIndex: number) => T | Promise<T>,
  check: (sample: T) => void | Promise<void>,
  shrink: (sample: T) => Iterable<T>,
): Promise<void> {
  if (typeof name !== "string" || name.trim().length === 0) {
    throw new Error("PBT property name must be a non-empty string");
  }
  if (!Number.isInteger(trials) || trials < MIN_PBT_TRIALS) {
    throw new Error(`PBT [${name}] requires integer trials >= ${MIN_PBT_TRIALS}, got ${trials}`);
  }
  if (typeof gen !== "function" || typeof check !== "function") {
    throw new Error(`PBT [${name}] requires generator and check functions`);
  }
  if (typeof shrink !== "function") {
    throw new Error(`PBT [${name}] requires a shrink(sample) generator function`);
  }
  const rng = makeRng(0x5eed1234 + name.length * 7919);
  const seenSamples = new Set<string>();
  for (let i = 0; i < trials; i += 1) {
    const sample: T = await gen(rng, i);
    seenSamples.add(sampleKey(sample));
    try {
      await check(sample);
    } catch (err) {
      let minimal = sample;
      let lastErr = err;
      let steps = 0;
      while (steps < MAX_SHRINK_STEPS) {
        let improved = false;
        const currentKey = sampleKey(minimal);
        for (const candidate of shrink(minimal)) {
          if (sampleKey(candidate) === currentKey) continue;
          try {
            await check(candidate);
          } catch (subErr) {
            minimal = candidate;
            lastErr = subErr;
            improved = true;
            steps += 1;
            break;
          }
        }
        if (!improved) break;
      }
      const msg = lastErr instanceof Error ? lastErr.message : String(lastErr);
      throw new Error(
        `PBT [${name}] failed at trial ${i} after ${steps} shrink step(s) (shrunk=${sampleKey(minimal)}): ${msg}`,
      );
    }
  }
  if (seenSamples.size < 2) {
    throw new Error(
      `PBT [${name}] generator produced constant output across ${trials} trials; use rng to vary inputs`,
    );
  }
}
