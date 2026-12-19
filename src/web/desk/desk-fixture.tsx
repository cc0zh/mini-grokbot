import { onTestFinished } from "vitest";
import { CommandDeskApp } from "../desk-app.js";
import { mountDom } from "../dom-test-fixture.js";

export async function mountDesk(
  { request, token }: { request: typeof fetch; token: string },
  initialNav?: Record<string, unknown>,
) {
  const dom = await mountDom(
    <CommandDeskApp request={request} credential={token} />,
    initialNav ? { initialNav } : {},
  );
  onTestFinished(() => dom.cleanup());
  return dom;
}
