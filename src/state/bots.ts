import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  type BotId,
  botMemoryResponseSchema,
  botNameKey,
  botSchema,
  type CreateBot,
  type CreateGroup,
  DEFAULT_BOT_TOOLS,
  type UpdateBot,
  type UpdateGroup,
  V1_CAPABILITY_PACK_IDS,
} from "../contracts/index.js";
import { encodeText } from "./storage-text.js";

const now = () => new Date().toISOString();

function parseAllowedTools(raw: unknown) {
  return JSON.parse(String(raw ?? JSON.stringify(DEFAULT_BOT_TOOLS)));
}

export class BotGroups {
  constructor(private readonly db: DatabaseSync) {}

  createBot(input: CreateBot) {
    return this.transaction(() => {
      const key = botNameKey(input.name);
      if (this.nameTaken(key)) return { status: 409, code: "bot_name_taken" } as const;
      const bot = {
        id: randomUUID(),
        ...input,
        roleSummary: input.roleSummary ?? "",
        allowedTools: input.allowedTools ?? [...DEFAULT_BOT_TOOLS],
      };
      this.db
        .prepare(`
          INSERT INTO bots (id, name, name_key, color, role_summary, instructions, allowed_tools, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `)
        .run(
          bot.id,
          bot.name,
          key,
          bot.color,
          bot.roleSummary,
          bot.instructions,
          JSON.stringify(bot.allowedTools),
          now(),
        );
      return { bot };
    });
  }

  updateBot(id: BotId, input: UpdateBot) {
    return this.transaction(() => {
      const row = this.db
        .prepare(
          "SELECT id, name, color, role_summary AS roleSummary, instructions, allowed_tools AS allowedTools FROM bots WHERE id = ? AND deleted_at IS NULL",
        )
        .get(id);
      if (!row) return { status: 404, code: "bot_not_found" } as const;
      const previous = botSchema.parse({
        ...row,
        allowedTools: parseAllowedTools(row.allowedTools),
      });
      const bot = {
        id,
        name: input.name ?? previous.name,
        color: input.color ?? previous.color,
        roleSummary: input.roleSummary ?? previous.roleSummary,
        instructions: input.instructions ?? previous.instructions,
        allowedTools: input.allowedTools ?? previous.allowedTools,
      };
      const key = botNameKey(bot.name);
      if (this.nameTaken(key, id)) return { status: 409, code: "bot_name_taken" } as const;
      this.db
        .prepare(
          "UPDATE bots SET name = ?, name_key = ?, color = ?, role_summary = ?, instructions = ?, allowed_tools = ? WHERE id = ?",
        )
        .run(
          bot.name,
          key,
          bot.color,
          bot.roleSummary,
          bot.instructions,
          JSON.stringify(bot.allowedTools),
          id,
        );
      return { bot };
    });
  }

  getBotMemory(id: BotId) {
    return this.transaction(() => {
      if (!this.db.prepare("SELECT 1 FROM bots WHERE id = ? AND deleted_at IS NULL").get(id)) {
        return { status: 404, code: "bot_not_found" } as const;
      }
      const row = this.db
        .prepare("SELECT content, updated_at AS updatedAt FROM bot_memories WHERE bot_id = ?")
        .get(id);
      return {
        memory: botMemoryResponseSchema.parse({
          botId: id,
          content: row ? String(row.content) : "",
          updatedAt: row ? String(row.updatedAt) : null,
        }),
      };
    });
  }

  updateBotMemory(id: BotId, content: string) {
    return this.transaction(() => {
      if (!this.db.prepare("SELECT 1 FROM bots WHERE id = ? AND deleted_at IS NULL").get(id)) {
        return { status: 404, code: "bot_not_found" } as const;
      }
      if (this.candidateIsRunning(id)) {
        return { status: 409, code: "bot_busy" } as const;
      }
      if (!content) {
        this.db.prepare("DELETE FROM bot_memories WHERE bot_id = ?").run(id);
        return {
          memory: botMemoryResponseSchema.parse({ botId: id, content: "", updatedAt: null }),
        };
      }
      const updatedAt = now();
      this.db
        .prepare(`
          INSERT INTO bot_memories (bot_id, content, updated_at, updated_by_run_id)
          VALUES (?, ?, ?, NULL)
          ON CONFLICT(bot_id) DO UPDATE SET
            content = excluded.content,
            updated_at = excluded.updated_at,
            updated_by_run_id = NULL
        `)
        .run(id, content, updatedAt);
      return {
        memory: botMemoryResponseSchema.parse({ botId: id, content, updatedAt }),
      };
    });
  }

