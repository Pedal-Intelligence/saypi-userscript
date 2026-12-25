import { setSliderValue } from "../../shared/setSliderValue";

import { useMemo, useState, useLayoutEffect, useRef } from "preact/hooks";
import { ChevronRight, Play, Square, Search, X, Check } from "lucide";
import { Icon } from "../../conversation/Stage";
import { previewPlayer } from "../../conversation/previewPlayer";
import t from "../../../../src/i18n";
import { getStoredValue, setStoredValue } from "../../shared/storage";
import { DictionarySection } from "./DictionarySection";

function WaveArt({ run }: { run: boolean }) {
  const paths = Array.from({ length: 64 }, (_, i) => {
    const f = i / 63,
      d = f - 0.5;
    let path = "";
    for (let x = 0; x <= 660; x += 3) {
      const a = x / 660,
        t = a * Math.PI;
      const y =
        177 +
        Math.sin(t) ** 1.35 *
          (Math.sin(t * 4.75 - 1.6 + f * 3.1) * 89 +
            Math.sin(t * 2.7 + f * 1.35) * 46 +
            d * 104);
      path += (x ? "L" : "M") + x + " " + y.toFixed(1);
    }
    return <path key={i} d={path} opacity={0.38 + Math.abs(d) * 0.5} />;
  });
  return (
    <svg
      class={"art " + (run ? "run" : "")}
      viewBox="0 0 660 350"
      aria-hidden="true"
    >
      <defs>
        <linearGradient id="tide">
          <stop stop-color="#009e9e" />
          <stop offset=".37" stop-color="var(--sea)" />
          <stop offset=".63" stop-color="#81ae51" />
          <stop offset=".84" stop-color="#eea245" />
          <stop offset="1" stop-color="#d25326" />
        </linearGradient>
      </defs>
      <g stroke="url(#tide)" fill="none" stroke-width=".76">
        {paths}
      </g>
    </svg>
  );
}

