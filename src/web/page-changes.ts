import type { Page } from "../contracts.js";

/** Only adjacent versions can identify what changed in one Run. */
export function changedPageBlocks(previous: Page | null, next: Page): string[] {
  if (previous?.id !== next.id || next.version !== previous.version + 1) return [];
  const before = new Map(previous.blocks.map(({ id, text }) => [id, text]));
  return next.blocks
    .filter(({ id, text }) => before.has(id) && before.get(id) !== text)
    .map(({ id }) => id);
}
