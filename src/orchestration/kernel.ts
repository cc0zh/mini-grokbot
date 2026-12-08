import { existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  type BlindReviewCard,
  blindReviewCardSchema,
  type EvidenceItem,
  type LawCompilerPort,
  type LawGatePort,
  type PrefixCachePort,
  type Project,
  type StageAdapterPort,
  type StageContext,
  type Violation,
} from "../contracts/index.js";
import { type KernelStore, sha256File, treeDigest } from "../state/store.js";

function findFiles(dir: string, root: string, out: string[] = []): string[] {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (entry.name === ".desk" || entry.name === ".git" || entry.name === "node_modules") {
        continue;
      }
      findFiles(path.join(dir, entry.name), root, out);
    } else if (entry.isFile()) {
      out.push(path.relative(root, path.join(dir, entry.name)).split(path.sep).join("/"));
    }
  }
  return out;
}

export class GrokbotKernel {
  readonly laws: LawCompilerPort;
  readonly gate: LawGatePort;
  readonly cache: PrefixCachePort;
  private readonly adapter: StageAdapterPort;
  private turnCounter = 0;

  constructor(
    readonly store: KernelStore,
    deps: {
      laws: LawCompilerPort;
      gate: LawGatePort;
      cache: PrefixCachePort;
      adapter: StageAdapterPort;
    },
  ) {
    this.laws = deps.laws;
    this.gate = deps.gate;
    this.cache = deps.cache;
    this.adapter = deps.adapter;
  }

  resolveColdStart(command: string, explicitProjectId?: string) {
    const projects = this.store.listProjects();
    if (projects.length === 0) throw new Error("No projects registered");

    let chosen: Project | null = explicitProjectId
      ? this.store.getProject(explicitProjectId)
      : null;
    const cmdLower = command.toLowerCase();
    let bestScore = -1;

    if (!chosen) {
      const words = cmdLower.match(/[\u4e00-\u9fff]{2,}|[a-z0-9]{2,}/g) ?? [];
      for (const p of projects) {
        let score = 0;
        if (cmdLower.includes(p.name.toLowerCase())) score += 10;
        for (const tag of p.tags) {
          if (cmdLower.includes(tag.toLowerCase())) score += 6;
        }
        for (const rel of findFiles(p.rootDir, p.rootDir)) {
          const stem = path.basename(rel, path.extname(rel)).toLowerCase();
          if (stem.length >= 2 && cmdLower.includes(stem)) score += 8;
        }
        const cp = this.store.latestCheckpoint(p.id);
        if (cp && words.some((w) => cp.intentSummary.toLowerCase().includes(w))) {
          score += 3;
        }
        if (score > bestScore) {
          bestScore = score;
          chosen = p;
        }
      }
    }

    const project = chosen ?? projects[0];
    if (!project) throw new Error("No project available");

    const jdDir = path.join(project.rootDir, "jd");
    const jdFiles = existsSync(jdDir)
      ? readdirSync(jdDir)
          .map((f) => ({ name: f, mtime: statSync(path.join(jdDir, f)).mtimeMs }))
          .sort((a, b) => b.mtime - a.mtime)
          .map((x) => x.name)
      : [];
    const tokens = cmdLower.match(/[\u4e00-\u9fff]{2,}|[a-z0-9]{2,}/g) ?? [];
    const matchedJd = jdFiles.find((f) => {
      const stem = path.basename(f, path.extname(f)).toLowerCase();
      return cmdLower.includes(stem) || tokens.some((t) => stem.includes(t));
    });
    const jdFile = matchedJd ? `jd/${matchedJd}` : jdFiles[0] ? `jd/${jdFiles[0]}` : "";
    const company = jdFile ? path.basename(jdFile, path.extname(jdFile)) : project.name;
    const resumeFile = existsSync(path.join(project.rootDir, "resume", "base_resume.md"))
      ? "resume/base_resume.md"
      : "";
    const trackerFile = existsSync(path.join(project.rootDir, "tracker.csv")) ? "tracker.csv" : "";

    let stages = ["parse_jd", "rewrite_resume", "sync_tracker", "generate_interview"];
    if (command.includes("简历") && !command.includes("全套")) {
      stages = ["parse_jd", "rewrite_resume"];
    } else if (
      (command.includes("面试") || command.includes("模拟")) &&
      !command.includes("全套")
    ) {
      stages = ["generate_interview"];
    } else if (
      (command.includes("台账") || command.includes("进度")) &&
      !command.includes("全套")
    ) {
      stages = ["sync_tracker"];
    }

    return {
      project,
      ctx: {
        rootDir: project.rootDir,
        company,
        jdFile,
        resumeFile,
        trackerFile,
        role: "Backend Architect",
      } satisfies StageContext,
      stages,
    };
  }

