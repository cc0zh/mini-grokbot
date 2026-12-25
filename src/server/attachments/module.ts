import type { TopicLookupCapability } from "../core/capabilities.js";
import { type BusinessModule, defineBuiltinModule } from "../core/module.js";
import {
  buildAttachmentUrl,
  loadAttachmentDataUrl,
  validateStoredAttachments,
} from "./attachments.js";
import { createAttachmentsRoutes } from "./routes.js";

export { buildAttachmentUrl, loadAttachmentDataUrl, validateStoredAttachments };

export interface AttachmentsModuleDeps {
  readonly db: TopicLookupCapability;
}

export function createAttachmentsModule(deps: AttachmentsModuleDeps): BusinessModule {
  return {
    id: "attachments",
    validateAttachments: validateStoredAttachments,
    loadAttachmentDataUrl,
    resolveAttachmentUrl: ({ topicId, attachment }) =>
      buildAttachmentUrl(topicId, attachment.relPath),
    createRoutes() {
      return createAttachmentsRoutes({ db: deps.db });
    },
  };
}

export const attachmentsModuleRegistration = defineBuiltinModule({
  id: "attachments",
  tables: [],
  db: ["getTopic"],
  dbBadge: "lookup",
  ports: [],
  bind({ db }) {
    return createAttachmentsModule({ db });
  },
});
