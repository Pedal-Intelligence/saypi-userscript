import { isCommonEnglish } from "./commonWords";
import { cleanTerm, hasTerm, MAX_TERM_LENGTH } from "./terms";

/**
 * Decide whether an edit looks like someone fixing a name that dictation got
 * wrong ("Cadigan" to "Cadogan"). Pure text in, a word or nothing out. It
 * runs in the page's content script, and neither text leaves it.
 *
 * A wrong offer is worse than a missed one, so each step prefers silence.
 */
export interface CorrectionInput {
  /** The draft right after dictation wrote to it. */
  before: string;
  /** The draft now. */
  after: string;
  /** Words dictation wrote, as `spokenWords` returns them. */
  spoken: ReadonlySet<string>;
  /** Already remembered, or already offered on this page. */
  known: readonly string[];
  /** Language of the draft, such as "en-GB". Empty if unknown. */
  language?: string;
}

export interface Correction {
  heard: string;
  word: string;
  /** Where the corrected word ends in `after`. */
  end: number;
}

interface Token {
  word: string;
  end: number;
  /** Its capital may come from grammar or styling and not from being a name. */
  opensSentence: boolean;
}

const MAX_CHARACTERS = 50_000;
const MAX_COMPARED = 200;
const fold = (word: string) => word.normalize("NFD").replace(/\p{M}/gu, "").replace(/\u2019/g, "'").toLowerCase();

function tokenize(text: string): Token[] {
  const tokens: Token[] = [];
  let opensSentence = true;
  let from = 0;
  for (const match of text.matchAll(/\S+/gu)) {
    const raw = match[0];
    const start = match.index!;
    if (/[\r\n]/.test(text.slice(from, start))) opensSentence = true;
    from = start + raw.length;
    const lead = raw.match(/^[^\p{L}\p{M}\p{N}]*/u)![0];
    // Keep C++, C# and F# whole. Drop a possessive, which is not the name.
    const core = raw.slice(lead.length)
      .replace(/[^\p{L}\p{M}\p{N}+#]+$/u, "").replace(/['\u2019]s$/iu, "");
    if (!core) {
      opensSentence = opensSentence || /[.!?…:;•*-]/u.test(raw);
      continue;
    }
    tokens.push({
      word: core.normalize("NFC"),
      end: start + lead.length + core.length,
      opensSentence: opensSentence || /["'\u2018\u201c\u201e\u00ab\u00bf\u00a1([{]/u.test(lead),
    });
    opensSentence = /[.!?…:;][^\p{L}\p{M}\p{N}]*$/u.test(raw);
  }
  return tokens;
}

/** The set of words in some dictated text, ready for `findCorrection`. */
export function spokenWords(text: string): Set<string> {
  return new Set(tokenize(text).map(token => fold(token.word)));
}

/** Runs of words that changed while everything around them stayed put. */
function* changedRuns(before: Token[], after: Token[]): Generator<[Token[], number, number]> {
  let head = 0;
  while (head < before.length && head < after.length && before[head].word === after[head].word) head++;
  let tail = 0;
  while (tail < before.length - head && tail < after.length - head &&
    before[before.length - 1 - tail].word === after[after.length - 1 - tail].word) tail++;
  const a = before.slice(head, before.length - tail);
  const b = after.slice(head, after.length - tail);
  // Compare one local edit or a few. Anything larger is a rewrite.
  if (!a.length || !b.length || a.length > MAX_COMPARED || b.length > MAX_COMPARED) return;

  const common = Array.from({ length: a.length + 1 }, () => new Uint16Array(b.length + 1));
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      common[i][j] = a[i].word === b[j].word
        ? common[i + 1][j + 1] + 1 : Math.max(common[i + 1][j], common[i][j + 1]);
    }
  }
  let i = 0, j = 0, startA = 0, startB = 0;
  while (true) {
    const same = i < a.length && j < b.length && a[i].word === b[j].word;
    if (same || (i === a.length && j === b.length)) {
      if (i > startA || j > startB) yield [a.slice(startA, i), head + startB, head + j];
      if (!same) return;
      startA = ++i;
      startB = ++j;
    } else if (j === b.length || (i < a.length && common[i + 1][j] >= common[i][j + 1])) i++;
    else j++;
  }
}

function distance(a: string, b: string): number {
  let row = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) {
      next[j] = Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    row = next;
  }
  return row[b.length];
}
const likeness = (a: string, b: string) => 1 - distance(a, b) / Math.max(a.length, b.length, 1);

/** Consonant groups that recognisers confuse: Shivaun and Siobhan agree. */
function soundKey(word: string): string {
  return fold(word)
    .replace(/[^a-z]/g, "")
    .replace(/[aeiouyhw]/g, "")
    .replace(/[bfpv]/g, "1").replace(/[cgjkqsxz]/g, "2").replace(/[dt]/g, "3").replace(/[mn]/g, "5")
    .replace(/(.)\1+/g, "$1");
}