  deleteBot(id: BotId) {
    return this.transaction(() => {
      if (!this.db.prepare("SELECT 1 FROM bots WHERE id = ? AND deleted_at IS NULL").get(id)) {
        return { status: 404, code: "bot_not_found" } as const;
      }
      // The full Run roster matters, including turns that have not started yet.
      if (this.candidateIsRunning(id)) {
        return { status: 409, code: "bot_busy" } as const;
      }
      this.db.prepare("UPDATE bots SET deleted_at = ? WHERE id = ?").run(now(), id);
      this.db.prepare("DELETE FROM thread_bots WHERE bot_id = ?").run(id);
      this.db.prepare("DELETE FROM bot_memories WHERE bot_id = ?").run(id);
      return { deleted: { id } };
    });
  }

  createGroup(input: CreateGroup) {
    return this.transaction(() => {
      if (!this.membersAvailable(input.botIds)) {
        return { status: 409, code: "bot_unavailable" } as const;
      }
      const group = { id: randomUUID(), ...input };
      const ts = now();
      this.db
        .prepare(
          `INSERT OR IGNORE INTO topics (id, title, capability_pack_ids, auto_dispatch, memory_doc, created_at, updated_at)
           VALUES (?, ?, ?, 0, ?, ?, ?)`,
        )
        .run(
          group.id,
          encodeText(group.name),
          JSON.stringify(V1_CAPABILITY_PACK_IDS),
          encodeText(""),
          ts,
          ts,
        );
      this.db
        .prepare(
          `INSERT INTO threads (id, name, session_kind, topic_id, parent_thread_id, worker_state, last_receipt_json, created_at, updated_at)
           VALUES (?, ?, 'worker', ?, NULL, 'idle', NULL, ?, ?)`,
        )
        .run(group.id, group.name, group.id, ts, ts);
      this.insertMembers(group.id, group.botIds);
      return { group };
    });
  }

  updateGroup(id: string, input: UpdateGroup) {
    return this.transaction(() => {
      const row = this.db.prepare("SELECT name FROM threads WHERE id = ?").get(id);
      if (!row) return { status: 404, code: "group_not_found" } as const;
      if (
        this.db.prepare("SELECT 1 FROM runs WHERE thread_id = ? AND status = 'running'").get(id)
      ) {
        return { status: 409, code: "thread_busy" } as const;
      }
      if (input.botIds && !this.membersAvailable(input.botIds)) {
        return { status: 409, code: "bot_unavailable" } as const;
      }
      if (input.name !== undefined) {
        this.db.prepare("UPDATE threads SET name = ? WHERE id = ?").run(input.name, id);
      }
      if (input.botIds) {
        this.db.prepare("DELETE FROM thread_bots WHERE thread_id = ?").run(id);
        this.insertMembers(id, input.botIds);
      }
      const botIds =
        input.botIds ??
        this.db
          .prepare("SELECT bot_id FROM thread_bots WHERE thread_id = ? ORDER BY position")
          .all(id)
          .map(({ bot_id }) => String(bot_id));
      return { group: { id, name: input.name ?? String(row.name), botIds } };
    });
  }

  private nameTaken(key: string, exceptId: BotId | null = null): boolean {
    return Boolean(
      this.db
        .prepare("SELECT 1 FROM bots WHERE name_key = ? AND deleted_at IS NULL AND id IS NOT ?")
        .get(key, exceptId),
    );
  }

  private candidateIsRunning(id: BotId): boolean {
    return Boolean(
      this.db
        .prepare(`
      SELECT 1 FROM runs r JOIN thread_bots m ON m.thread_id = r.thread_id
      WHERE r.status = 'running' AND m.bot_id = ? LIMIT 1
    `)
        .get(id),
    );
  }

  private membersAvailable(botIds: BotId[]): boolean {
    const liveBot = this.db.prepare("SELECT 1 FROM bots WHERE id = ? AND deleted_at IS NULL");
    return botIds.every((id) => liveBot.get(id) !== undefined);
  }

  private insertMembers(threadId: string, botIds: BotId[]): void {
    const insert = this.db.prepare(
      "INSERT INTO thread_bots (thread_id, bot_id, position) VALUES (?, ?, ?)",
    );
    for (const [position, id] of botIds.entries()) insert.run(threadId, id, position);
  }

  private transaction<T>(operation: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = operation();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
}
