import EventBus from "../events/EventBus.js";
import { readDictationField } from "../text-insertion/dictationField";
import { dismissRememberWord, offerRememberWord } from "../ui/RememberWordNotice";
import { findCorrection, spokenWords } from "./corrections";
import { isSensitiveField } from "./sensitiveField";
import {
  readSuggestionsEnabled, readSuggestionState, readTerms, saveNewTerms, saveSuggestionsEnabled, saveSuggestionState,
} from "./store";
import { afterOffer, mayOffer, type Outcome } from "./suggestionPolicy";
import { hasTerm, MAX_TERMS } from "./terms";

/**
 * Watch a field for a short while after dictation writes to it. If the user
 * then fixes a name by hand, offer to remember it. The comparison happens
 * here, in memory: no draft or correction is stored, logged or sent.
 */
export const WATCH_MS = 2 * 60_000;
export const SETTLE_MS = 1200;
/** Allow longer if the caret still touches the word, or we cannot tell. */
export const TYPING_MS = 3000;

interface Watched {
  spoken: Set<string>;
  before: string;
  edited: boolean;
  /** Edit with your voice is changing the field, or taking its change back. */
  voiceEditing?: boolean;
  expires: ReturnType<typeof setTimeout>;
  settle?: ReturnType<typeof setTimeout>;
  release: () => void;
}

interface DictatedUpdate { targetElement: HTMLElement; spoken?: string }

const beingWritten = (field: HTMLElement) =>
  (field as HTMLElement & { __dictationUpdateInProgress?: boolean }).__dictationUpdateInProgress === true;

function caretIn(field: HTMLElement): number | null {
  return field instanceof window.HTMLInputElement || field instanceof window.HTMLTextAreaElement
    ? field.selectionStart : null;
}

function languageOf(field: HTMLElement): string {
  return field.closest("[lang]")?.getAttribute("lang") || navigator.language || "";
}

