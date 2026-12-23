import type { BusinessModule } from "../core/module.js";
import type { KernelDb } from "../db.js";
import type { ToolExecutionContext } from "../tools/types.js";
import { createSkillInputAugmenter } from "./context.js";
import { createSkillsRoutes } from "./routes.js";
import { skillTools } from "./tools.js";

export interface SkillsModuleDeps {
  readonly db: Pick<KernelDb, "getTopic">;
  readonly defaultWorkspacePath: string;
  readonly globalSkillsDir: string;
  readonly builtinSkillsDir: string;
}

export function createSkillsModule(deps: SkillsModuleDeps): BusinessModule<ToolExecutionContext> {
  return {
    id: "skills",
    createTools() {
      return skillTools;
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
