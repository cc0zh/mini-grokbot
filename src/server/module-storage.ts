import { type OpenKernelDbOptions, openKernelDb } from "./db.js";
import { SCHEDULE_TABLES } from "./schedules/module.js";
import { WORKFLOW_TABLES } from "./workflow/module.js";

// Schema ownership is a composition decision. This is also the compatibility
// list used before any module can open its repository on a v200 database.
export function moduleTableNames(owners: Readonly<Record<string, readonly string[]>>) {
  const assigned = new Map<string, string>();
  for (const [owner, tables] of Object.entries(owners)) {
    for (const table of tables) {
      const name = table.toLowerCase();
      if (!/^[a-z][a-z0-9_]*$/.test(name) || assigned.has(name))
        throw Error(
          `Invalid or overlapping table ${table} (${assigned.get(name) ?? owner}, ${owner})`,
        );
      assigned.set(name, owner);
    }
  }
  return [...assigned.keys()];
}

export function openAppDb(
  path: string,
  options: Omit<OpenKernelDbOptions, "moduleTables">,
  extensions: Readonly<Record<string, readonly string[]>> = {},
) {
  if ("schedules" in extensions || "workflow" in extensions) throw Error("Reserved module name");
  const moduleTables = moduleTableNames({
    schedules: SCHEDULE_TABLES,
    workflow: WORKFLOW_TABLES,
    ...extensions,
  });
  return openKernelDb(path, { ...options, moduleTables });
}
