export const MIN_PBT_TRIALS = 8;

function sampleKey(value) {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

export function makeRng(seed) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

export function runProperty(name, trials, gen, check, shrink) {
  if (typeof name !== "string" || name.trim().length === 0) {
    throw new Error("PBT property name must be a non-empty string");
  }
  if (!Number.isInteger(trials) || trials < MIN_PBT_TRIALS) {
    throw new Error(`PBT [${name}] requires integer trials >= ${MIN_PBT_TRIALS}, got ${trials}`);
  }
  if (typeof gen !== "function" || typeof check !== "function") {
    throw new Error(`PBT [${name}] requires generator and check functions`);
  }
  const rng = makeRng(0x5eed1234 + name.length * 7919);
  const seenSamples = new Set();
  for (let i = 0; i < trials; i += 1) {
    const sample = gen(rng, i);
    seenSamples.add(sampleKey(sample));
    try {
      check(sample);
    } catch (err) {
      let minimal = sample;
      let lastErr = err;
      if (shrink) {
        for (const candidate of shrink(sample)) {
          try {
            check(candidate);
          } catch (subErr) {
            minimal = candidate;
            lastErr = subErr;
          }
        }
      }
      const msg = lastErr instanceof Error ? lastErr.message : String(lastErr);
      throw new Error(
        `PBT [${name}] failed at trial ${i} (shrunk=${JSON.stringify(minimal)}): ${msg}`,
      );
    }
  }
  if (seenSamples.size < 2) {
    throw new Error(
      `PBT [${name}] generator produced constant output across ${trials} trials; use rng to vary inputs`,
    );
  }
}
