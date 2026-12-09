export function makeRng(seed) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

export function runProperty(name, trials, gen, check, shrink) {
  const rng = makeRng(0x5eed1234 + name.length * 7919);
  for (let i = 0; i < trials; i += 1) {
    const sample = gen(rng, i);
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
}