function Language() {
  const select = useRef<HTMLSelectElement>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const [selected, setSelected] = useState<HTMLOptionElement>();
  const [filter, setFilter] = useState("");
  const [error, setError] = useState(false);
  const [busy, setBusy] = useState(false);
  const names = useMemo(
    () => new Intl.DisplayNames("en", { type: "language" }),
    [],
  );
  const fold = (s: string) =>
    s
      .toLowerCase()
      .normalize("NFD")
      .replace(/\p{Diacritic}/gu, "")
      .trim();
  const options = Array.from(select.current?.options ?? []);
  const matches = options
    .filter((option) =>
      fold(
        [
          option.text,
          option.value,
          option.lang,
          option.lang ? names.of(option.lang) : "",
        ].join(" "),
      ).includes(fold(filter)),
    )
    .sort((a, b) => Number(!!a.lang) - Number(!!b.lang));
  useLayoutEffect(() => {
    const el = select.current!;
    void getStoredValue<string>("language", navigator.language).then(
      (value) => {
        if (!el.isConnected) return;
        const list = Array.from(el.options);
        const system = navigator.language ?? "";
        const code = typeof value === "string" ? value : system;
        const match = (tag: string) =>
          list.find(
            (o) =>
              o.value === tag || o.lang === tag.toLowerCase().split("-")[0],
          );
        const addLanguage = (tag: string, label: string) => {
          const option = el.ownerDocument.createElement("option");
          option.value = tag;
          option.textContent = label;
          option.lang = tag;
          el.append(option);
          return option;
        };
        // Do not mistake an unlisted system locale for an explicit auto choice.
        const systemChoice = system
          ? addLanguage(system, t("studioSystem", system))
          : list.find((o) => o.value === "global")!;
        let choice = match(code);
        if (!choice) {
          choice = systemChoice;
          if (code !== system) {
            try {
              const name = names.of(code);
              if (name) choice = addLanguage(code, name);
            } catch {
              // Invalid legacy settings cannot be used as language tags.
            }
          }
        }
        el.value = choice.value;
        setSelected(choice);
      },
    );
  }, []);
  async function choose(option: HTMLOptionElement) {
    setError(false);
    setBusy(true);
    try {
      // Transcription takes a language code, with an empty string for auto.
      await setStoredValue("language", option.lang);
      select.current!.value = option.value;
      setSelected(option);
      dialog.current?.close();
    } catch {
      setError(true);
    } finally {
      setBusy(false);
    }
  }
  return (
    <div id="language-preference" class="studio-row voice-choice">
      <button
        id="language-open"
        disabled={!selected}
        aria-haspopup="dialog"
        onClick={() => {
          document.dispatchEvent(new Event("studio-stop"));
          setFilter("");
          dialog.current?.showModal();
          dialog.current?.querySelector("input")?.focus();
        }}
      >
        {t("preferedLanguage")}
        <strong>{selected?.text}</strong>
        <Icon icon={ChevronRight} />
      </button>
      <dialog
        id="language-dialog"
        aria-labelledby="language-title"
        ref={dialog}
      >
        <button
          class="close-sheet"
          aria-label={t("studioClose")}
          onClick={() => dialog.current?.close()}
        >
          <Icon icon={X} />
        </button>
        <h2 id="language-title">{t("preferedLanguage")}</h2>
        <label class="studio-find">
          <Icon icon={Search} />
          <input
            type="search"
            aria-label={t("studioFindLanguage")}
            placeholder={t("studioFindLanguage")}
            value={filter}
            onInput={(e) => setFilter(e.currentTarget.value)}
          />
        </label>
        <div class="language-list">
          {matches.map((option) => (
            <button
              key={option.value}
              lang={option.lang}
              disabled={busy}
              aria-pressed={selected === option}
              onClick={() => void choose(option)}
            >
              <span>{option.text}</span>
              {option.lang && names.of(option.lang) !== option.text && (
                <small lang="en">{names.of(option.lang)}</small>
              )}
              {selected === option && <Icon icon={Check} />}
            </button>
          ))}
          {!matches.length && <p role="status">{t("studioNoMatches")}</p>}
        </div>
        {error && <p role="alert">{t("conversationError")}</p>}
      </dialog>
      <div hidden class="js-language-picker">
        <select
          ref={select}
          name="language-picker-select"
          id="language-picker-select"
        >
          <option lang="ar" value="arabic">
            العربية
          </option>
          <option lang="bg" value="bulgarian">
            Български
          </option>
          <option lang="zh" value="chinese">
            中文
          </option>
          <option lang="hr" value="croatian">
            Hrvatski
          </option>
          <option lang="cs" value="czech">
            Čeština
          </option>
          <option lang="da" value="danish">
            Dansk
          </option>
          <option lang="nl" value="dutch">
            Nederlands
          </option>
          <option lang="en" value="english">
            English
          </option>
          <option lang="tl" value="filipino">
            Filipino
          </option>
          <option lang="fi" value="finnish">
            Suomi
          </option>
          <option lang="fr" value="francais">
            Français
          </option>
          <option lang="de" value="deutsch">
            Deutsch
          </option>
          <option lang="el" value="greek">
            Ελληνικά
          </option>
          <option lang="hi" value="hindi">
            हिन्दी
          </option>
          <option lang="id" value="indonesian">
            Bahasa Indonesia
          </option>
          <option lang="it" value="italiano">
            Italiano
          </option>
          <option lang="ja" value="japanese">
            日本語
          </option>
          <option lang="ko" value="korean">
            한국어
          </option>
          <option lang="ms" value="malay">
            Bahasa Melayu
          </option>
          <option lang="pl" value="polish">
            Polski
          </option>
          <option lang="pt" value="portuguese">
            Português
          </option>
          <option lang="ro" value="romanian">
            Română
          </option>
          <option lang="ru" value="russian">
            Русский
          </option>
          <option lang="sk" value="slovak">
            Slovenčina
          </option>
          <option lang="es" value="espanol">
            Español
          </option>
          <option lang="sv" value="swedish">
            Svenska
          </option>
          <option lang="ta" value="tamil">
            தமிழ்
          </option>
          <option lang="tr" value="turkish">
            Türkçe
          </option>
          <option lang="uk" value="ukrainian">
            Українська
          </option>
          <option lang="" value="global">
            Auto-detect
          </option>
        </select>
      </div>
    </div>
  );
}

