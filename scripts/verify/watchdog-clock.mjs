import assert from "node:assert/strict";
import { mock } from "node:test";

// Advance both the service's monotonic deadline checks and its actual scheduled wakeups.
// Socket I/O and AbortSignal.timeout safety bounds still use real time.
export async function withWatchdogClock(verify) {
  let now = 0;
  let dispatched = 0;
  const clock = mock.method(performance, "now", () => now);
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    return await verify((target, dispatch = true) => {
      assert(target >= now);
      now = target;
      if (dispatch) {
        mock.timers.tick(target - dispatched);
        dispatched = target;
      }
    });
  } finally {
    mock.timers.reset();
    clock.mock.restore();
  }
}
