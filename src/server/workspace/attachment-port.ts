import type { DeskAttachmentMeta, RasterImageMimeType } from "../../shared/attachment-schemas.js";

export interface AttachmentCasRecord {
  readonly sha256: string;
  readonly mimeType: RasterImageMimeType;
  readonly width: number;
  readonly height: number;
  readonly byteLength: number;
  readonly bytes: Uint8Array;
}

export interface AttachmentCasPort {
  putVerifiedImage(input: {
    readonly bytes: Uint8Array;
    readonly mimeType: RasterImageMimeType;
    readonly width: number;
    readonly height: number;
  }): DeskAttachmentMeta;
  get(sha256: string): AttachmentCasRecord | null;
  has(sha256: string): boolean;
}

export interface VisionHydrationOptions {
  readonly supportsVision: boolean;
  readonly attachmentCas?: AttachmentCasPort | undefined;
}
