import { Window } from "happy-dom";
import { type Environment, populateGlobal } from "vitest/runtime";

// The built-in happy-dom teardown deletes fetch. Leave it owned by vitest-setup.
export default {
  name: "happy-dom",
  viteEnvironment: "client",
  setup(global) {
    const win = new Window({
      url: "http://localhost:3000",
      console: global.console,
      settings: { disableErrorCapturing: true },
    });
    const { keys, originals } = populateGlobal(global, win, {
      bindFunctions: true,
      additionalKeys: [
        "Request",
        "Response",
        "MessagePort",
        "Headers",
        "AbortController",
        "AbortSignal",
        "URL",
        "URLSearchParams",
        "FormData",
      ],
    });
    return {
      async teardown() {
        await win.happyDOM.abort();
        win.close();
        for (const key of keys) Reflect.deleteProperty(global, key);
        for (const [key, descriptor] of originals) Object.defineProperty(global, key, descriptor);
      },
    };
  },
} satisfies Environment;
