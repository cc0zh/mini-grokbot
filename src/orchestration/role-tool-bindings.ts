import {
  type ActivateSkillInput,
  type ControlPlaneToolHandlers,
  type DataPlaneToolHandlers,
  type DispatchedWorkerRecord,
  type EmpiricalTurnEvidence,
  type EpochFenceToken,
  type FrozenSkillCatalog,
  type InspectReceiptInput,
  mintEpochFenceToken,
  type ReplyWorkerAskInput,
  type SnapshotSandboxMode,
  type SpawnSubagentInput,
  TOOL_CATALOG,
  type TodoWriteInput,
  type ToolHandlerMap,
  type Topic,
  type WorkerAskInput,
  type WorkerSession,
} from "../contracts/index.js";
import { ImagePolicy } from "../governance/image-policy.js";
import { SkillPolicy } from "../governance/skill-policy.js";
import { TodoPolicy } from "../governance/todo-policy.js";
import {
  dismissCoworkerOp,
  dispatchWorker,
  getWorkerReceipt,
  isTurnLive,
  listTopicsSummary,
  stopWorkerOp,
  withFencedTurn,
} from "./desk-actions.js";
import type { DeskRuntimeContext } from "./desk-types.js";
import { interpretKernelEffects } from "./effect-interpreter.js";
import {
  readAgentMemoryOp,
  resolveMemoryTargetTopicId,
  searchAgentMemoryOp,
  writeTopicRuleForWorkerOp,
} from "./memory-operations.js";
import {
  handleReplyWorkerAskOp,
  handleWorkerAskOp,
  inspectReceiptForActor,
  sessionActivityOp,
  sessionReadOp,
  sessionStatsOp,
} from "./receipt-and-ask-ops.js";
import { manageSchedule } from "./schedule-runner.js";
import {
  consumeCallbackHandoffInTx,
  evaluateControlCallbackDispatchInTx,
  type ScoutHandoffTopicAllowance,
} from "./scout-handoff.js";
import { deliverSignal as mailboxDeliverSignal } from "./session-mailbox.js";
import { EMPTY_SKILL_CATALOG } from "./skill-sessions.js";
import { spawnSubagentOp } from "./subagent-operations.js";
import { cancelWorkflowOp, dispatchWorkflowOp, resumeWorkflowOp } from "./workflow-runner.js";

export interface TurnToolBindingTurnMeta {
  readonly threadId: string;
  readonly runId: string;
  readonly epoch: number;
  readonly turnFence: EpochFenceToken;
  readonly inputText: string;
  readonly inputMessageId: string | null;
}

function buildControlDispatchInput(
  ctx: DeskRuntimeContext,
  turn: TurnToolBindingTurnMeta,
  turnExplicitSkills: readonly string[],
  args: Parameters<ControlPlaneToolHandlers["dispatchWorker"]>[0],
  handoff: ScoutHandoffTopicAllowance | null,
) {
  const mergedSkills = SkillPolicy.mergeSkillNames(turnExplicitSkills, args.skills);
  const validAttachments = ImagePolicy.filterValidCasAttachments(args.attachments, (sha) =>
    Boolean(ctx.attachments?.has(sha)),
  );
  const effectivePrompt = ImagePolicy.composeTextWithAttachments(
    args.prompt ?? args.task,
    validAttachments,
  );
  const effectiveTask = ImagePolicy.composeTextWithAttachments(args.task, validAttachments);
  const extraPayload =
    mergedSkills.length > 0
      ? { ...args.extraPayload, skills: [...mergedSkills] }
      : args.extraPayload;
  const resolvedOriginMsgId =
    args.originMessageId ?? handoff?.originMessageId ?? turn.inputMessageId;
  const input: Parameters<typeof dispatchWorker>[1] = {
    topicId: args.topicId,
    ...(args.brief ? { brief: args.brief } : {}),
    prompt: effectivePrompt,
    task: effectiveTask,
    ...(args.requiresApproval !== undefined ? { requiresApproval: args.requiresApproval } : {}),
    ...(args.workerSessionId ? { workerSessionId: args.workerSessionId } : {}),
    ...(args.agentType ? { agentType: args.agentType } : {}),
    ...(args.lifecycleMode ? { lifecycleMode: args.lifecycleMode } : {}),
    ...(args.stage ? { stage: args.stage } : {}),
    originSessionId: args.originSessionId ?? turn.threadId,
    ...(resolvedOriginMsgId ? { originMessageId: resolvedOriginMsgId } : {}),
    originText: args.originText ?? handoff?.originText ?? turn.inputText,
    ...(extraPayload ? { extraPayload } : {}),
    requestedBy: "secretary",
  };
  return { input, mergedSkills, effectivePrompt };
}

