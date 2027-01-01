const NON_TOKEN_RUN = /[^\p{L}\p{N}]+/gu;

export function normalizeForTokenMatch(value: string): string {
  return value.toLowerCase().replace(NON_TOKEN_RUN, ' ').trim();
}

export function normalizeKeywords(
  keywords: readonly string[] | undefined,
): readonly string[] {
  if (keywords === undefined || keywords.length === 0) {
    return [];
  }
  const normalized: string[] = [];
  for (const keyword of keywords) {
    const token = normalizeForTokenMatch(keyword);
    if (token.length > 0) {
      normalized.push(token);
    }
  }
  return normalized;
}

export function findTokenMatch(
  normalizedText: string,
  normalizedKeywords: readonly string[],
): string | null {
  if (normalizedText.length === 0) {
    return null;
  }
  const padded = ` ${normalizedText} `;
  for (const keyword of normalizedKeywords) {
    if (padded.includes(` ${keyword} `)) {
      return keyword;
    }
  }
  return null;
}

export function hasTokenMatch(
  normalizedText: string,
  normalizedKeywords: readonly string[],
): boolean {
  return findTokenMatch(normalizedText, normalizedKeywords) !== null;
}
