import { z } from "zod";

const time = z.union([z.iso.date(), z.iso.datetime({ offset: true })]);

export const conversationSearchSchema = z.strictObject({
  query: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .refine((text) => !text.includes("\0")),
  role: z.enum(["user", "assistant"]).optional(),
  since: time.optional(),
  until: time.optional(),
  limit: z.int().min(1).max(20).optional(),
  cursor: z.string().min(1).max(160).optional(),
});

export const conversationReadSchema = z.strictObject({
  message_id: z.string().trim().min(1).max(256),
  around: z.int().optional(),
  offset: z.int().nonnegative().optional(),
});

export type ConversationSearch = z.infer<typeof conversationSearchSchema>;
export type ConversationRead = z.infer<typeof conversationReadSchema>;

interface MessageLocation {
  readonly messageId: string;
  readonly position: number;
  readonly role: "user" | "assistant";
  readonly createdAt: string;
}

export type SearchPage = {
  readonly ok: true;
  readonly total: number;
  readonly by_month: Readonly<Record<string, number>>;
  readonly relaxed: boolean;
  readonly items: readonly (MessageLocation & { readonly snippet: string })[];
  readonly nextCursor: string | null;
};

export type MessagePage = MessageLocation & {
  readonly media?: readonly { asset: string; description: string; seen: boolean }[];
  readonly text: string;
  readonly offset: number;
  readonly nextOffset: number | null;
};

/** The binding owns thread identity. Neither tool accepts a target thread or a database. */
export interface TranscriptPagingPort {
  search(
    input: ConversationSearch,
  ): SearchPage | { ok: false; code: "invalid_cursor" | "invalid_query" };
  read(input: ConversationRead):
    | (MessagePage & {
        readonly ok: true;
        readonly omitted: number;
        readonly before: readonly MessagePage[];
        readonly after: readonly MessagePage[];
      })
    | { ok: false; code: "message_not_found" };
}
