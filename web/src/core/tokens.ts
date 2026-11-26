const HANGUL_RE = /[\uAC00-\uD7AF\u1100-\u11FF\u3130-\u318F\uA960-\uA97F\uD7B0-\uD7FF]/g;
const NON_HANGUL_TOKEN_RE = /[A-Za-z_]+|[0-9]+|\n|[^\sA-Za-z0-9_]+/g;
const ASCII_WORD_RE = /^[A-Za-z_]+$/;
const DIGITS_RE = /^[0-9]+$/;
const NON_ASCII_CHAR_RE = /[^\x00-\x7F]/g;

/**
 * Deterministic lightweight token estimator calibrated for mixed Korean/English/tabular text.
 * Formula: Math.ceil(hangulCount * 1.1 + otherWordAndSymbolTokens)
 */
export function estimateTokens(text: string): number {
  if (!text) return 0;

  const normalized = text.replace(/\r\n/g, '\n');
  const hangulMatches = normalized.match(HANGUL_RE);
  const hangulCount = hangulMatches ? hangulMatches.length : 0;

  // Replace Hangul characters with spaces so adjacent ASCII words do not merge.
  const withoutHangul = normalized.replace(HANGUL_RE, ' ');
  const tokens = withoutHangul.match(NON_HANGUL_TOKEN_RE) ?? [];

  let otherWordAndSymbolTokens = 0;
  for (const token of tokens) {
    if (token === '\n') {
      otherWordAndSymbolTokens += 0.5;
    } else if (ASCII_WORD_RE.test(token)) {
      otherWordAndSymbolTokens += Math.ceil(token.length / 4);
    } else if (DIGITS_RE.test(token)) {
      otherWordAndSymbolTokens += Math.ceil(token.length / 3);
    } else {
      const nonAscii = token.match(NON_ASCII_CHAR_RE);
      const nonAsciiCount = nonAscii ? nonAscii.length : 0;
      const asciiPunctCount = token.length - nonAsciiCount;
      otherWordAndSymbolTokens += nonAsciiCount;
      if (asciiPunctCount > 0) {
        otherWordAndSymbolTokens += Math.ceil(asciiPunctCount / 3);
      }
    }
  }

  return Math.ceil(hangulCount * 1.1 + otherWordAndSymbolTokens);
}
