// Rakazo contributors, elie222/rakazo @ 903a9e3,
// packages/core/src/primitives/prompt-data.ts (Apache-2.0).
// Extracted this function unchanged; omitted the unused inverse.
export function escapePromptData(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}
