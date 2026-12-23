import type { BusinessModule } from "../core/module.js";
import type { KernelDb } from "../db.js";
import { loadAttachmentDataUrl, validateStoredAttachments } from "./attachments.js";
import { createAttachmentsRoutes } from "./routes.js";

export { loadAttachmentDataUrl, validateStoredAttachments };

export interface AttachmentsModuleDeps {
  readonly db: Pick<KernelDb, "getTopic">;
}

export function createAttachmentsModule(deps: AttachmentsModuleDeps): BusinessModule {
  return {
    id: "attachments",
    createRoutes() {
      return createAttachmentsRoutes({ db: deps.db });
    },
  };
}
