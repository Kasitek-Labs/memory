export function normalizeText(text: string): string {
  return text.normalize("NFKC").toLowerCase();
}

export function tokenizeText(text: string): string[] {
  return normalizeText(text)
    .split(/[^\p{L}\p{N}]+/u)
    .filter((token) => token.length > 0);
}

export function extractDistinctTerms(text: string): readonly string[] {
  return [...new Set(tokenizeText(text))].sort();
}

function fieldValue(value: unknown, fieldPath: string): unknown {
  let current: unknown = value;
  for (const part of fieldPath.split(".")) {
    if (typeof current !== "object" || current === null || Array.isArray(current)) {
      return undefined;
    }
    current = (current as Record<string, unknown>)[part];
  }
  return current;
}

export function searchableStrings(
  value: unknown,
  fields: readonly string[],
): readonly string[] {
  const out: string[] = [];
  for (const field of fields) {
    const candidate = fieldValue(value, field);
    if (typeof candidate === "string") out.push(candidate);
  }
  return out;
}

export function matchedTermCount(
  value: unknown,
  fields: readonly string[],
  terms: readonly string[],
): number {
  if (terms.length === 0 || fields.length === 0) return 0;
  const haystack = new Set<string>();
  for (const text of searchableStrings(value, fields)) {
    for (const token of tokenizeText(text)) haystack.add(token);
  }
  let matches = 0;
  for (const term of new Set(terms)) {
    if (haystack.has(term)) matches += 1;
  }
  return matches;
}
