import { z } from "zod";
import { defineTool, formatJsonToolResult } from "./define-tool.js";

const listProjectFilesSchema = z.strictObject({
  snapshotId: z.string().trim().min(1).max(128).optional(),
});

export const listProjectFilesTool = defineTool({
  descriptor: {
    id: "list_project_files",
    label: "列出项目文件",
    risk: "read",
    progressPhrase: "正在扫描项目文件夹",
    capabilityPack: "project_fs",
    delegatedPolicy: "allow",
  },
  description:
    "列出当前项目绑定文件夹下的目录与文件清单（自动屏蔽 .desk 元信息区；支持可选 snapshotId 查看同项目候选分支快照内的文件清单）。",
  schema: listProjectFilesSchema,
  prepareArguments: (args: unknown) => listProjectFilesSchema.parse(args ?? {}),
  select: ({ listSnapshotFiles, listProjectFiles }) => ({ listSnapshotFiles, listProjectFiles }),
  execute({ listSnapshotFiles, listProjectFiles }, { snapshotId }) {
    return formatJsonToolResult(
      snapshotId
        ? listSnapshotFiles
          ? listSnapshotFiles(snapshotId)
          : { ok: false, code: "snapshot_not_found" }
        : listProjectFiles
          ? listProjectFiles()
          : { ok: false, code: "workspace_not_bound" },
    );
  },
});
