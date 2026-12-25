import type { TopicLookupCapability } from "../core/capabilities.js";
import { type BusinessModule, defineBuiltinModule } from "../core/module.js";
import type { ToolExecutionContext } from "../tools/types.js";
import { createMemoryContextContributor } from "./context.js";
import {
  createMemoryRulesApprovalEvaluator,
  createMemoryRulesLifecycleHook,
  readMemorySnapshot,
} from "./memory.js";
import { createMemoryRoutes } from "./routes.js";
import { createMemoryTools } from "./tools.js";

export interface MemoryModuleDeps {
  readonly db: TopicLookupCapability;
  readonly defaultWorkspacePath: string;
  readonly globalDataDir: string;
}

export function createMemoryModule(deps: MemoryModuleDeps): BusinessModule<ToolExecutionContext> {
  const tools = createMemoryTools({ globalDataDir: deps.globalDataDir });
  return {
    id: "memory",
    createTools() {
      return tools;
    },
    createApprovalEvaluators() {
      return [createMemoryRulesApprovalEvaluator()];
    },
    createLifecycleHooks() {
      return [createMemoryRulesLifecycleHook()];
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

export const memoryModuleRegistration = defineBuiltinModule({
  id: "memory",
  tables: [],
  db: ["getTopic"],
  dbBadge: "lookup",
  ports: [],
  bind({ db, env }) {
    return createMemoryModule({
      db,
      defaultWorkspacePath: env.defaultWorkspacePath,
      globalDataDir: env.globalDataDir,
    });
  },
});
