/**
 * How much is turned into speech at a time. A stream is synthesised, and paid
 * for, faster than it plays, so this is also the most that stopping early can
 * waste: about 40 seconds.
 */
export const SEGMENT_LENGTH = 600;

const SECONDS_PER_LETTER = 1 / 15;
/** Chinese, Japanese and Korean say far more with each character. */
const SECONDS_PER_SYLLABLE = 1 / 4.5;
const SYLLABLES = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu;

/** A guess, at normal speed. Corrected as we hear how fast the voice speaks. */
export function estimateSeconds(text: string): number {
  const syllables = text.match(SYLLABLES)?.length ?? 0;
  return syllables * SECONDS_PER_SYLLABLE + (text.length - syllables) * SECONDS_PER_LETTER;
}

function sentences(text: string, lang: string): string[] {
  try {
    return [...new Intl.Segmenter(lang, { granularity: "sentence" }).segment(text)].map(({ segment }) => segment);
  } catch {
    return text.match(/[^.!?。！？]+[.!?。！？]*\s*/gu) ?? [text];
  }
}

/** For a run-on longer than a whole segment: at a space if there is one, and never inside a character. */
function chop(text: string): string[] {
  const parts: string[] = [];
  while (text.length > SEGMENT_LENGTH) {
    const space = text.lastIndexOf(" ", SEGMENT_LENGTH);
    let end = space > SEGMENT_LENGTH / 2 ? space + 1 : SEGMENT_LENGTH;
    if (/[\ud800-\udbff]/.test(text[end - 1])) end--;
    parts.push(text.slice(0, end));
    text = text.slice(end);
  }
  return [...parts, text];
}

/**
 * Splits a reading where a voice would pause anyway. `capped` means that some of
 * it, beyond `limit` characters, was left out.
 */
export function segment(paragraphs: string[], lang: string, limit: number): { segments: string[]; capped: boolean } {
  const segments: string[] = [];
  let current = "";
  let taken = 0;
  let capped = false;
  const flush = () => {
    if (/[\p{L}\p{N}]/u.test(current)) segments.push(current.trim());
    current = "";
  };

  reading: for (const paragraph of paragraphs) {
    // A new paragraph starts a new segment, unless the last one was short.
    if (current.length + paragraph.length > SEGMENT_LENGTH && current.length > SEGMENT_LENGTH / 3) flush();
    if (current) current += "\n";
    for (const piece of sentences(paragraph, lang).flatMap(chop)) {
      if (taken + piece.length > limit) {
        capped = true;
        break reading;
      }
      if (current.length + piece.length > SEGMENT_LENGTH) flush();
      current += piece;
      taken += piece.length;
    }
  }
  flush();
  return { segments, capped };
}
