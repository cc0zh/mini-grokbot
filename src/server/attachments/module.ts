import type { TopicLookupCapability } from "../core/capabilities.js";
import type { BusinessModule } from "../core/module.js";
import { loadAttachmentDataUrl, validateStoredAttachments } from "./attachments.js";
import { createAttachmentsRoutes } from "./routes.js";

export { loadAttachmentDataUrl, validateStoredAttachments };

export interface AttachmentsModuleDeps {
  readonly db: TopicLookupCapability;
}

export function createAttachmentsModule(deps: AttachmentsModuleDeps): BusinessModule {
  return {
    id: "attachments",
    validateAttachments: validateStoredAttachments,
    loadAttachmentDataUrl,
    createRoutes() {
      return createAttachmentsRoutes({ db: deps.db });
    },
  };
}
