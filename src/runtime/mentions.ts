import { type Bot, type BotOrder, botNameKey, mentionErrorSchema } from "../contracts.js";

// Adapted from Rakazo contributors, elie222/rakazo @ 903a9e3,
// packages/core/src/composer/group-mentions.ts (Apache-2.0).
// V1 keeps longest-name and CJK boundaries, not chips, broadcasts, or inferred handoffs.
const CJK_CHAR =
  "[\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\p{Script=Hangul}\\u30fc\\uff70]";
const WORD_CHAR = "[\\p{L}\\p{N}_-]";
const NAME_CHAR = `(?!${CJK_CHAR})${WORD_CHAR}`;
// Read the whole candidate, including combining marks in a decomposed spelling.
const candidates = `(?<!${NAME_CHAR}|@)@(${WORD_CHAR}[\\p{L}\\p{N}\\p{M}_-]*)`;
// CJK can precede a mention (请@统筹) or be part of a pasted mailbox (张三@example.com).
const emailDomain = /(?<=[\p{L}\p{N}])@[a-z\d]+(?:[.-][a-z\d]+)*\.[a-z]{2,}(?![a-z\d-])/iuy;

export function resolveBotOrder(
  text: string,
  members: readonly Pick<Bot, "id" | "name">[],
): BotOrder | keyof typeof mentionErrorSchema.enum {
  const mentionsByName = new Map(members.map(({ name, id }) => [botNameKey(name), id]));
  const mailbox = new RegExp(emailDomain);
  const botIds = new Set<BotOrder[number]>();
  for (const at of text.matchAll(new RegExp(candidates, "gu"))) {
    mailbox.lastIndex = at.index;
    if (mailbox.test(text)) continue;
    const name = at[1];
    const botId = name && mentionsByName.get(botNameKey(name));
    if (!botId) return mentionErrorSchema.enum.unknown_mention;
    botIds.add(botId);
  }
  if (botIds.size > 1) return "multiple_mentions";
  if (botIds.size) return [...botIds];
  return members[0] ? [members[0].id] : mentionErrorSchema.enum.missing_mention;
}
