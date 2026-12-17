import { z } from "zod";
import type { CheckpointFileChange } from "../../shared/workspace-protocol.js";

export interface CowReadonlyMount {
  readonly name: string;
  readonly mountPath: string;
  readonly targetRealPath: string;
}

export type MemoryFileState =
  | { readonly state: "unbound" }
  | { readonly state: "unsafe" }
  | { readonly state: "missing" }
  | { readonly state: "present"; readonly sha256: string };

export const workspaceManifestEntrySchema = z.strictObject({
  sha256: z.string().min(1),
  size: z.int().nonnegative(),
  mtimeMs: z.number().nonnegative(),
});

export const workspaceManifestSchema = z.record(z.string().min(1), workspaceManifestEntrySchema);
export const snapshotReadSetSchema = z.record(z.string().min(1), z.string());

export type WorkspaceManifestEntry = z.infer<typeof workspaceManifestEntrySchema>;
export type WorkspaceManifest = z.infer<typeof workspaceManifestSchema>;
export type SnapshotReadSet = z.infer<typeof snapshotReadSetSchema>;

export function diffManifests(
  before: Readonly<WorkspaceManifest>,
  after: Readonly<WorkspaceManifest>,
): CheckpointFileChange[] {
  const paths = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort();
  const changes: CheckpointFileChange[] = [];
  for (const relPath of paths) {
    const prev = before[relPath];
    const next = after[relPath];
    if (!prev && next) {
      changes.push({
        path: relPath,
        change: "added",
        beforeHash: null,
        afterHash: next.sha256,
        sizeBytes: next.size,
      });
    } else if (prev && !next) {
      changes.push({
        path: relPath,
        change: "deleted",
        beforeHash: prev.sha256,
        afterHash: null,
        sizeBytes: 0,
      });
    } else if (prev && next && prev.sha256 !== next.sha256) {
      changes.push({
        path: relPath,
        change: "modified",
        beforeHash: prev.sha256,
        afterHash: next.sha256,
        sizeBytes: next.size,
      });
    }
  }
  return changes;
}