export function buildControlPlaneToolBindings(
  ctx: DeskRuntimeContext,
  turn: TurnToolBindingTurnMeta,
  sessionKind: "secretary",
  actorTopicId: string | null,
  allowDispatch: boolean,
  dispatchedWorkers: DispatchedWorkerRecord[],
  allowedCallbackWorkerIds: ReadonlySet<string> | null = null,
  allowedHandoffTopics: ReadonlyMap<string, ScoutHandoffTopicAllowance> | null = null,
  onHandoffCardCleared?: () => void,
  onDispatchAcceptedInTx?: (workerSessionId: string) => void,
): {
  handlers: ControlPlaneToolHandlers;
  toolHandlers: ToolHandlerMap;
} {
  const { turnFence } = turn;
  const turnExplicitSkills = SkillPolicy.parseLeadingSkillInvocations(turn.inputText).skillNames;
  const consumedHandoffTopics = new Set<string>();
  const message = "Worker 已异步启动。请立即结束当前回合，等待异步回传，不要在本回合轮询该会话。";
  const pollingNotice = (workerSessionId: string) =>
    dispatchedWorkers.some((record) => record.workerSessionId === workerSessionId)
      ? { ok: true, code: "await_worker_callback", workerSessionId, message }
      : null;
  const fence = <T, R>(onCommit: () => T, onStale: R) =>
    withFencedTurn(ctx, turnFence, onCommit, onStale);

  const handlers: ControlPlaneToolHandlers = {
    createTopic: (args) => {
      if (!isTurnLive(ctx, turnFence)) {
        return { ok: false, code: "stale_epoch" };
      }
      return fence(
        () => ({
          ok: true,
          topic: ctx.createTopic({
            title: args.title,
            ...(args.workspacePath ? { workspacePath: args.workspacePath } : {}),
            autoDispatch: args.autoDispatch ?? true,
          }),
        }),
        { ok: false, code: "stale_epoch" },
      );
    },
    dispatchWorker: (args) =>
      fence(
        () => {
          const gate = evaluateControlCallbackDispatchInTx({
            store: ctx.store,
            topicId: args.topicId,
            workerSessionId: args.workerSessionId,
            agentType: args.agentType,
            allowedCallbackWorkerIds,
            allowedHandoffTopics,
            consumedHandoffTopics,
          });
          if (!gate.ok) {
            return {
              accepted: false as const,
              code: "callback_target_locked" as const,
              reason: gate.reason,
            };
          }
          const handoff = gate.mode === "scout_handoff" ? gate.handoffAllowance : null;
          const built = buildControlDispatchInput(ctx, turn, turnExplicitSkills, args, handoff);
          const leaseExp = ctx.store.getTopicFocusLease(args.topicId);
          const retryFilter =
            gate.mode === "retry" && allowedCallbackWorkerIds !== null
              ? { allowedCallbackWorkerIds }
              : {};
          const res = dispatchWorker(ctx.store, built.input, {
            activeRunThreadIds: ctx.store.listActiveRunThreadIds(),
            activeHumanTurnWorkerIds: ctx.store.listActiveHumanWorkerIds(),
            focusLeaseActive: leaseExp !== null && Date.now() < leaseExp,
            ...retryFilter,
          });
          if (handoff && (res.accepted || res.code === "approval_required")) {
            consumedHandoffTopics.add(args.topicId);
            if (consumeCallbackHandoffInTx(ctx.store, handoff)) onHandoffCardCleared?.();
          }
          ctx.store.afterCommit(() => {
            dispatchedWorkers.push({
              topicId: args.topicId,
              ...(args.brief ? { brief: args.brief } : {}),
              prompt: built.effectivePrompt,
              ...(res.accepted
                ? {
                    workerSessionId: res.workerSessionId,
                    ...(res.dispatchedPrompt ? { dispatchedPrompt: res.dispatchedPrompt } : {}),
                  }
                : res.code === "approval_required"
                  ? { attentionItemId: res.attentionItemId }
                  : {}),
            });
          });
          if (!res.accepted) return res;
          const { workerSessionId } = res;
          onDispatchAcceptedInTx?.(workerSessionId);
          if (built.mergedSkills.length > 0) {
            ctx.store.afterCommit(() =>
              ctx.skillSessions?.assignSkills(workerSessionId, built.mergedSkills),
            );
          }
          ctx.store.afterCommit(() => {
            interpretKernelEffects(ctx, [
              {
                type: "spawn_turn",
                threadId: workerSessionId,
                runId: "",
                epoch: 0,
                ownerKind: "secretary",
                inputText: res.dispatchedPrompt ?? built.effectivePrompt,
              },
            ]);
          });
          return { ...res, message };
        },
        { accepted: false as const, code: "stale_epoch" as const },
      ),
    steerWorker: (args) => {
      const res = fence(() => {
        const validAttachments = ImagePolicy.filterValidCasAttachments(args.attachments, (sha) =>
          Boolean(ctx.attachments?.has(sha)),
        );
        const effectiveInstruction = ImagePolicy.composeTextWithAttachments(
          args.instruction,
          validAttachments,
        );
        return mailboxDeliverSignal(
          ctx,
          args.workerSessionId,
          effectiveInstruction,
          "control_plane",
        );
      }, null);
      if (!res) return { ok: false, accepted: false, code: "stale_epoch" };
      return res.ok
        ? {
            ok: true,
            accepted: true,
            delivered: res.delivered,
            workerSessionId: res.workerSessionId ?? args.workerSessionId,
            workerState: res.workerState ?? "running",
          }
        : { ok: false, accepted: false, code: res.code };
    },
    stopWorker: (args) => {
      const stopped = fence(() => stopWorkerOp(ctx, args.workerSessionId), null);
      if (!stopped) return { accepted: false, code: "stale_epoch" };
      return stopped.status === 200
        ? {
            accepted: true,
            workerSessionId: stopped.workerSession.id,
            workerState: "paused" as const,
          }
        : { accepted: false, code: stopped.code };
    },
    dismissCoworker: (args) => {
      const dismissed = fence(() => dismissCoworkerOp(ctx, args.workerSessionId), null);
      if (!dismissed) return { ok: false, accepted: false, code: "stale_epoch" };
      return dismissed.status === 200
        ? {
            ok: true,
            accepted: true,
            workerSessionId: dismissed.workerSession.id,
            dismissedAt: dismissed.workerSession.dismissedAt,
          }
        : { ok: false, accepted: false, code: dismissed.code };
    },
    getWorkerReceipt: (args) =>
      pollingNotice(args.workerSessionId) ?? getWorkerReceipt(ctx.store, args.workerSessionId),
    sessionStats: (args) => pollingNotice(args.threadId) ?? sessionStatsOp(ctx, args.threadId),
    sessionActivity: (args) =>
      pollingNotice(args.threadId) ?? sessionActivityOp(ctx, args.threadId, args.limit),
    sessionRead: (args) => pollingNotice(args.threadId) ?? sessionReadOp(ctx, args),
    inspectReceipt: (args) =>
      inspectReceiptForActor(ctx, {
        actorRole: sessionKind,
        actorThreadId: turn.threadId,
        actorTopicId,
        input: args,
      }),
    replyWorkerAsk: (args) => handleReplyWorkerAskOp(ctx, { fence: turnFence, input: args }),
    manageSchedule: (args) => {
      if (args.action === "list") {
        return manageSchedule(ctx.store, {
          action: "list",
          ...(args.topicId ? { topicId: args.topicId } : {}),
        });
      }
      if (args.action === "create") {
        if (!args.topicId || !args.kind || (!args.taskPrompt && !args.workflowPresetId)) {
          return { ok: false, code: "invalid_request" };
        }
        const topicId = args.topicId;
        const kind = args.kind;
        const taskPrompt =
          args.taskPrompt ?? `定时触发工作流：${args.workflowPresetId ?? "workflow"}`;
        return fence(
          () =>
            manageSchedule(ctx.store, {
              action: "create",
              topicId,
              kind,
              taskPrompt,
              ...(args.cronExpr ? { cronExpr: args.cronExpr } : {}),
              ...(args.runAt ? { runAt: args.runAt } : {}),
              ...(args.workflowPresetId ? { workflowPresetId: args.workflowPresetId } : {}),
              ...(args.workflowArgs ? { workflowArgs: args.workflowArgs } : {}),
            }),
          { ok: false, code: "stale_epoch" },
        );
      }
      if (!args.scheduleId) return { ok: false, code: "invalid_request" };
      const action = args.action;
      const scheduleId = args.scheduleId;
      return fence(() => manageSchedule(ctx.store, { action, scheduleId }), {
        ok: false,
        code: "stale_epoch",
      });
    },
    listTopics: () => listTopicsSummary(ctx.store),
    memorySearch: (args) =>
      searchAgentMemoryOp(ctx, {
        ...args,
        actorRole: sessionKind,
        ...(actorTopicId ? { actorTopicId } : {}),
      }),
    dispatchWorkflow: (args) =>
      fence(
        () => {
          const workflowLevelSkills = SkillPolicy.mergeSkillNames(turnExplicitSkills, args.skills);
          const res = dispatchWorkflowOp(ctx, {
            ...args,
            ...(workflowLevelSkills.length > 0 ? { inheritedSkills: workflowLevelSkills } : {}),
            originSessionId: turn.threadId,
            originMessageId: turn.inputMessageId,
            triggerSource: "secretary",
          });
          if (res.status === 200) {
            return {
              ok: true,
              accepted: true,
              workflowRunId: res.data.workflowRun.id,
              workflowRun: res.data.workflowRun,
            };
          }
          return {
            ok: false,
            accepted: false,
            code: res.code,
            ...("errors" in res && res.errors ? { errors: res.errors } : {}),
          };
        },
        { ok: false, accepted: false, code: "stale_epoch" },
      ),
    cancelWorkflow: (args) =>
      fence(
        () => {
          const res = cancelWorkflowOp(ctx, {
            workflowRunId: args.workflowRunId,
          });
          if (res.status === 200) {
            return {
              ok: true,
              accepted: true,
              workflowRunId: res.data.workflowRun.id,
              workflowRun: res.data.workflowRun,
            };
          }
          return { ok: false, accepted: false, code: res.code };
        },
        { ok: false, accepted: false, code: "stale_epoch" },
      ),
    resumeWorkflow: (args) =>
      fence(
        () => {
          const res = resumeWorkflowOp(ctx, {
            workflowRunId: args.workflowRunId,
          });
          if (res.status === 200) {
            return {
              ok: true,
              accepted: true,
              workflowRunId: res.data.workflowRun.id,
              workflowRun: res.data.workflowRun,
            };
          }
          return { ok: false, accepted: false, code: res.code };
        },
        { ok: false, accepted: false, code: "stale_epoch" },
      ),
  };

  const toolHandlers: ToolHandlerMap = Object.freeze({
    create_topic: (raw) =>
      handlers.createTopic(raw as Parameters<ControlPlaneToolHandlers["createTopic"]>[0]),
    dispatch_worker: (raw) => {
      if (!allowDispatch) {
        return { accepted: false as const, code: "worker_running" as const };
      }
      const args = raw as Parameters<ControlPlaneToolHandlers["dispatchWorker"]>[0];
      return handlers.dispatchWorker(args);
    },
    steer_worker: (raw) =>
      handlers.steerWorker?.(
        raw as Parameters<NonNullable<ControlPlaneToolHandlers["steerWorker"]>>[0],
      ),
    stop_worker: (raw) =>
      handlers.stopWorker(raw as Parameters<ControlPlaneToolHandlers["stopWorker"]>[0]),
    dismiss_coworker: (raw) =>
      handlers.dismissCoworker?.(
        raw as Parameters<NonNullable<ControlPlaneToolHandlers["dismissCoworker"]>>[0],
      ),
    get_worker_receipt: (raw) =>
      handlers.getWorkerReceipt(raw as Parameters<ControlPlaneToolHandlers["getWorkerReceipt"]>[0]),
    session_stats: (raw) =>
      handlers.sessionStats?.(
        raw as Parameters<NonNullable<ControlPlaneToolHandlers["sessionStats"]>>[0],
      ),
    session_activity: (raw) =>
      handlers.sessionActivity?.(
        raw as Parameters<NonNullable<ControlPlaneToolHandlers["sessionActivity"]>>[0],
      ),
    session_read: (raw) =>
      handlers.sessionRead?.(
        raw as Parameters<NonNullable<ControlPlaneToolHandlers["sessionRead"]>>[0],
      ),
    inspect_receipt: (raw) => handlers.inspectReceipt?.(raw as InspectReceiptInput),
    reply_worker_ask: (raw) => handlers.replyWorkerAsk?.(raw as ReplyWorkerAskInput),
    manage_schedule: (raw) =>
      handlers.manageSchedule(raw as Parameters<ControlPlaneToolHandlers["manageSchedule"]>[0]),
    list_topics: () => handlers.listTopics(),
    memory_search: (raw) =>
      handlers.memorySearch?.(
        raw as Parameters<NonNullable<ControlPlaneToolHandlers["memorySearch"]>>[0],
      ),
    dispatch_workflow: (raw) => {
      if (!allowDispatch) {
        return {
          ok: false as const,
          accepted: false as const,
          code: "worker_running" as const,
        };
      }
      if (allowedCallbackWorkerIds !== null || allowedHandoffTopics !== null) {
        return {
          ok: false as const,
          accepted: false as const,
          code: "callback_target_locked" as const,
          reason:
            "回调轮次禁止启动额外工作流，仅允许向本次携带 retryBudget 的原 workerSessionId 追发收尾指令。",
        };
      }
      return handlers.dispatchWorkflow?.(
        raw as Parameters<NonNullable<ControlPlaneToolHandlers["dispatchWorkflow"]>>[0],
      );
    },
    cancel_workflow: (raw) =>
      handlers.cancelWorkflow?.(
        raw as Parameters<NonNullable<ControlPlaneToolHandlers["cancelWorkflow"]>>[0],
      ),
    resume_workflow: (raw) =>
      handlers.resumeWorkflow?.(
        raw as Parameters<NonNullable<ControlPlaneToolHandlers["resumeWorkflow"]>>[0],
      ),
  });

  return { handlers, toolHandlers };
}

