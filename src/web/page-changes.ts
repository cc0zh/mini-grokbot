import type { Page } from "../contracts/index.js";

/** Only adjacent versions can identify what changed in one Run. */
export function changedPageBlocks(previous: Page | null, next: Page): string[] {
  if (previous?.id !== next.id || next.version !== previous.version + 1) return [];
  const before = new Map(previous.blocks.map(({ id, text }) => [id, text]));
  return next.blocks.filter(({ id, text }) => before.get(id) !== text).map(({ id }) => id);
}

export function deletedPageBlockCount(previous: Page | null, next: Page): number {
  if (previous?.id !== next.id || next.version !== previous.version + 1) return 0;
  const after = new Set(next.blocks.map(({ id }) => id));
  return previous.blocks.filter(({ id }) => !after.has(id)).length;
}
