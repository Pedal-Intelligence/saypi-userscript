import { useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import {
  ChevronRight,
  ChevronDown,
  Mic,
  Square,
  Grid2x2,
  Volume2,
  VolumeX,
} from "lucide";
import { mountInto, unmountFrom } from "../../../src/ui/preact/mount";
import {
  exampleWait,
  resolvePause,
  type Pause,
} from "../../../src/conversationPause";
import { getVoiceTier } from "../../../src/tts/VoiceCuration";
import { gallery } from "./gallery";
import type { SpeechSynthesisVoiceRemote as Voice } from "../../../src/tts/SpeechModel";
import t from "../../../src/i18n";
import { getStoredValue, setStoredValue } from "../shared/storage";
import { voiceStudioDeps, fetchStudio } from "../tabs/voices/voices-controller";
import {
  rememberVoiceHost,
  resolveInitialHost,
  viewModel,
  VOICE_HOSTS,
  type VoiceHostId,
  type StudioViewModel,
} from "../tabs/voices/voices-view-model";
import { Gallery, Icon, modes, PauseDemo, type Beat } from "./Stage";
import { VoiceLibrary } from "./VoiceLibrary";
import { Ribbon } from "./Ribbon";
import { practice, type PracticeState } from "./practice";
import { previewPlayer } from "./previewPlayer";
import "./conversation.css";

const practiceMessages: Record<PracticeState, string> = {
  requesting: "conversationRequesting",
  listening: "conversationListening",
  speaking: "conversationSpeaking",
  waiting: "conversationWaiting",
  reply: "conversationReplying",
  finished: "conversationFinished",
  denied: "conversationDenied",
  quiet: "conversationQuiet",
};
const input = (id: string) =>
  document.querySelector<HTMLInputElement>("#" + id);
const automatic = () =>
  input("auto-submit")?.checked ?? input("submitModeRange")?.value !== "2";

type LibraryLink = { host?: string };
function Conversation({ link }: { link?: LibraryLink }) {
  const [library, setLibrary] = useState(Boolean(link));
  const [native, setNative] = useState(
    !link && localStorage.getItem("saypi.settings.native") === "chatgpt",
  );
  const [read, setRead] = useState(
    () => !!input("chatgpt-auto-read-aloud")?.checked,
  );
  const [host, setHost] = useState<VoiceHostId>(() =>
    resolveInitialHost(link?.host),
  );
  const [model, setModel] = useState<StudioViewModel>();
  const [offset, setOffset] = useState(0);
  const [candidate, setCandidate] = useState<Voice>();
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState("");
  const [playing, setPlaying] = useState(false);
  const [running, setRunning] = useState(false);
  const latestChoice = useRef(0);
  const [pause, setPause] = useState<Pause>("natural");
  const [demo, setDemo] = useState(false);
  const [beat, setBeat] = useState<Beat>();
  const [auto, setAuto] = useState(automatic);
  const [interrupt, setInterrupt] = useState(
    () => !!input("allow-interruptions")?.checked,
  );
  const [status, setStatus] = useState<PracticeState>();
  const closeMic = useRef<() => void>();
  const timer = useRef<number>();
  const generation = useRef(0);
  // Looking at a sample must never trigger first-use adoption of the
  // server's recommended voice. That belongs to a real conversation.
  const deps = useMemo(() => {
    const studio = voiceStudioDeps();
    return {
      ...studio,
      getVoice: async (id: VoiceHostId) =>
        (await studio.hasVoice?.(id)) ? studio.getVoice(id) : null,
    };
  }, []);
  const player = useMemo(
    () =>
      previewPlayer(deps, setPlaying, (voice) =>
        setNotice(
          voice
            ? t("voicesSampleFailed", voice.name)
            : t("conversationNoAudio"),
        ),
      ),
    [deps],
  );

  function stop() {
    clearTimeout(timer.current);
    closeMic.current?.();
    closeMic.current = undefined;
    player.stop();
    setStatus(undefined);
    setRunning(false);
    setBeat(undefined);
    setNotice("");
  }

  useLayoutEffect(() => {
    let mounted = true;
    const sync = () => {
      const enabled = automatic();
      setAuto(enabled);
      setInterrupt(!!input("allow-interruptions")?.checked);
      if (!enabled) setDemo(false);
      stop();
    };
    const visibility = () => {
      if (document.hidden) stop();
    };
    const escape = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || document.querySelector("dialog[open]")) return;
      setLibrary(false);
      stop();
      setDemo(false);
      setCandidate(undefined);
    };
    const fields = [
      input("auto-submit"),
      input("submitModeRange"),
      input("allow-interruptions"),
    ];
    fields.forEach((node) => node?.addEventListener("input", sync));
    const readAloud = input("chatgpt-auto-read-aloud");
    const updateRead = () => setRead(!!readAloud?.checked);
    readAloud?.addEventListener("change", updateRead);
    document.addEventListener("studio-stop", stop);
    document.addEventListener("visibilitychange", visibility);
    document.addEventListener("keydown", escape);
    window.addEventListener("pagehide", stop);
    void getStoredValue("conversationPause", "natural").then((value) => {
      if (mounted && !latestChoice.current) setPause(resolvePause(value));
    });
    return () => {
      mounted = false;
      fields.forEach((node) => node?.removeEventListener("input", sync));
      document.removeEventListener("studio-stop", stop);
      readAloud?.removeEventListener("change", updateRead);
      document.removeEventListener("visibilitychange", visibility);
      document.removeEventListener("keydown", escape);
      window.removeEventListener("pagehide", stop);
      stop();
    };
  }, []);

  useLayoutEffect(() => {
    function refresh() {
      const request = ++generation.current;
      stop();
      setSaving(false);
      setModel(undefined);
      setCandidate(undefined);
      setOffset(0);
      void fetchStudio(deps, host).then((data) => {
        if (request === generation.current) setModel(viewModel(host, data));
      });
    }
    if (native) {
      stop();
      setCandidate(undefined);
      setModel(undefined);
      setSaving(false);
      return;
    }
    rememberVoiceHost(host);
    refresh();
    const auth = deps.onAuthChange?.(refresh);
    const voice = deps.onVoiceChange?.(refresh);
    return () => {
      generation.current++;
      auth?.();
      voice?.();
    };
  }, [host, native]);

  const choices = useMemo(() => gallery(model), [model]);
  const saved = choices.findIndex((v) => v.id === model?.currentId);
  const start =
    choices.length > 5
      ? ((saved < 0 ? 0 : saved - 2) + offset) % choices.length
      : 0;
  const ordered = choices.slice(start).concat(choices.slice(0, start));
  const sample = native ? undefined : (candidate ?? choices[saved]);
  const pending = candidate && candidate.id !== model?.currentId;
  const showAllowance = pending && getVoiceTier(candidate) === "hd";
  const label =
    model?.unavailable || model?.currentUnavailable
      ? t("conversationUnavailable")
      : (model?.stagedCurrent?.name ??
        t(host === "pi" ? "conversationNative" : "conversationOff"));
  const wait = exampleWait(pause);
  const practicing =
    status && !["finished", "denied", "quiet"].includes(status);

  function audition(voice?: Voice) {
    stop();
    setCandidate(voice);
    if (voice && !voice.sample_url) return;
    setRunning(true);
    player.play(voice ?? "reply", () => setRunning(false));
  }

  async function updateVoice(action: "set" | "pin" | "clear", voice?: Voice) {
    if (!model || saving) return;
    const request = generation.current;
    stop();
    setSaving(true);
    try {
      if (action === "clear") await deps.unsetVoice!(host);
      if (action === "pin" && voice)
        await deps.setPinned(
          host,
          voice.id,
          model.featuredIds,
          !model.pinned.has(voice.id),
        );
      if (action === "set" && voice) await deps.setVoice(voice, host);
      if (request !== generation.current) return;
      const data = await fetchStudio(deps, host);
      if (request !== generation.current) return;
      setModel(viewModel(host, data));
      if (action !== "pin") setCandidate(undefined);
    } catch {
      if (request === generation.current) setNotice(t("voicesSaveFailed"));
    } finally {
      if (request === generation.current) setSaving(false);
    }
  }

  function browse(open: boolean) {
    stop();
    setLibrary(open);
    setDemo(false);
    requestAnimationFrame(() => {
      document
        .querySelector<HTMLElement>(
          open ? ".voice-library input" : ".browse-voices",
        )
        ?.focus({ preventScroll: true });
      if (matchMedia("(max-width: 900px)").matches)
        document.querySelector(".stage")?.scrollIntoView();
    });
  }

  function choose(mode: Pause) {
    stop();
    setDemo(true);
    if (matchMedia("(max-width: 900px)").matches) {
      document
        .querySelector(".conversation-layout")
        ?.scrollIntoView({ block: "start" });
    }
    const change = ++latestChoice.current;
    setPause(mode);
    void setStoredValue("conversationPause", mode).catch(() => {
      if (latestChoice.current !== change) return;
      setPause(pause);
      setNotice(t("conversationError"));
    });
  }

  function example() {
    stop();
    setBeat("first");
    player.play("greeting", () => {
      timer.current = window.setTimeout(() => {
        setBeat("last");
        player.play("introduction", () => {
          setBeat("gap");
          timer.current = window.setTimeout(() => setBeat("sent"), wait);
        });
      }, 360);
    });
  }

  function rehearse() {
    stop();
    if (practicing) return;
    setDemo(false);
    setLibrary(false);
    closeMic.current = practice(
      wait,
      interrupt,
      (state) => {
        if (state === "speaking" || state === "finished") player.stop();
        setStatus(state);
      },
      (done) => player.play(sample?.sample_url ? sample : "reply", done),
    );
  }
  return (
    <>
      <section class="stage">
        {demo ? (
          <PauseDemo
            mode={pause}
            beat={beat}
            play={example}
            wait={wait}
            stop={stop}
            back={() => {
              stop();
              setDemo(false);
            }}
          />
        ) : native ? (
          <>
            <div class="bloom">
              <Ribbon id="ig1TeITnnNlsJtfHxJlW" playing={playing} />
              <button
                class="listen native-icon"
                aria-label={t("chatgptAutoReadAloud")}
                aria-pressed={read}
                onClick={() => input("chatgpt-auto-read-aloud")?.click()}
              >
                <Icon icon={read ? Volume2 : VolumeX} />
              </button>
            </div>
            <p class="sample-line">{t(read ? "studioListen" : "studioRead")}</p>
            <small>{t("studioChatGPT")}</small>
            {auto && (
              <button
                class="browse-voices"
                onClick={() => {
                  stop();
                  setDemo(true);
                }}
              >
                {t("studioTiming")}
                <Icon icon={ChevronRight} />
              </button>
            )}
          </>
        ) : library ? (
          <VoiceLibrary
            key={host}
            model={model}
            sample={sample}
            playing={running}
            busy={saving}
            play={audition}
            back={() => browse(false)}
            stop={stop}
            pin={(voice) => void updateVoice("pin", voice)}
            clear={() => void updateVoice("clear")}
            compare={() => document.dispatchEvent(new Event("studio-compare"))}
          />
        ) : (
          <>
            <Gallery
              voices={ordered}
              current={model?.currentId}
              sample={sample}
              previewing={!!candidate}
              running={running}
              playing={playing}
              play={audition}
              stop={stop}
              turn={(by) => setOffset(offset + by)}
            />
            <button class="browse-voices" onClick={() => browse(true)}>
              <Icon icon={Grid2x2} />
              {t("studioBrowse")}
              <Icon icon={ChevronRight} />
            </button>
          </>
        )}
      </section>
      <section class="controls">
        <div class="conversation-header">
          <h1>{t("conversationHeading")}</h1>
          <label class="assistant-picker">
            <select
              aria-label={t("conversationHost")}
              value={native ? "chatgpt" : host}
              onChange={(event) => {
                const id = event.currentTarget.value;
                stop();
                setDemo(false);
                setLibrary(false);
                setCandidate(undefined);
                setNative(id === "chatgpt");
                localStorage.setItem(
                  "saypi.settings.native",
                  id === "chatgpt" ? id : "",
                );
                if (id !== "chatgpt") setHost(resolveInitialHost(id));
              }}
            >
              {VOICE_HOSTS.map((h) => (
                <option value={h.id}>{h.label}</option>
              ))}
              <option value="chatgpt">ChatGPT</option>
            </select>
            <Icon icon={ChevronDown} />
          </label>
        </div>
        <div hidden={native}>
          <div class="studio-row voice-choice">
            <button
              onClick={() => browse(!library || demo)}
              aria-expanded={library && !demo}
            >
              {t("conversationVoice")}
              {!pending && <strong>{label}</strong>}
              <Icon icon={ChevronRight} />
            </button>
            {pending && (
              <button
                class="keep-voice"
                disabled={saving}
                onClick={() => {
                  stop();
                  setCandidate(undefined);
                }}
              >
                {t("studioKeep", label)}
              </button>
            )}
            {pending && (
              <button
                class="apply-voice"
                aria-describedby={
                  showAllowance ? "conversation-hd-note" : undefined
                }
                disabled={saving}
                onClick={() => void updateVoice("set", candidate)}
              >
                {t("conversationUse", candidate.name)}
              </button>
            )}
          </div>
          {showAllowance && (
            <p id="conversation-hd-note" class="voice-note" role="status">
              {t("hdVoicesAllowanceNote")}
            </p>
          )}
          {model &&
            !deps.isAuthenticated() &&
            (candidate || choices[saved]) && (
              <p class="voice-note">{t("signInForTTS")}</p>
            )}
          <div id="playback-slot" />
        </div>
        <div id="chatgpt-slot" hidden={!native} />
        <div id="submit-slot" />
        <div class="studio-row pause-choice">
          <span id="pause-label">{t("conversationPause")}</span>
          <div
            class="pause-options"
            role="radiogroup"
            aria-labelledby="pause-label"
          >
            {(Object.keys(modes) as Pause[]).map((mode) => (
              <label key={mode}>
                <input
                  type="radio"
                  name="pause"
                  checked={mode === pause}
                  disabled={!auto}
                  onClick={() => choose(mode)}
                />
                <span>{t(modes[mode])}</span>
              </label>
            ))}
          </div>
        </div>
        <div id="interrupt-slot" />
        <button
          id="more-link"
          class="studio-row"
          data-sheet="more"
          aria-haspopup="dialog"
        >
          {t("studioMore")}
          <Icon icon={ChevronRight} />
        </button>
        <div class="practice">
          <button
            class="practice-button"
            disabled={!auto}
            onClick={rehearse}
            aria-describedby="practice-hint"
          >
            <Icon icon={practicing ? Square : Mic} />
            {t(practicing ? "conversationEnd" : "conversationPractice")}
          </button>
          <p id="practice-hint">
            {t(
              !auto
                ? "conversationManual"
                : interrupt
                  ? "conversationPracticeHint"
                  : "conversationPracticePause",
            )}
          </p>
          <div role="status">
            {status && (
              <p class="practice-status">{t(practiceMessages[status])}</p>
            )}
            {notice && <p class="notice">{notice}</p>}
          </div>
        </div>
      </section>
    </>
  );
}

// Keep exactly one live instance of each wired preference, including the
// entitlement-dependent submit control. Restore their places on tab exit.
export function openConversation(link?: LibraryLink) {
  const panel = document.getElementById("tab-general")!;
  const root = document.createElement("div");
  root.className = "conversation-layout";
  panel.prepend(root);
  mountInto(root, <Conversation link={link} />);
  const restore: Array<() => void> = [];
  for (const [id, slot] of [
    ["chatgpt-auto-read-aloud-preference", "chatgpt-slot"],
    ["voice-playback-preference", "playback-slot"],
    ["submit-mode-selector", "submit-slot"],
    ["auto-submit-preference", "submit-slot"],
    ["allow-interruptions-preference", "interrupt-slot"],
  ]) {
    const node = document.getElementById(id);
    if (!node) continue;
    const marker = document.createComment(id);
    node.before(marker);
    root.querySelector("#" + slot)!.append(node);
    restore.push(() => marker.replaceWith(node));
  }
  return () => {
    restore.forEach((putBack) => putBack());
    unmountFrom(root);
    root.remove();
  };
}