function Example() {
  const [run, setRun] = useState(false);
  const [error, setError] = useState(false);
  const [clean, setClean] = useState(false);
  const player = useMemo(
    () => previewPlayer(null, setRun, () => setError(true)),
    [],
  );
  useLayoutEffect(() => {
    const toggle = document.querySelector<HTMLInputElement>(
      "#remove-filler-words",
    )!;
    const sync = () => setClean(toggle.checked);
    const stop = () => player.stop();
    sync();
    toggle.addEventListener("change", sync);
    toggle.addEventListener("studio-init", sync);
    document.addEventListener("studio-stop", stop);
    window.addEventListener("pagehide", stop);
    document.addEventListener("visibilitychange", stop);
    return () => {
      stop();
      toggle.removeEventListener("change", sync);
      toggle.removeEventListener("studio-init", sync);
      document.removeEventListener("studio-stop", stop);
      window.removeEventListener("pagehide", stop);
      document.removeEventListener("visibilitychange", stop);
    };
  }, []);
  function play() {
    setError(false);
    if (run) player.stop();
    else player.play("dictate", () => setRun(false));
  }
  return (
    <section class="stage dict-stage">
      <div class="wavebox">
        <WaveArt run={run} />
        <button
          class="listen"
          aria-label={t(run ? "voicesStopPlayback" : "conversationPlayExample")}
          onClick={play}
        >
          <Icon icon={run ? Square : Play} />
        </button>
      </div>
      <p class="sample-line dictation-transcript" lang="en" aria-live="polite">
        “{!clean && <em>Hi, </em>}
        {clean ? "Hi" : "hi"}, I’m Ash.”
      </p>
      <small role="status">
        {t(
          error
            ? "conversationNoAudio"
            : clean
              ? "studioClean"
              : "studioSpoken",
        )}
      </small>
    </section>
  );
}

export function DictationPanel() {
  return (
    <div class="conversation-layout dictation">
      <Example />
      <section class="controls">
        <div class="conversation-header">
          <h1>{t("tabDictation")}</h1>
        </div>
        <Language />
        <div id="preference-selector" class="quality studio-row">
          <span>{t("studioQuality")}</span>
          <div class="quality-options">
            {["speed", "balanced", "accuracy"].map((id, i) => (
              <button
                class={i === 1 ? "icon active" : "icon"}
                id={id}
                ref={setSliderValue(String(i))}
                aria-pressed={i === 1}
              >
                <i data-lucide={["rabbit", "scale", "turtle"][i]} />
                {t("mode_" + id)}
              </button>
            ))}
          </div>
          <input
            type="range"
            min="0"
            max="2"
            value="1"
            id="customRange"
            hidden
          />
          <span hidden id="sliderValue" data-i18n="mode_balanced" />
          <small aria-live="polite">
            {["speed", "balanced", "accuracy"].map((id) => (
              <span
                class="description"
                data-i18n={"mode_" + id + "_description"}
              />
            ))}{" "}
            {t("studioBoth")}
          </small>
        </div>
        <DictionarySection />
        <div
          class="user-preference-item w-full max-w-lg"
          id="remove-filler-words-preference"
        >
          <label
            class="wraper"
            for="remove-filler-words"
            data-i18n-attr="title:removeFillerWordsTooltip"
          >
            <span class="label-text" data-i18n="removeFillerWordsLabel">
              Remove filler words (beta)
            </span>
            <div class="switch-wrap control">
              <input
                type="checkbox"
                id="remove-filler-words"
                name="removeFillerWords"
              />
              <div class="switch"></div>
            </div>
          </label>
        </div>
        <div
          class="user-preference-item w-full max-w-lg"
          id="vad-status-indicator-preference"
        >
          <label class="wraper" for="vad-status-indicator-enabled">
            <span class="label-text" data-i18n="vadStatusIndicatorEnabledLabel">
              Show VAD Status
            </span>
            <div class="switch-wrap control">
              <input
                type="checkbox"
                id="vad-status-indicator-enabled"
                name="vadStatusIndicatorEnabled"
              />
              <div class="switch"></div>
            </div>
          </label>
        </div>
      </section>
    </div>
  );
}
