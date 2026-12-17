import { z } from "zod";

export const MAX_IMAGE_RAW_BYTES = 3_538_944;
export const MAX_IMAGE_BASE64_CHARS = 4_718_592;
export const MAX_IMAGE_DIMENSION = 2_000;
export const MAX_IMAGE_PIXELS = 32_000_000;
export const MAX_MESSAGE_ATTACHMENTS = 4;

export const SHA256_HEX_REGEX = /^[0-9a-f]{64}$/;
export const ATTACHMENT_TAG_SOURCE = "\\[attachment:\\s*([0-9a-f]{64})\\s*\\]";

export const sha256HexSchema = z.string().regex(SHA256_HEX_REGEX);

export const rasterImageMimeTypeSchema = z.enum([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
]);

export type RasterImageMimeType = z.infer<typeof rasterImageMimeTypeSchema>;

export const deskAttachmentMetaSchema = z.strictObject({
  sha256: sha256HexSchema,
  mimeType: rasterImageMimeTypeSchema,
  width: z.int().positive().max(MAX_IMAGE_DIMENSION),
  height: z.int().positive().max(MAX_IMAGE_DIMENSION),
  bytes: z.int().positive().max(MAX_IMAGE_RAW_BYTES),
});

export type DeskAttachmentMeta = z.infer<typeof deskAttachmentMetaSchema>;

export const deskUploadAttachmentBodySchema = z.strictObject({
  dataBase64: z
    .string()
    .min(1)
    .max(MAX_IMAGE_BASE64_CHARS + 65_536)
    .refine((t) => !t.includes("\0")),
  mimeType: z
    .string()
    .trim()
    .max(64)
    .refine((t) => !t.includes("\0"))
    .optional(),
  fileName: z
    .string()
    .trim()
    .max(255)
    .refine((t) => !t.includes("\0"))
    .optional(),
});

export type DeskUploadAttachmentBody = z.infer<typeof deskUploadAttachmentBodySchema>;

export const attachmentParamsSchema = z.strictObject({
  sha256: sha256HexSchema,
});
