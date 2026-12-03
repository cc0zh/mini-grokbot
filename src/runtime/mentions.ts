import { type BotOrder, mentionErrorSchema } from "../contracts.js";
import { BOT_TEMPLATES, type BotTemplate } from "../roles.js";

// Adapted from Rakazo contributors, elie222/rakazo @ 903a9e3,
// packages/core/src/composer/group-mentions.ts (Apache-2.0).
// V1 keeps longest-name and CJK boundaries, not chips, broadcasts, or inferred handoffs.
const CJK_CHAR =
  "[\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\p{Script=Hangul}\\u30fc\\uff70]";
const WORD_CHAR = "[\\p{L}\\p{N}_-]";
const NAME_CHAR = `(?!${CJK_CHAR})${WORD_CHAR}`;
const endsInCjk = new RegExp(`${CJK_CHAR}$`, "u");
const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const candidates = `(?<!${NAME_CHAR}|@)@(?=${WORD_CHAR})`;
// CJK can precede a mention (请@统筹) or be part of a pasted mailbox (张三@example.com).
const emailDomain = /(?<=[\p{L}\p{N}])@[a-z\d]+(?:[.-][a-z\d]+)*\.[a-z]{2,}(?![a-z\d-])/iuy;
const roles: readonly BotTemplate[] = BOT_TEMPLATES;
const alternatives = [...roles]
  .sort((a, b) => b.mention.length - a.mention.length)
  .map(
    (bot) =>
      `${escapeRegExp(bot.mention)}(?!${endsInCjk.test(bot.mention) ? WORD_CHAR : NAME_CHAR})`,
  )
  .join("|");
const mentionsByText = new Map(roles.map((bot) => [bot.mention.toLowerCase(), bot.id]));

export function resolveBotOrder(text: string): BotOrder | keyof typeof mentionErrorSchema.enum {
  const known = new RegExp(alternatives, "iuy");
  const mailbox = new RegExp(emailDomain);
  const botIds = new Set<BotOrder[number]>();
  for (const at of text.matchAll(new RegExp(candidates, "gu"))) {
    known.lastIndex = at.index;
    const match = known.exec(text);
    const botId = match && mentionsByText.get(match[0].toLowerCase());
    if (!botId) {
      mailbox.lastIndex = at.index;
      if (mailbox.test(text)) continue;
      return mentionErrorSchema.enum.unknown_mention;
    }
    botIds.add(botId);
  }
  const [first, second] = botIds;
  if (!first) return mentionErrorSchema.enum.missing_mention;
  return second ? [first, second] : [first];
}
