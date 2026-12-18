/** Heuristic weighted text token estimate shared across UI composer and server telemetry. */
export function estimateTextTokens(text: string): number {
  let latin = 0;
  let other = 0;
  for (const character of text) {
    if (character <= "\x7f" || /\p{Script=Latin}/u.test(character)) latin++;
    else other++;
  }
  // Latin/ASCII code points need at least one UTF-8 byte, all others at least two.
  // Both weights fit those bounds even after rounding up the total.
  return Math.ceil(latin / 3.3 + other * 1.25);
}