/** A mishearing sounds like the original. A change of mind usually does not. */
export function soundsAlike(heard: string, word: string): boolean {
  if (likeness(fold(heard), fold(word)) >= 0.5) return true;
  const a = soundKey(heard), b = soundKey(word);
  return Math.min(a.length, b.length) >= 2 && likeness(a, b) >= 0.6;
}

function isEnglish(language: string): boolean {
  return /^en\b/i.test(language);
}

/** Would someone want this exact spelling remembered? */
function isDistinctive(token: Token, neighbours: Token[], language: string): boolean {
  const { word } = token;
  if (word.length > MAX_TERM_LENGTH || !/\p{L}/u.test(word)) return false;
  // Never addresses, paths, long codes or anything shaped like a password.
  if (/[^\p{L}\p{M}\p{N}'\u2019.+#-]/u.test(word) || word.length > 40) return false;
  if (word.includes(".")) return /^\p{Lu}\p{L}+\.(js|ts|ai|io)$/u.test(word);
  if (/\p{N}/u.test(word)) return /^\p{L}+\p{N}{1,3}\p{L}{0,2}$/u.test(word) && word.length <= 12;
  if (/[+#]/.test(word)) return /^\p{L}{1,3}(\+\+|#)$/u.test(word);

  const english = isEnglish(language);
  if (isCommonEnglish(word)) return false;
  // GitHub, iPhone, McDonald. Not a slip such as "THe" or "tHe".
  if (/\p{Ll}\p{Lu}/u.test(word) && /\p{Lu}\p{Ll}/u.test(word)) return word.length >= 4;
  if (/^\p{Lu}{2,6}$/u.test(word)) {
    return english && !neighbours.some(other => /^\p{Lu}{2,}$/u.test(other.word));
  }
  if (/^\p{Lu}[\p{L}\p{M}'\u2019-]+$/u.test(word) && /\p{Ll}/u.test(word) && word.length >= 3) {
    // German capitalises every noun, and a heading most words. There, as at
    // the start of a sentence, a capital alone is no evidence.
    const others = neighbours.filter(other => !other.opensSentence && /^\p{L}/u.test(other.word));
    const capitals = others.filter(other => /^\p{Lu}/u.test(other.word)).length;
    const styled = others.length >= 2 && capitals / others.length > 0.5;
    if (!token.opensSentence && !styled && !/^(de|lb)\b/i.test(language)) return true;
    return english && word.length >= 4;
  }
  // Lowercase jargon only stands out when nobody could pronounce it: npm, grpc.
  return english && /^[b-df-hj-np-tv-xz]{3,8}$/.test(word) && !/^(hm+|sh+|pss*t+|brr+|grr+|mm+|tsk|zz+)$/.test(word);
}

export function findCorrection({ before, after, spoken, known, language = "" }: CorrectionInput): Correction | null {
  if (before === after || !after.trim() || Math.max(before.length, after.length) > MAX_CHARACTERS) return null;
  const old = tokenize(before);
  const now = tokenize(after);

  for (const [removed, from, to] of changedRuns(old, now)) {
    // One word for one word, or a first and last name fixed together.
    if (removed.length !== to - from || removed.length > 3) continue;
    for (let k = 0; k < removed.length; k++) {
      const heard = removed[k].word;
      const token = now[from + k];
      const { word } = token;
      if (!spoken.has(fold(heard)) || !/\p{L}/u.test(heard)) continue;
      if (hasTerm(known, word) || cleanTerm(word) !== word) continue;
      const a = fold(heard), b = fold(word);
      // Deleting an ending, or caught halfway through retyping the word.
      if (a !== b && a.startsWith(b)) continue;
      // Only the case changed. A capital in front is ordinary tidying.
      const caseOnly = heard.toLowerCase() === word.toLowerCase();
      if (caseOnly && !/^.+\p{Lu}/u.test(word)) continue;
      // Grammar, not spelling: "Cadogans" for "Cadogan". K8s is not a plural.
      if (/\p{L}$/u.test(a) && (b === a + "s" || b === a + "es")) continue;
      // Nobody mishears digits onto the end of a word. Usernames look so.
      if (b.startsWith(a) && /^\p{N}+$/u.test(b.slice(a.length))) continue;
      if (!soundsAlike(heard, word)) continue;
      const near = now.slice(Math.max(0, from + k - 6), from + k + 7).filter(other => other !== token);
      if (!isDistinctive(token, near, language)) continue;
      // At a sentence start a capital proves little, so neither the heard nor
      // the corrected word may be an everyday one.
      const titled = /^\p{Lu}[^\p{Lu}]*$/u.test(word);
      if (titled && token.opensSentence && isCommonEnglish(heard)) continue;
      return { heard, word, end: token.end };
    }
  }
  return null;
}
