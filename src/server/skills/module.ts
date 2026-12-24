import type { TopicLookupCapability } from "../core/capabilities.js";
import type { BusinessModule } from "../core/module.js";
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