  submitNonBlocking(
    command: string,
    explicitProjectId?: string,
  ): {
    taskId: string;
    status: "queued";
    entryBlockMs: number;
    done: Promise<BlindReviewCard>;
  } {
    const t0 = performance.now();
    const { project } = this.resolveColdStart(command, explicitProjectId);
    const task = this.store.enqueueTask(project.id, command);
    const entryBlockMs = Number((performance.now() - t0).toFixed(4));
    const done = new Promise<BlindReviewCard>((resolve, reject) => {
      queueMicrotask(() => {
        this.executeTask(task.id, command, explicitProjectId).then(resolve).catch(reject);
      });
    });
    return { taskId: task.id, status: "queued", entryBlockMs, done };
  }

  async executeSync(
    command: string,
    explicitProjectId?: string,
    maxRepairs = 3,
  ): Promise<BlindReviewCard> {
    const { project } = this.resolveColdStart(command, explicitProjectId);
    const task = this.store.enqueueTask(project.id, command);
    return this.executeTask(task.id, command, explicitProjectId, maxRepairs);
  }

  private async executeTask(
    taskId: string,
    command: string,
    explicitProjectId?: string,
    maxRepairs = 3,
  ): Promise<BlindReviewCard> {
    const t0 = performance.now();
    const { project, ctx, stages } = this.resolveColdStart(command, explicitProjectId);
    const beforeManifest = this.store.scanAndStoreBlobs(project.rootDir);

    this.turnCounter += 1;
    this.cache.buildTurnPrompt(
      this.turnCounter,
      project.id,
      treeDigest(beforeManifest),
      command,
      stages.join("->"),
    );

    const stagedFiles = new Map<string, string>();
    let totalRepairs = 0;

    for (const stage of stages) {
      let violations: Violation[] = [];
      let committed = false;
      for (let attempt = 0; attempt <= maxRepairs; attempt++) {
        const produced = await this.adapter.generateStage(stage, ctx, violations);
        violations = this.gate.verifyArtifacts(project.id, produced);
        if (violations.length === 0) {
          for (const [rel, content] of Object.entries(produced)) {
            const abs = path.join(project.rootDir, ...rel.split("/"));
            mkdirSync(path.dirname(abs), { recursive: true });
            writeFileSync(abs, content, "utf8");
            stagedFiles.set(rel, content);
          }
          committed = true;
          break;
        }
        totalRepairs += 1;
      }
      if (!committed) {
        throw new Error(
          `LawGate blocked stage '${stage}' after ${maxRepairs} repairs: ${JSON.stringify(violations)}`,
        );
      }
    }

    const evidence: EvidenceItem[] = [];
    const changedFiles: Array<{ file: string; bytes: number; sha256: string }> = [];
    for (const [rel, content] of stagedFiles.entries()) {
      const abs = path.join(project.rootDir, ...rel.split("/"));
      const sha = sha256File(abs).slice(0, 8);
      changedFiles.push({ file: rel, bytes: Buffer.byteLength(content, "utf8"), sha256: sha });
      const lines = content.split(/\r?\n/);
      for (let idx = 0; idx < lines.length; idx++) {
        const line = lines[idx] ?? "";
        const m = line.match(/\[证据:([^\]]+)\]/);
        if (m?.[1]) {
          evidence.push({
            claim: line.slice(0, 64),
            source: m[1],
            artifact: `${rel}:L${idx + 1}@${sha}`,
          });
        }
      }
    }

    const why = `指令「${command}」自动对齐 ${ctx.company} 与项目物理定律，完成 ${stages.length} 阶段联动交付。`;
    const cp = this.store.createCheckpoint(
      project.id,
      `${command} (${stages.join("->")})`,
      why,
      evidence,
      "commit",
    );
    const activeLaws = this.laws.listActiveLaws(project.id).length;
    const card = blindReviewCardSchema.parse({
      taskId,
      projectId: project.id,
      projectName: project.name,
      intentResolved: `${project.name} / ${ctx.company} (${stages.join(" -> ")})`,
      changedFiles,
      why,
      evidence: evidence.slice(0, 10),
      lawsVerified: activeLaws,
      repairRounds: totalRepairs,
      checkpointId: cp.id,
      elapsedMs: Number((performance.now() - t0).toFixed(3)),
    });
    this.store.completeTask(taskId, card, cp.id);
    return card;
  }

  rewindAndCompileLaw(checkpointId: string, reason: string, targetRelPath = "*") {
    const cp = this.store.getCheckpoint(checkpointId);
    if (!cp) return { ok: false as const, error: "checkpoint_not_found" };
    const rw = this.store.atomicRewind(checkpointId, reason);
    if (!rw.ok) return rw;
    const compiledLawIds = this.laws.compileFromReason(cp.projectId, reason, targetRelPath, cp.id);
    return { ...rw, compiledLawIds };
  }

  recordHumanEditAndCompileLaw(
    projectId: string,
    relPath: string,
    beforeText: string,
    afterText: string,
    reason = "",
  ): string[] {
    const cp = this.store.latestCheckpoint(projectId);
    return this.laws.compileFromHumanEdit(
      projectId,
      relPath,
      beforeText,
      afterText,
      reason,
      cp?.id ?? null,
    );
  }
}
