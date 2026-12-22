import { AsyncLocalStorage } from "node:async_hooks";
import type { TestContext } from "vitest";

export const testScope = new AsyncLocalStorage<{
  onTestFinished: TestContext["onTestFinished"];
  services: Set<() => void | Promise<void>>;
  errors: unknown[];
  finished: boolean;
}>();

// Concurrent tests need the context hook captured by aroundEach, even after an await.
export function onTestFinished(cleanup: () => void | Promise<void>) {
  const scope = testScope.getStore();
  if (!scope || scope.finished) throw new Error("Fixture requires an active test");
  scope.onTestFinished(cleanup);
}