export function watchCorrections(): () => void {
  const watched = new Map<HTMLElement, Watched>();
  const offered = new Set<string>();
  let open: { field: HTMLElement; heard: string; word: string; withdraw: () => void } | null = null;

  async function review(field: HTMLElement, certain: boolean): Promise<void> {
    const entry = watched.get(field);
    if (!entry?.edited || open) return;
    // Read now. Enter may be about to send the message and clear the field.
    if (isSensitiveField(field)) return stop(field);
    const after = readDictationField(field);
    const caret = caretIn(field);
    let known: string[];
    let state;
    try {
      const [enabled, terms, policy] =
        await Promise.all([readSuggestionsEnabled(), readTerms(), readSuggestionState()]);
      if (!enabled) return stop(field);
      if (terms.length >= MAX_TERMS || !mayOffer(policy, Date.now())) return;
      known = [...terms, ...offered];
      state = policy;
    } catch {
      return;
    }
    // The page may have moved on while storage answered.
    if (watched.get(field) !== entry || open) return;
    const found = findCorrection({
      before: entry.before, after, spoken: entry.spoken, known, language: languageOf(field),
    });
    if (!found) return;
    if (!certain && (caret === null || caret === found.end)) {
      entry.settle = setTimeout(() => void review(field, true), TYPING_MS - SETTLE_MS);
      return;
    }

    const { heard, word } = found;
    const settle = (outcome: Outcome) => {
      if (open?.word === word) open = null;
      state = afterOffer(state!, outcome, Date.now());
      void saveSuggestionState(state).catch(() => undefined);
    };
    const previous = state;
    void saveSuggestionState(afterOffer(state, "shown", Date.now())).catch(() => undefined);
    offered.add(word);
    open = {
      field, heard, word,
      withdraw: () => {
        // They were still typing. That offer never counted.
        open = null;
        offered.delete(word);
        dismissRememberWord();
        void saveSuggestionState(previous).catch(() => undefined);
      },
    };
    offerRememberWord({
      word, field,
      remember: async () => {
        const { terms } = await saveNewTerms([word]);
        if (!hasTerm(terms, word)) throw new Error("The dictionary is full");
        settle("accepted");
      },
      decline: () => settle("declined"),
      ignore: () => { if (open?.word === word) open = null; },
      stopSuggesting: async () => {
        await saveSuggestionsEnabled(false);
        open = null;
        for (const other of [...watched.keys()]) stop(other);
      },
    });
  }

  function start(field: HTMLElement): Watched {
    const beforeInput = () => {
      const entry = watched.get(field);
      // Managed editors render dictation late, so take the draft as it stands
      // just before the first edit by hand.
      if (entry && !entry.edited && !beingWritten(field)) entry.before = readDictationField(field);
    };
    const input = () => {
      const entry = watched.get(field);
      if (!entry || entry.voiceEditing || beingWritten(field)) return;
      entry.edited = true;
      if (open?.field === field) {
        const now = findCorrection({
          before: entry.before, after: readDictationField(field), spoken: entry.spoken, known: [open.word],
          language: languageOf(field),
        });
        if (now?.heard === open.heard) open.withdraw();
      }
      clearTimeout(entry.settle);
      entry.settle = setTimeout(() => void review(field, false), SETTLE_MS);
    };
    const finish = () => {
      const entry = watched.get(field);
      if (!entry?.edited) return;
      clearTimeout(entry.settle);
      void review(field, true);
    };
    const enter = (event: KeyboardEvent) => {
      if (event.key === "Enter" && !event.isComposing) finish();
    };
    field.addEventListener("beforeinput", beforeInput, true);
    field.addEventListener("input", input);
    field.addEventListener("blur", finish);
    field.addEventListener("keydown", enter, true);
    return {
      spoken: new Set(), before: "", edited: false,
      expires: setTimeout(() => stop(field), WATCH_MS),
      release: () => {
        field.removeEventListener("beforeinput", beforeInput, true);
        field.removeEventListener("input", input);
        field.removeEventListener("blur", finish);
        field.removeEventListener("keydown", enter, true);
      },
    };
  }

  function stop(field: HTMLElement): void {
    const entry = watched.get(field);
    if (!entry) return;
    clearTimeout(entry.expires);
    clearTimeout(entry.settle);
    entry.release();
    watched.delete(field);
  }

  const onDictated = ({ targetElement: field, spoken }: DictatedUpdate) => {
    if (!spoken) return;
    if (isSensitiveField(field)) return stop(field);
    let entry = watched.get(field);
    if (!entry) watched.set(field, entry = start(field));
    const current = entry;
    clearTimeout(current.expires);
    clearTimeout(current.settle);
    current.expires = setTimeout(() => stop(field), WATCH_MS);
    for (const word of spokenWords(spoken)) current.spoken.add(word);
    current.edited = false;
    current.before = readDictationField(field);
    // Let the editor and any host listeners finish with this write.
    setTimeout(() => {
      if (watched.get(field) === current && !current.edited) current.before = readDictationField(field);
    }, 0);
  };

  const onVoiceEdit = ({ field, writing }: { field: HTMLElement; writing: boolean }) => {
    const entry = watched.get(field);
    if (!entry) return;
    clearTimeout(entry.settle);
    entry.voiceEditing = writing;
    // Whatever is fixed by hand later is compared with the text as it is then.
    entry.edited = false;
  };

  const stopAll = () => {
    for (const field of [...watched.keys()]) stop(field);
  };
  EventBus.on("dictation:contentUpdated", onDictated);
  EventBus.on("voice-edit:writing", onVoiceEdit);
  window.addEventListener("pagehide", stopAll);
  return () => {
    EventBus.off("dictation:contentUpdated", onDictated);
    EventBus.off("voice-edit:writing", onVoiceEdit);
    window.removeEventListener("pagehide", stopAll);
    stopAll();
    dismissRememberWord();
    open = null;
  };
}
