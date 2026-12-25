import { useEffect, useRef, useState } from "preact/hooks";
import { X } from "lucide";
import { browser } from "wxt/browser";
import { Icon } from "../../conversation/Stage";
import t from "../../../../src/i18n";
import {
  deleteTerm, readSuggestionsEnabled, readTerms, saveNewTerms, saveSuggestionsEnabled, SUGGEST_KEY, TERMS_KEY,
  undeleteTerm,
} from "../../../../src/dictionary/store";
import { hasTerm, MAX_TERM_LENGTH, MAX_TERMS, parseTerms } from "../../../../src/dictionary/terms";

const listed = (terms: string[]) => terms.join(", ");

/** Names, jargon and brands to send with every recording. Saved as you go. */
export function DictionarySection() {
  const [terms, setTerms] = useState<string[]>([]);
  const [ready, setReady] = useState(false);
  const [draft, setDraft] = useState("");
  const [note, setNote] = useState("");
  const [failed, setFailed] = useState(false);
  const [removed, setRemoved] = useState<{ term: string; index: number }>();
  const [suggest, setSuggest] = useState(true);
  const input = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const load = () => Promise.all([readTerms(), readSuggestionsEnabled()]).then(
      ([saved, enabled]) => {
        setTerms(saved);
        setSuggest(enabled);
        setReady(true);
      },
      // An unreadable list is not an empty one. Leave the controls off.
      () => setFailed(true),
    );
    void load();
    // A word can also arrive from "Remember" on a page while this is open.
    const changed = (changes: Record<string, unknown>, area: string) => {
      if (area === "local" && (TERMS_KEY in changes || SUGGEST_KEY in changes)) void load();
    };
    browser.storage?.onChanged?.addListener(changed);
    return () => browser.storage?.onChanged?.removeListener(changed);
  }, []);

  async function change(action: () => Promise<void>, keepUndo = false): Promise<boolean> {
    setFailed(false);
    setNote("");
    if (!keepUndo) setRemoved(undefined);
    try {
      await action();
      return true;
    } catch {
      setFailed(true);
      return false;
    }
  }

  // Nothing typed or pasted disappears: what did not go in returns to the box,
  // ahead of anything typed since.
  const putBack = (text: string) => {
    if (text) setDraft(now => now.trim() ? listed([text, now]) : text);
  };

  const add = (text: string) => {
    const incoming = parseTerms(text);
    if (!incoming.length) return;
    setDraft("");
    void change(async () => {
      const result = await saveNewTerms(incoming);
      setTerms(result.terms);
      putBack(listed([...result.tooLong, ...result.overflow]));
      setNote([
        result.added.length ? t("dictionaryAdded", listed(result.added)) : "",
        result.duplicates.length ? t("dictionaryDuplicate", listed(result.duplicates)) : "",
        result.tooLong.length ? t("dictionaryTooLong", String(MAX_TERM_LENGTH)) : "",
        result.overflow.length ? t("dictionaryFull", String(MAX_TERMS)) : "",
      ].filter(Boolean).join(" "));
    }).then(saved => { if (!saved) putBack(text); });
  };

  const remove = (term: string) => {
    const index = terms.indexOf(term);
    void change(async () => {
      setTerms(await deleteTerm(term));
      setRemoved({ term, index });
      // The button that had focus is gone.
      input.current?.focus({ preventScroll: true });
    });
  };

  const undo = ({ term, index }: { term: string; index: number }) => void change(async () => {
    const saved = await undeleteTerm(term, index);
    setTerms(saved);
    setRemoved(undefined);
    if (!hasTerm(saved, term)) {
      // A page's "Remember" took the last place in the meantime.
      putBack(term);
      setNote(t("dictionaryFull", String(MAX_TERMS)));
    }
    input.current?.focus({ preventScroll: true });
  }, true);

  return (
    <section id="dictionary" class="dictionary" aria-labelledby="dictionary-title">
      <div class="dictionary-heading">
        <h2 id="dictionary-title">{t("dictionaryTitle")}</h2>
        <span id="dictionary-count">{t("dictionaryCount", [String(terms.length), String(MAX_TERMS)])}</span>
      </div>
      <p>{t("dictionaryIntro")}</p>
      <form
        onSubmit={event => {
          event.preventDefault();
          add(draft);
        }}
      >
        <input
          ref={input}
          id="dictionary-input"
          type="text"
          autocomplete="off"
          spellcheck={false}
          disabled={!ready}
          value={draft}
          aria-label={t("dictionaryAddLabel")}
          aria-describedby="dictionary-hint"
          placeholder={t("dictionaryAddLabel")}
          onInput={event => setDraft(event.currentTarget.value)}
          onPaste={event => {
            // A one-line field would run pasted lines together.
            const pasted = event.clipboardData?.getData("text") ?? "";
            if (parseTerms(pasted).length < 2) return;
            event.preventDefault();
            const { selectionStart, selectionEnd, value } = event.currentTarget;
            add(value.slice(0, selectionStart ?? value.length) + pasted + value.slice(selectionEnd ?? value.length));
          }}
        />
        <button type="submit" disabled={!ready || !draft.trim()}>{t("dictionaryAdd")}</button>
      </form>
      <small id="dictionary-hint">{t("dictionaryHint")}</small>
      <div role="status" class="dictionary-note">
        {failed ? t("dictionarySaveFailed") : note}
        {removed && (
          <>
            {failed && " "}{t("dictionaryRemoved", removed.term)}{" "}
            <button type="button" id="dictionary-undo" onClick={() => undo(removed)}>{t("dictionaryUndo")}</button>
          </>
        )}
      </div>
      {terms.length > 0 && (
        <ul id="dictionary-terms" aria-labelledby="dictionary-title">
          {terms.map(term => (
            <li key={term}>
              <bdi>{term}</bdi>
              <button type="button" aria-label={t("dictionaryRemove", term)} onClick={() => remove(term)}>
                <Icon icon={X} />
              </button>
            </li>
          ))}
        </ul>
      )}
      <p class="dictionary-privacy">{t("dictionaryPrivacy")}</p>
      <div class="user-preference-item" id="dictionary-suggestions-preference">
        <label class="wraper" for="dictionary-suggestions">
          <span class="label-text">{t("dictionarySuggest")}</span>
          <div class={"switch-wrap control" + (suggest ? " checked" : "")}>
            <input
              type="checkbox"
              id="dictionary-suggestions"
              checked={suggest}
              disabled={!ready}
              aria-describedby="dictionary-suggest-hint"
              onChange={event => {
                const box = event.currentTarget;
                const enabled = box.checked;
                setSuggest(enabled);
                void change(() => saveSuggestionsEnabled(enabled).catch(error => {
                  setSuggest(!enabled);
                  box.checked = !enabled;
                  throw error;
                }), true);
              }}
            />
            <div class="switch"></div>
          </div>
        </label>
        <small id="dictionary-suggest-hint">{t("dictionarySuggestHint")}</small>
      </div>
    </section>
  );
}
