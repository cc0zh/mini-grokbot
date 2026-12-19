import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { expect, it } from "vitest";
import { modelTransport, sseText } from "./openai-stream-fixture.js";
import { createTurnProject } from "./turn-service-fixture.js";

it.concurrent.for(["automatic", "explicit"])(
  "owns the project until its own %s close and removes its files afterwards",
  async (mode, { onTestFinished }) => {
    // Registered first so this assertion runs after the fixture even with concurrent tests.
    onTestFinished(() => {
      expect(fx.desk.isClosed()).toBe(true);
      expect(existsSync(fx.root)).toBe(false);
    });
    await setImmediate();
    const files = { "src/nested/input.txt": mode };
    const options = { files, topicTitle: mode, capabilityPackIds: [] };
    const fx = await createTurnProject(
      modelTransport(() => sseText(mode)),
      options,
    );
    expect(fx.topic).toMatchObject({
      title: mode,
      workspacePath: fx.workspace,
      capabilityPackIds: [],
    });
    expect(readFileSync(join(fx.workspace, "src/nested/input.txt"), "utf8")).toBe(mode);
    expect(existsSync(fx.sandboxRoot)).toBe(true);
    expect(existsSync(fx.skills)).toBe(true);
    const workerId = await fx.coworker();
    await fx.sendAndWait(workerId, "ping");
    expect((await fx.session(workerId)).messages.at(-1)?.text).toBe(mode);
    await fx.perform("dismiss_coworker", { workerId });
    if (mode === "explicit") await fx.close();
    else expect(fx.desk.isClosed()).toBe(false);
  },
);

it("rejects seed paths outside the project before opening the service", async () => {
  const transport = modelTransport(() => sseText("ok"));
  await expect(
    createTurnProject(transport, { files: { "../sibling": "invalid" } }),
  ).rejects.toThrow("Invalid fixture path");
});
