import { Buffer } from "node:buffer";

/** Heuristic inspired by rakazo's weighted text estimate; not a provider tokenizer. */
export function estimateTextTokens(text: string): number {
  let latin = 0;
  let other = 0;
  for (const character of text) {
    if (character <= "\x7f" || /\p{Script=Latin}/u.test(character)) latin++;
    else other++;
  }
  return Math.min(Math.ceil(latin / 3.3 + other * 1.25), Buffer.byteLength(text, "utf8"));
}
