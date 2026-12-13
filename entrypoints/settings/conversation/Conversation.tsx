import { useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import { ChevronRight, ChevronDown, Mic, Square } from "lucide";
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

function Conversation() {
  const [host, setHost] = useState<VoiceHostId>(() => resolveInitialHost());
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
      if (e.key !== "Escape") return;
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
    const privacy = document.getElementById("privacy-link");
    privacy?.addEventListener("click", stop);
    document.addEventListener("visibilitychange", visibility);
    document.addEventListener("keydown", escape);
    window.addEventListener("pagehide", stop);
    void getStoredValue("conversationPause", "natural").then((value) => {
      if (mounted && !latestChoice.current) setPause(resolvePause(value));
    });
    return () => {
      mounted = false;
      fields.forEach((node) => node?.removeEventListener("input", sync));
      privacy?.removeEventListener("click", stop);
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
    refresh();
    const auth = deps.onAuthChange?.(refresh);
    const voice = deps.onVoiceChange?.(refresh);
    return () => {
      generation.current++;
      auth?.();
      voice?.();
    };
  }, [host]);

  const choices = useMemo(() => gallery(model), [model]);
  const saved = choices.findIndex((v) => v.id === model?.currentId);
  const start =
    choices.length > 5
      ? ((saved < 0 ? 0 : saved - 2) + offset) % choices.length
      : 0;
  const ordered = choices.slice(start).concat(choices.slice(0, start));
  const sample = candidate ?? choices[saved];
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
    setRunning(true);
    player.play(voice ?? t("conversationSample"), () => setRunning(false));
  }

  async function saveVoice(voice: Voice) {
    const request = generation.current;
    stop();
    setSaving(true);
    try {
      await deps.setVoice(voice, host);
      if (generation.current === request && model) {
        setModel({
          ...model,
          currentId: voice.id,
          stagedCurrent: voice,
          unavailable: false,
          currentUnavailable: false,
        });
        setCandidate(undefined);
      }
    } catch {
      if (generation.current === request) setNotice(t("voicesSaveFailed"));
    } finally {
      if (generation.current === request) setSaving(false);
    }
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
    player.play(t("conversationFirst"), () => {
      timer.current = window.setTimeout(() => {
        setBeat("last");
        player.play(t("conversationLast"), () => {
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
    closeMic.current = practice(
      wait,
      interrupt,
      (state) => {
        if (state === "speaking" || state === "finished") player.stop();
        setStatus(state);
      },
      (done) => player.play(sample ?? t("conversationReply"), done),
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
        ) : (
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
        )}
      </section>
      <section class="controls">
        <div class="conversation-header">
          <h1>{t("conversationHeading")}</h1>
          <label class="assistant-picker">
            <select
              aria-label={t("conversationHost")}
              value={host}
              onChange={(event) => {
                const id = event.currentTarget.value as VoiceHostId;
                setHost(id);
                rememberVoiceHost(id);
              }}
            >
              {VOICE_HOSTS.map((h) => (
                <option value={h.id}>{h.label}</option>
              ))}
            </select>
            <Icon icon={ChevronDown} />
          </label>
        </div>
        <div class="studio-row voice-choice">
          <button
            onClick={() =>
              document
                .querySelector<HTMLButtonElement>(
                  '.tab-button[data-tab="voices"]',
                )
                ?.click()
            }
          >
            {t("conversationVoice")}
            {!pending && <strong>{label}</strong>}
            <Icon icon={ChevronRight} />
          </button>
          {pending && (
            <button
              class="apply-voice"
              aria-describedby={
                showAllowance ? "conversation-hd-note" : undefined
              }
              disabled={saving}
              onClick={() => void saveVoice(candidate)}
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
        {model && !deps.isAuthenticated() && (candidate || choices[saved]) && (
          <p class="voice-note">{t("signInForTTS")}</p>
        )}
        <div id="playback-slot" />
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
export function openConversation() {
  const panel = document.getElementById("tab-general")!;
  const root = document.createElement("div");
  root.className = "conversation-layout";
  panel.prepend(root);
  mountInto(root, <Conversation />);
  const restore: Array<() => void> = [];
  for (const [id, slot] of [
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
