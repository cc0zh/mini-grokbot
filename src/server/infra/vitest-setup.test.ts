import { expect, it } from "vitest";

it("starts offline without host credentials, proxies or Git preferences", () => {
  expect(process.env.GIT_CONFIG_GLOBAL).toBe(process.platform === "win32" ? "NUL" : "/dev/null");
  expect(process.env.GIT_CONFIG_NOSYSTEM).toBe("1");
  for (const key of [
    "OPENAI_API_KEY",
    "OPENAI_BASE_URL",
    "EXA_API_KEY",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "ALL_PROXY",
    "NO_PROXY",
  ]) {
    expect(process.env[key], key).toBeUndefined();
    expect(process.env[key.toLowerCase()], key).toBeUndefined();
  }
  expect(Object.getOwnPropertyDescriptor(globalThis, "fetch")).toMatchObject({
    configurable: false,
    writable: false,
  });
});
