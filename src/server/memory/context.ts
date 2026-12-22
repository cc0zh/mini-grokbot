import type { ContextContributor } from "../core/context.js";
import { formatMemoryBlock, readMemorySnapshot } from "./memory.js";

const MEMORY_RULES_INSTRUCTION = "Follow owner rules strictly. Do not attempt to modify RULES.md.";

export function createMemoryContextContributor(globalDataDir?: string | null): ContextContributor {
  return {
    id: "memory",
    readSystemFragment({ workspacePath }) {
      const snap = readMemorySnapshot(workspacePath, globalDataDir ?? undefined);
      const block = formatMemoryBlock(snap);
      const content = block ? `${MEMORY_RULES_INSTRUCTION}\n\n${block}` : MEMORY_RULES_INSTRUCTION;
      return {
        content,
        fingerprint: snap.fingerprint,
      };
    },
    formatChangedNotice() {
      return "[Memory notice: RULES.md or MEMORY.md changed since thread prefix was frozen.]";
    },
  };
}
