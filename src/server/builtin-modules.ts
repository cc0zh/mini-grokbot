import { attachmentsModuleRegistration } from "./attachments/module.js";
import { collaborationModuleRegistration } from "./collaboration/module.js";
import type { BuiltinModuleRegistration } from "./core/module.js";
import { memoryModuleRegistration } from "./memory/module.js";
import { schedulesModuleRegistration } from "./schedules/module.js";
import { secretaryModuleRegistration } from "./secretary/module.js";
import { skillsModuleRegistration } from "./skills/module.js";
import { workflowModuleRegistration } from "./workflow/module.js";

/**
 * Single host-level registry of built-in vertical business modules.
 * Keeps module enumeration cleanly separated from `app.ts` and `module-storage.ts`.
 */
export const BUILTIN_MODULE_REGISTRATIONS: readonly BuiltinModuleRegistration[] = Object.freeze([
  memoryModuleRegistration,
  skillsModuleRegistration,
  attachmentsModuleRegistration,
  collaborationModuleRegistration,
  secretaryModuleRegistration,
  schedulesModuleRegistration,
  workflowModuleRegistration,
]);

export function getBuiltinModuleIds(): readonly string[] {
  return BUILTIN_MODULE_REGISTRATIONS.map((mod) => mod.id);
}

export function getBuiltinModuleTables(): Readonly<Record<string, readonly string[]>> {
  const owners: Record<string, readonly string[]> = Object.create(null);
  for (const mod of BUILTIN_MODULE_REGISTRATIONS) {
    owners[mod.id] = mod.tables;
  }
  return owners;
}
