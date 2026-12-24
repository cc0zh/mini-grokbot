import path from "node:path";
import type { TopicLookupCapability } from "../core/capabilities.js";
import { type BusinessModule, defineBuiltinModule } from "../core/module.js";
import type { ToolExecutionContext } from "../tools/types.js";
import { createSkillInputAugmenter } from "./context.js";
import { createSkillsRoutes } from "./routes.js";
import { createSkillTools } from "./tools.js";

export interface SkillsModuleDeps {
  readonly db: TopicLookupCapability;
  readonly defaultWorkspacePath: string;
  readonly globalSkillsDir: string;
  readonly builtinSkillsDir: string;
}

export function createSkillsModule(deps: SkillsModuleDeps): BusinessModule<ToolExecutionContext> {
  const tools = createSkillTools({
    globalSkillsDir: deps.globalSkillsDir,
    builtinSkillsDir: deps.builtinSkillsDir,
  });
  return {
    id: "skills",
    createTools() {
      return tools;
    },
    createInputAugmenters() {
      return [
        createSkillInputAugmenter({
          workspacePath: deps.defaultWorkspacePath,
          globalSkillsDir: deps.globalSkillsDir,
          builtinSkillsDir: deps.builtinSkillsDir,
        }),
      ];
    },
    createRoutes() {
      return createSkillsRoutes(deps);
    },
  };
}

export const skillsModuleRegistration = defineBuiltinModule({
  id: "skills",
  tables: [],
  db: ["getTopic"],
  dbBadge: "lookup",
  ports: [],
  bind({ db, env }) {
    return createSkillsModule({
      db,
      defaultWorkspacePath: env.defaultWorkspacePath,
      globalSkillsDir: path.join(env.globalDataDir, "skills"),
      builtinSkillsDir: env.builtinAssetsDir ?? path.resolve("skills"),
    });
  },
});
