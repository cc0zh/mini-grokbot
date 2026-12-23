import type { BusinessModule } from "../core/module.js";
import type { KernelDb } from "../db.js";
import type { ToolExecutionContext } from "../tools/types.js";
import { createMemoryContextContributor } from "./context.js";
import { readMemorySnapshot } from "./memory.js";
import { createMemoryRoutes } from "./routes.js";
import { memoryTools } from "./tools.js";

export interface MemoryModuleDeps {
  readonly db: Pick<KernelDb, "getTopic">;
  readonly defaultWorkspacePath: string;
  readonly globalDataDir: string;
}

export function createMemoryModule(deps: MemoryModuleDeps): BusinessModule<ToolExecutionContext> {
  return {
    id: "memory",
    createTools() {
      return memoryTools;
    },
    createContextContributors() {
      return [createMemoryContextContributor(deps.globalDataDir)];
    },
    createRoutes() {
      return createMemoryRoutes({ db: deps.db, globalDataDir: deps.globalDataDir });
    },
    getExtraState() {
      return { globalMemory: readMemorySnapshot(deps.defaultWorkspacePath, deps.globalDataDir) };
    },
  };
}
