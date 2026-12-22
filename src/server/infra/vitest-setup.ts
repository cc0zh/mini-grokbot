import { channel } from "node:diagnostics_channel";
import { setImmediate, setTimeout } from "node:timers/promises";
import { aroundEach, beforeAll } from "vitest";
import { testScope } from "./test-scope-fixture.js";

process.env.GIT_CONFIG_GLOBAL = process.platform === "win32" ? "NUL" : "/dev/null";
process.env.GIT_CONFIG_NOSYSTEM = "1";
for (const key of Object.keys(process.env)) {
  if (/^(?:.*_API_KEY|OPENAI_BASE_URL|(?:HTTP|HTTPS|ALL|NO)_PROXY)$/i.test(key))
    delete process.env[key];
}

if (Object.getOwnPropertyDescriptor(globalThis, "fetch")?.configurable !== false) {
  Object.defineProperty(globalThis, "fetch", {
    value() {
      throw new Error(
        "ERR_UNINJECTED_GLOBAL_FETCH: 测试禁止直连外网或依赖全局 fetch，请向 createService / createTurnService 显式传入 llmFetch",
      );
    },
    writable: false,
    configurable: false,
  });
}

const serviceLabels = new WeakMap<() => void | Promise<void>, string>();

function tracker() {
  return {
    services: new Set<() => void | Promise<void>>(),
    errors: [] as unknown[],
    finished: false,
  };
}

async function verify(scope: ReturnType<typeof tracker>) {
  scope.finished = true;
  const { services, errors } = scope;
  if (services.size) {
    const labels = Array.from(services, (close) => serviceLabels.get(close)).filter(
      (label): label is string => Boolean(label),
    );
    const suffix = labels.length > 0 ? ` (${labels.join(", ")})` : "";
    errors.push(new Error(`Unclosed Service instances: ${services.size}${suffix}`));
  }
  const results = await Promise.allSettled(Array.from(services, async (close) => close()));
  for (const r of results) if (r.status === "rejected") errors.push(r.reason);
  if (errors.length) throw new AggregateError(errors, errors.map(String).join("\n"));
}

beforeAll(() => {
  const created = channel("mini-grokbot.service.created");
  const file = tracker();
  const owner = () => {
    const scope = testScope.getStore();
    return scope && !scope.finished ? scope : file;
  };
  const capture = (error: unknown) => owner().errors.push(error);
  const track = (message: unknown) => {
    const { close, signal, label } = message as {
      close: () => void | Promise<void>;
      signal: AbortSignal;
      label?: string;
    };
    if (signal.aborted) return;
    if (label) serviceLabels.set(close, label);
    const { services } = owner();
    services.add(close);
    signal.addEventListener("abort", () => services.delete(close), { once: true });
  };
  created.subscribe(track);
  process.on("unhandledRejection", capture);
  process.on("uncaughtException", capture);
  return () => {
    created.unsubscribe(track);
    process.off("unhandledRejection", capture);
    process.off("uncaughtException", capture);
    return verify(file);
  };
});

// runTest includes afterEach and the entire LIFO onTestFinished stack.
aroundEach(async (runTest, { onTestFinished }) => {
  const scope = { ...tracker(), onTestFinished };
  await testScope.run(scope, runTest);
  await Promise.all([setImmediate(), setTimeout(0)]);
  return verify(scope);
});
