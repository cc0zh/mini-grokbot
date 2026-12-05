// Adapted from elie222/rakazo@903a9e3 (Apache-2.0): apps/web/src/pages/
// shell/sidebar/sidebar-roster.tsx, shell/bots/create-bot-dialog.tsx and space/GroupPanel.tsx.
// Keep avatar rows, a live Bot preview and the member picker. Use native dialogs and
// local contracts; omit drag/drop, sections, avatar studios and workspace permissions.
import { Plus, X } from "lucide-react";
import {
  type ReactNode,
  type RefObject,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import {
  type Bot,
  type BotMemoryResponse,
  type BotToolId,
  botColorSchema,
  botNameSchema,
  botToolIdSchema,
  type CreateBot,
  type CreateGroup,
  DEFAULT_BOT_TOOLS,
  type Group,
  httpEndpoints,
  MAX_BOT_INSTRUCTIONS,
  MAX_BOT_MEMORY_BYTES,
  MAX_BOT_ROLE_SUMMARY,
  MAX_BOTS,
  utf8ByteLength,
} from "../contracts/index.js";
import { BotAvatar, botColor, GroupAvatar } from "./bot-avatar.js";
import "./groups-ui.css";

interface SidebarProps {
  groups: readonly Group[];
  bots: readonly Bot[];
  activeId: string | undefined;
  drawerRef: RefObject<HTMLDialogElement | null>;
  onSelect: (id: string) => void;
  onCreateGroup: () => void;
  onCreateBot: () => void;
  onEditBot: (bot: Bot) => void;
}

export function GroupsSidebar({
  groups,
  bots,
  activeId,
  drawerRef,
  onSelect,
  onCreateGroup,
  onCreateBot,
  onEditBot,
}: SidebarProps) {
  const botMap = new Map(bots.map((bot) => [bot.id, bot]));
  function closeDrawer() {
    drawerRef.current?.close();
  }
  useEffect(() => {
    const desktop = window.matchMedia("(min-width: 48rem)");
    const resize = () => {
      if (desktop.matches) drawerRef.current?.close();
    };
    desktop.addEventListener("change", resize);
    return () => desktop.removeEventListener("change", resize);
  }, [drawerRef]);

  const roster = (
    <>
      <div className="groups-section-title">
        <h2>群组</h2>
        <button
          type="button"
          onClick={() => {
            closeDrawer();
            onCreateGroup();
          }}
        >
          <Plus size={15} />
          新建群组
        </button>
      </div>
      <nav aria-label="群组列表">
        {groups.map((group) => (
          <button
            type="button"
            key={group.id}
            className="groups-row"
            aria-current={activeId === group.id ? "page" : undefined}
            title={group.name}
            onClick={() => {
              closeDrawer();
              onSelect(group.id);
            }}
          >
            <GroupAvatar members={group.botIds.flatMap((id) => botMap.get(id) ?? [])} size={34} />
            <span className="truncate" dir="auto">
              {group.name}
            </span>
          </button>
        ))}
      </nav>
      <div className="groups-section-title mt-6">
        <h2>Bot</h2>
        <button
          type="button"
          onClick={() => {
            closeDrawer();
            onCreateBot();
          }}
        >
          <Plus size={15} />
          新建 Bot
        </button>
      </div>
      {bots.length === 0 && (
        <p className="px-2.5 text-body-sm text-muted-foreground">
          还没有 Bot。新建一个，再加入群组。
        </p>
      )}
      {bots.map((bot) => (
        <button
          type="button"
          key={bot.id}
          className="groups-row"
          aria-label={`编辑 Bot：${bot.name}`}
          onClick={() => {
            closeDrawer();
            onEditBot(bot);
          }}
        >
          <BotAvatar bot={bot} size={28} />
          <span className="truncate" dir="auto">
            {bot.name}
          </span>
        </button>
      ))}
    </>
  );
  return (
    <>
      <aside className="groups-sidebar rk-scroll" aria-label="工作区侧栏">
        {roster}
      </aside>
      <dialog ref={drawerRef} aria-label="工作区侧栏" className="groups-drawer rk-scroll">
        <div className="mb-3 flex items-center justify-between px-2">
          <span className="text-heading3 font-semibold">工作区</span>
          <button
            type="button"
            className="grid size-11 place-items-center rounded-full hover:bg-accent"
            aria-label="关闭侧栏"
            onClick={closeDrawer}
          >
            <X size={18} />
          </button>
        </div>
        {roster}
      </dialog>
    </>
  );
}

function FormDialog<T>({
  title,
  children,
  valid,
  submitLabel,
  onSubmit,
  onClose,
  onSuccess = onClose,
  extra,
  destructive = false,
}: {
  title: string;
  children: ReactNode;
  valid: boolean;
  submitLabel: string;
  onSubmit: () => Promise<T>;
  onClose: () => void;
  onSuccess?: (result: T) => void;
  extra?: ReactNode;
  destructive?: boolean;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  useLayoutEffect(() => {
    const node = dialog.current;
    node?.showModal();
    return () => node?.close();
  }, []);
  return (
    <dialog
      ref={dialog}
      aria-labelledby={titleId}
      className="groups-modal rk-scroll"
      onCancel={(event) => {
        event.preventDefault();
        if (!busy) onClose();
      }}
    >
      <form
        onSubmit={async (event) => {
          event.preventDefault();
          if (!valid || busy) return;
          setBusy(true);
          setError("");
          try {
            onSuccess(await onSubmit());
          } catch (cause) {
            setError(cause instanceof Error ? cause.message : "操作未完成，请重试。");
            setBusy(false);
          }
        }}
      >
        <h2 id={titleId} className="mb-5 text-center text-heading2 font-semibold">
          {title}
        </h2>
        <fieldset disabled={busy} className="grid min-w-0 gap-4">
          {children}
          {error && (
            <p role="alert" className="text-body-sm text-destructive">
              {error}
            </p>
          )}
          <div className="groups-actions">
            {extra}
            <button type="button" onClick={onClose}>
              取消
            </button>
            <button type="submit" data-danger={destructive} disabled={!valid || busy}>
              {busy ? "处理中…" : submitLabel}
            </button>
          </div>
        </fieldset>
      </form>
    </dialog>
  );
}

export function GroupDialog({
  group,
  bots,
  initialBotId,
  onSave,
  onClose,
}: {
  group?: Group;
  bots: readonly Bot[];
  initialBotId?: string;
  onClose: () => void;
  onSave: (value: CreateGroup) => Promise<void>;
}) {
  const [name, setName] = useState(group?.name ?? "");
  const [selected, setSelected] = useState<string[]>(() =>
    group ? group.botIds : bots.filter((bot) => bot.id === initialBotId).map((bot) => bot.id),
  );
  const value = { name: name.trim(), botIds: selected };
  return (
    <FormDialog
      title={group ? "群组设置" : "新建群组"}
      valid={httpEndpoints.createGroup.request.body.safeParse(value).success}
      submitLabel={group ? "保存更改" : "创建群组"}
      onSubmit={() => onSave(value)}
      onClose={onClose}
    >
      <label className="groups-field">
        群组名称
        <input
          value={name}
          onChange={(event) => setName(event.target.value)}
          placeholder="输入群名"
        />
      </label>
      <fieldset className="min-w-0">
        <legend className="mb-2 text-body font-medium">
          成员{" "}
          <span className="text-label text-muted-foreground">
            （已选 {selected.length}，可选 1–{MAX_BOTS} 个）
          </span>
        </legend>
        {bots.length === 0 && (
          <p className="text-body-sm text-muted-foreground">还没有可选成员，请先新建 Bot。</p>
        )}
        <div className="groups-members rk-scroll">
          {bots.map((bot) => {
            const checked = selected.includes(bot.id);
            return (
              <label key={bot.id} className="groups-row" data-checked={checked}>
                <BotAvatar bot={bot} size={28} />
                <span className="flex-1 truncate" dir="auto">
                  {bot.name}
                </span>
                <input
                  type="checkbox"
                  checked={checked}
                  disabled={!checked && selected.length >= MAX_BOTS}
                  onChange={() =>
                    setSelected(
                      checked ? selected.filter((id) => id !== bot.id) : [...selected, bot.id],
                    )
                  }
                />
              </label>
            );
          })}
        </div>
      </fieldset>
    </FormDialog>
  );
}

const colorNames = {
  blue: "蓝色",
  teal: "青色",
  green: "绿色",
  orange: "橙色",
  pink: "粉色",
  purple: "紫色",
} satisfies Record<Bot["color"], string>;

// Adapted from elie222/rakazo@903a9e3 packages/core/src/bots/bot-look.ts (Apache-2.0).
// Prefer the first unused contract color before a random pick. Unlike Rakazo, the
// server assigns the identity, so show only the chosen color until the Bot exists.
function newBotColor(bots: readonly Bot[]) {
  const palette = botColorSchema.options;
  const used = new Set(bots.map((bot) => bot.color));
  return (
    palette.find((color) => !used.has(color)) ??
    palette[Math.floor(Math.random() * palette.length)] ??
    botColorSchema.enum.blue
  );
}

function ColorSample({ color, size }: { color: Bot["color"]; size: number }) {
  return (
    <span
      aria-hidden="true"
      className="block rounded-full"
      style={{ backgroundColor: botColor[color], width: size, height: size }}
    />
  );
}

const toolLabels: Record<BotToolId, { name: string; hint: string }> = {
  write_page: { name: "写入文档", hint: "允许创建、局部修订和增删右侧共享文档区块" },
  write_memory: { name: "私有记忆", hint: "允许跨线程保存上限 4KB 的个人偏好与背景" },
  handoff_to_bot: { name: "交棒接力", hint: "允许把任务转交给同群其他成员继续处理" },
};

export function BotDialog({
  bot,
  bots,
  onClose,
  onSave,
  onCreated,
  onDelete,
  loadMemory,
  saveMemory,
}: {
  bot?: Bot;
  bots: readonly Bot[];
  onClose: () => void;
  onSave: (value: CreateBot) => Promise<Bot>;
  onCreated?: (bot: Bot) => void;
  onDelete?: () => Promise<void>;
  loadMemory?: () => Promise<BotMemoryResponse>;
  saveMemory?: (content: string) => Promise<BotMemoryResponse>;
}) {
  const [name, setName] = useState(bot?.name ?? "");
  const [color, setColor] = useState(() => bot?.color ?? newBotColor(bots));
  const [roleSummary, setRoleSummary] = useState(bot?.roleSummary ?? "");
  const [instructions, setInstructions] = useState(bot?.instructions ?? "");
  const [allowedTools, setAllowedTools] = useState<BotToolId[]>(() => [
    ...(bot?.allowedTools ?? DEFAULT_BOT_TOOLS),
  ]);
  const [memoryLoaded, setMemoryLoaded] = useState(!bot || !loadMemory);
  const [initialMemory, setInitialMemory] = useState("");
  const [memoryContent, setMemoryContent] = useState("");
  const [memoryError, setMemoryError] = useState("");
  const [confirmDelete, setConfirmDelete] = useState(false);
  const hint = useId();
  const radioName = useId();
  const botId = bot?.id;
  const loadMemoryRef = useRef(loadMemory);
  loadMemoryRef.current = loadMemory;

  useEffect(() => {
    const loader = loadMemoryRef.current;
    if (!botId || !loader) return;
    let active = true;
    setMemoryLoaded(false);
    setMemoryError("");
    void loader()
      .then((res) => {
        if (!active) return;
        setInitialMemory(res.content);
        setMemoryContent(res.content);
        setMemoryLoaded(true);
      })
      .catch(() => {
        if (!active) return;
        setMemoryError("私有记忆加载失败，保存时不会覆盖原有记忆。");
      });
    return () => {
      active = false;
    };
  }, [botId]);

  const validName = botNameSchema.safeParse(name).success;
  const memoryBytes = utf8ByteLength(memoryContent);
  const validMemory = !memoryContent.includes("\0") && memoryBytes <= MAX_BOT_MEMORY_BYTES;
  const value = { name, color, roleSummary, instructions, allowedTools };
  if (confirmDelete && bot && onDelete)
    return (
      <FormDialog
        key="delete"
        title="删除 Bot？"
        valid
        submitLabel="确认删除"
        destructive
        onSubmit={onDelete}
        onClose={() => setConfirmDelete(false)}
        onSuccess={onClose}
      >
        <p className="text-body">
          「{bot.name}」将从所有群组移除，私有记忆一并清空，历史消息保留。
        </p>
      </FormDialog>
    );
  return (
    <FormDialog
      key="edit"
      title={bot ? "编辑 Bot" : "新建 Bot"}
      valid={httpEndpoints.createBot.request.body.safeParse(value).success && validMemory}
      submitLabel={bot ? "保存更改" : "创建 Bot"}
      onSubmit={async () => {
        if (bot && saveMemory && memoryLoaded && memoryContent !== initialMemory) {
          await saveMemory(memoryContent);
        }
        return onSave(value);
      }}
      onClose={onClose}
      onSuccess={bot ? onClose : (onCreated ?? onClose)}
      extra={
        bot &&
        onDelete && (
          <button
            type="button"
            className="me-auto text-destructive"
            onClick={() => setConfirmDelete(true)}
          >
            删除 Bot
          </button>
        )
      }
    >
      <div className="flex justify-center">
        {bot ? (
          <BotAvatar bot={{ id: bot.id, color }} size={64} />
        ) : (
          <ColorSample color={color} size={64} />
        )}
      </div>
      <label className="groups-field">
        Bot 名称
        <input
          value={name}
          onChange={(event) => setName(event.target.value)}
          aria-invalid={name.length > 0 && !validName}
          aria-describedby={hint}
          placeholder="输入 Bot 名称"
        />
      </label>
      <p
        id={hint}
        className={`-mt-2 text-label ${name && !validName ? "text-destructive" : "text-muted-foreground"}`}
      >
        名称须为 1–20 个字符，仅限字母、数字、下划线{" "}
        <code className="rounded bg-muted px-1 font-mono text-body-sm text-foreground">_</code>
        、连字符{" "}
        <code className="rounded bg-muted px-1 font-mono text-body-sm text-foreground">-</code>。
      </p>
      <fieldset>
        <legend className="mb-2 text-body font-medium">颜色</legend>
        <div className="flex flex-wrap gap-2">
          {botColorSchema.options.map((option) => (
            <label key={option} className="groups-color" title={colorNames[option]}>
              <input
                type="radio"
                name={radioName}
                aria-label={colorNames[option]}
                value={option}
                checked={color === option}
                onChange={() => setColor(option)}
              />
              <ColorSample color={option} size={22} />
            </label>
          ))}
        </div>
      </fieldset>
      <label className="groups-field">
        职责摘要（给同群 Bot 看）
        <input
          value={roleSummary}
          onChange={(event) => setRoleSummary(event.target.value)}
          placeholder="一句话说明擅长什么、什么活该交给它"
        />
      </label>
      {([...roleSummary].length > MAX_BOT_ROLE_SUMMARY || roleSummary.includes("\0")) && (
        <p role="alert" className="text-label text-destructive">
          职责摘要最多 {MAX_BOT_ROLE_SUMMARY} 个字符，且不能包含空字符。
        </p>
      )}
      <label className="groups-field">
        指令
        <textarea
          rows={3}
          value={instructions}
          onChange={(event) => setInstructions(event.target.value)}
          placeholder="描述这个 Bot 应该怎么工作"
        />
      </label>
      {([...instructions].length > MAX_BOT_INSTRUCTIONS || instructions.includes("\0")) && (
        <p role="alert" className="text-label text-destructive">
          指令最多 {MAX_BOT_INSTRUCTIONS} 个字符，且不能包含空字符。
        </p>
      )}
      <fieldset className="min-w-0">
        <legend className="mb-2 text-body font-medium">工具权限</legend>
        <div className="grid gap-1.5">
          {botToolIdSchema.options.map((toolId) => {
            const checked = allowedTools.includes(toolId);
            return (
              <label key={toolId} className="groups-row" data-checked={checked}>
                <input
                  type="checkbox"
                  checked={checked}
                  onChange={() =>
                    setAllowedTools(
                      checked
                        ? allowedTools.filter((id) => id !== toolId)
                        : [...allowedTools, toolId],
                    )
                  }
                />
                <span className="flex min-w-0 flex-1 flex-col">
                  <span className="text-body-sm font-medium">{toolLabels[toolId].name}</span>
                  <span className="text-label text-muted-foreground">
                    {toolLabels[toolId].hint}
                  </span>
                </span>
              </label>
            );
          })}
        </div>
      </fieldset>
      {bot && loadMemory ? (
        <div className="grid gap-1.5">
          <div className="flex items-center justify-between gap-2">
            <label htmlFor={`${hint}-memory`} className="text-body font-medium">
              私有记忆（{memoryBytes} / {MAX_BOT_MEMORY_BYTES} 字节）
            </label>
            {memoryLoaded && memoryContent ? (
              <button
                type="button"
                className="text-label text-destructive underline underline-offset-4"
                onClick={() => setMemoryContent("")}
              >
                清空记忆
              </button>
            ) : null}
          </div>
          <textarea
            id={`${hint}-memory`}
            rows={3}
            disabled={!memoryLoaded}
            value={memoryContent}
            onChange={(event) => setMemoryContent(event.target.value)}
            placeholder={memoryLoaded ? "跨线程保留的长期偏好与背景（留空则清除）" : "加载中…"}
          />
          {memoryError ? (
            <p className="text-label text-warning">{memoryError}</p>
          ) : !validMemory ? (
            <p role="alert" className="text-label text-destructive">
              私有记忆不能超过 {MAX_BOT_MEMORY_BYTES} 字节（UTF-8），且不能包含空字符。
            </p>
          ) : null}
        </div>
      ) : null}
    </FormDialog>
  );
}
