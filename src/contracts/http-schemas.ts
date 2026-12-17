import { z } from "zod";
import { contractId, contractNonblankText, scheduleSchema } from "./domain.js";
import {
  checkpointSchema,
  fileExplainEntrySchema,
  workspaceEntrySchema,
  workspacePreviewSchema,
} from "./workspace-schemas.js";

const id = contractId;
const nonblankText = contractNonblankText;

export const deskWorkspaceTreeResponseSchema = z.strictObject({
  workspacePath: z.string().nullable(),
  entries: z.array(workspaceEntrySchema),
});

export const deskWorkspaceFileResponseSchema = z.strictObject({
  workspacePath: nonblankText,
  preview: workspacePreviewSchema,
});

export const deskWorkspaceOpenResponseSchema = z.strictObject({
  opened: z.literal(true),
  path: nonblankText,
});

export const deskDirectoryEntrySchema = z.strictObject({
  name: nonblankText,
  path: nonblankText,
});

export const deskBrowseDirectoriesResponseSchema = z.strictObject({
  currentPath: nonblankText,
  parentPath: nonblankText.nullable(),
  roots: z.array(z.strictObject({ label: nonblankText, path: nonblankText })),
  entries: z.array(deskDirectoryEntrySchema),
});

export const deskListCheckpointsResponseSchema = z.strictObject({
  checkpoints: z.array(checkpointSchema),
});

export const deskExplainFileResponseSchema = z.strictObject({
  path: nonblankText,
  history: z.array(fileExplainEntrySchema),
});

export const deskListSchedulesResponseSchema = z.strictObject({
  schedules: z.array(scheduleSchema),
});

export const deskDeleteScheduleResponseSchema = z.strictObject({
  deleted: z.literal(true),
  scheduleId: id,
});
