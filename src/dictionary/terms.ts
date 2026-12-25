/** The personal dictionary's rules. Pure: no storage, no DOM. */

// Shared with the `vocabulary` field of POST /transcribe.
export const MAX_TERMS = 50;
export const MAX_TERM_LENGTH = 64;

export interface AddResult {
  terms: string[];
  added: string[];
  duplicates: string[];
  tooLong: string[];
  /** Valid new words that did not fit under the cap. */
  overflow: string[];
}

// Marks and fillers that show nothing on their own. Inside a word some
// languages need them, so they only count against an entry made of nothing else.
const UNSEEN = /[\p{Default_Ignorable_Code_Point}\p{M}\u2800\s]/gu;

/** One tidy line: no control characters, no doubled or outer spaces. */
export function cleanTerm(raw: string): string {
  const term = raw
    .normalize("NFC")
    .replace(/[\p{Cc}\p{Zl}\p{Zp}\u200b\u2060\ufeff\u202a-\u202e\u2066-\u2069]/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  return term.replace(UNSEEN, "") ? term : "";
}

/** Two spellings of one word share a key, whatever their case. */
export function termKey(term: string): string {
  return cleanTerm(term).toLowerCase();
}

/** Split typed or pasted text on commas (any script) and line breaks. */
export function parseTerms(text: string): string[] {
  return text
    .split(/[,\n\r\t\u060c\u3001\uff0c]+/u)
    .map(entry => cleanTerm(cleanTerm(entry).replace(/^[•*-]\s+/u, "")))
    .filter(Boolean);
}

export function hasTerm(terms: readonly string[], term: string): boolean {
  const key = termKey(term);
  return terms.some(existing => termKey(existing) === key);
}

/** Add to the end, reporting everything that was not added and why. */
export function addTerms(existing: readonly string[], incoming: readonly string[]): AddResult {
  const result: AddResult = { terms: [...existing], added: [], duplicates: [], tooLong: [], overflow: [] };
  const keys = new Set(existing.map(termKey));
  for (const raw of incoming) {
    const term = cleanTerm(raw);
    if (!term) continue;
    const key = termKey(term);
    if (term.length > MAX_TERM_LENGTH) result.tooLong.push(term);
    else if (keys.has(key)) result.duplicates.push(term);
    else {
      keys.add(key);
      if (result.terms.length >= MAX_TERMS) result.overflow.push(term);
      else {
        result.terms.push(term);
        result.added.push(term);
      }
    }
  }
  return result;
}

export function removeTerm(terms: readonly string[], term: string): string[] {
  const key = termKey(term);
  return terms.filter(existing => termKey(existing) !== key);
}

/** Put a removed word back where it was, unless it has since returned. */
export function restoreTerm(terms: readonly string[], term: string, index: number): string[] {
  if (hasTerm(terms, term) || terms.length >= MAX_TERMS) return [...terms];
  const next = [...terms];
  next.splice(Math.max(0, Math.min(index, next.length)), 0, term);
  return next;
}

/** Whatever storage holds, produce a list that keeps the contract. */
export function sanitizeTerms(stored: unknown): string[] {
  if (!Array.isArray(stored)) return [];
  return addTerms([], stored.filter((term): term is string => typeof term === "string")).terms;
}