export function buildDataPlaneToolBindings(
  ctx: DeskRuntimeContext,
  turn: Pick<TurnToolBindingTurnMeta, "runId" | "epoch" | "inputMessageId">,
  worker: WorkerSession,
  topic: Topic,
  parentThreadId: string | null,
  executionRootDir: string | null,
  onAskAccepted: (ask: NonNullable<EmpiricalTurnEvidence["askRequest"]>) => void,
  skillCatalog?: FrozenSkillCatalog,
  activatedGlobalSkillDirs?: Set<string>,
  sandboxMode?: SnapshotSandboxMode,
): { handlers: DataPlaneToolHandlers; toolHandlers: ToolHandlerMap } {
  const workerFence = mintEpochFenceToken(worker.id, turn.epoch);
  const effectiveRootDir = executionRootDir ?? topic.workspacePath;
  let activeFencedExecs = 0;

  const handlers: DataPlaneToolHandlers = {
    onExecStart: () => {
      const fenced = ctx.store.fencedTransaction(workerFence, () => {
        ctx.store.adjustRunActiveExecCount(worker.id, turn.runId, 1);
      });
      if (fenced.committed) activeFencedExecs += 1;
    },
    onExecEnd: () => {
      if (activeFencedExecs <= 0) return;
      activeFencedExecs -= 1;
      ctx.store.transaction(() => {
        ctx.store.adjustRunActiveExecCount(worker.id, turn.runId, -1);
      });
    },
    memorySearch: (args) =>
      searchAgentMemoryOp(ctx, {
        ...args,
        actorRole: worker.sessionKind,
        actorTopicId: worker.topicId,
        executionRootDir: effectiveRootDir,
      }),
    memoryRead: (args) =>
      readAgentMemoryOp(ctx, {
        id: args.id,
        actorTopicId: worker.topicId,
        executionRootDir: effectiveRootDir,
      }),
    memoryRuleWrite: (args) =>
      writeTopicRuleForWorkerOp(ctx, {
        fence: workerFence,
        topicId: topic.id,
        sandboxMode,
        originMessageId: turn.inputMessageId,
        summary: args.summary,
        ...(args.detail !== undefined ? { detail: args.detail } : {}),
      }),
    inspectReceipt: (args) =>
      inspectReceiptForActor(ctx, {
        actorRole: worker.sessionKind,
        actorThreadId: worker.id,
        actorTopicId: topic.id,
        input: args,
      }),
    activateSkill: (args) => {
      if (!ctx.skillRuntime) {
        return {
          ok: false,
          code: "skill_not_found",
          message: "Skill runtime unavailable.",
        };
      }
      return ctx.skillRuntime.activateSkill({
        catalog: skillCatalog ?? EMPTY_SKILL_CATALOG,
        name: args.name,
        ...(args.resourcePath !== undefined ? { resourcePath: args.resourcePath } : {}),
        activatedGlobalSkillDirs: activatedGlobalSkillDirs ?? new Set<string>(),
      });
    },
    ask: (args) => {
      const res = handleWorkerAskOp(ctx, {
        worker,
        topic,
        parentThreadId,
        fence: workerFence,
        input: args,
      });
      if (res.accepted) {
        onAskAccepted({
          question: args.question,
          options: [...(args.options ?? [])],
          receiptIds: [...(args.receiptIds ?? [])],
          mustAskHuman: Boolean(args.mustAskHuman),
          ...(args.recommendedIndex !== undefined
            ? { recommendedIndex: args.recommendedIndex }
            : {}),
          ...(res.askId ? { askId: res.askId } : {}),
          ...(res.route ? { route: res.route } : {}),
        });
      }
      return res;
    },
    spawnSubagent: (args) =>
      spawnSubagentOp(ctx, {
        parentThreadId: worker.id,
        input: args,
        fence: workerFence,
        onExecStart: handlers.onExecStart,
        onExecEnd: handlers.onExecEnd,
      }),
    listSnapshotFiles: (snapshotId) =>
      ctx.store.transaction(
        () =>
          ctx.store.snapshots.listFiles({
            topicId: topic.id,
            workspacePath: topic.workspacePath,
            snapshotId,
          }),
        "BEGIN",
      ),
    readSnapshotFile: (inp) =>
      ctx.store.transaction(
        () =>
          ctx.store.snapshots.readFileRange({
            topicId: topic.id,
            workspacePath: topic.workspacePath,
            snapshotId: inp.snapshotId,
            relPath: inp.path,
            ...(inp.offset !== undefined ? { offset: inp.offset } : {}),
            ...(inp.limit !== undefined ? { limit: inp.limit } : {}),
          }),
        "BEGIN",
      ),
    todoWrite: (args) => {
      const normalized = TodoPolicy.normalizeTodoWriteInput(args);
      const updated = ctx.store.fencedTransaction(workerFence, () => {
        ctx.store.tasks.ensure({
          taskId: worker.id,
          originSessionId: parentThreadId,
          originText: worker.name,
        });
        return ctx.store.tasks.update([], worker.id, { todos: normalized });
      });
      if (!updated.committed) {
        return {
          ok: false,
          todos: [],
          summary: "Skipped todo update due to stale epoch",
          code: "stale_epoch",
        };
      }
      ctx.emitUpdate("worker_updated", {
        topicId: topic.id,
        threadId: worker.id,
        workerSessionId: worker.id,
      });
      return {
        ok: true,
        todos: normalized,
        summary: TodoPolicy.formatTodoWriteSummary(normalized),
      };
    },
    resolveTargetTopicId: (toolName, args) => {
      if (!args || typeof args !== "object") return undefined;
      const record = args as Record<string, unknown>;
      if (
        toolName === TOOL_CATALOG.memory_read.id &&
        typeof record.id === "string" &&
        record.id.length > 0
      ) {
        return resolveMemoryTargetTopicId(ctx, record.id);
      }
      if (typeof record.topicId === "string" && record.topicId.length > 0) return record.topicId;
      if (typeof record.topic_id === "string" && record.topic_id.length > 0) {
        return record.topic_id;
      }
      return undefined;
    },
    checkFileWriteFreshness: (rawRelPath: string) => {
      const res = ctx.store.transaction(
        () =>
          ctx.store.receipts.checkFileWriteFreshness({
            threadId: worker.id,
            workspacePath: topic.workspacePath,
            executionRootDir: effectiveRootDir,
            rawRelPath,
          }),
        "BEGIN",
      );
      if (res.ok) return { ok: true as const };
      return {
        ok: false as const,
        code: res.code,
        path: res.path,
        reason: res.reason,
        receiptId: res.receiptId,
        message: `文件 ${res.path} 自上次读取或写入（#${res.receiptId}）后已在磁盘发生${res.reason === "deleted" ? "删除" : "变更或回滚"}。请先调用 read_project_file(path="${res.path}") 重新确认最新内容后再修改。`,
      };
    },
    capturePreScriptReadState: () =>
      ctx.store.transaction(
        () =>
          ctx.store.receipts.snapshotVerifiedReadBaselines({
            threadId: worker.id,
            workspacePath: topic.workspacePath,
            executionRootDir: effectiveRootDir,
          }),
        "BEGIN",
      ),
    reconcilePostScriptReadState: (preState) => {
      if (!preState || typeof preState !== "object") return [];
      const fenced = ctx.store.fencedTransaction(workerFence, () =>
        ctx.store.receipts.advanceScriptMutatedReadBaselines({
          threadId: worker.id,
          workspacePath: topic.workspacePath,
          executionRootDir: effectiveRootDir,
          preExecSnapshot: preState as Parameters<
            typeof ctx.store.receipts.advanceScriptMutatedReadBaselines
          >[0]["preExecSnapshot"],
        }),
      );
      return fenced.committed ? fenced.value : [];
    },
  };

  const toolHandlers: ToolHandlerMap = Object.freeze({
    memory_search: (raw) =>
      handlers.memorySearch(raw as Parameters<DataPlaneToolHandlers["memorySearch"]>[0]),
    memory_read: (raw) =>
      handlers.memoryRead(raw as Parameters<DataPlaneToolHandlers["memoryRead"]>[0]),
    memory_rule_write: (raw) =>
      handlers.memoryRuleWrite?.(raw as { summary: string; detail?: string | undefined }),
    inspect_receipt: (raw) => handlers.inspectReceipt?.(raw as InspectReceiptInput),
    activate_skill: (raw) => handlers.activateSkill?.(raw as ActivateSkillInput),
    ask: (raw) => handlers.ask?.(raw as WorkerAskInput),
    spawn_subagent: (raw) => handlers.spawnSubagent?.(raw as SpawnSubagentInput),
    todo_write: (raw) => handlers.todoWrite?.(raw as TodoWriteInput),
  });

  return { handlers, toolHandlers };
}
