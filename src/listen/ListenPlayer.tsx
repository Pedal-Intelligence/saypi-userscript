import type { TargetedEvent, TargetedMouseEvent } from "preact";
import { config } from "../ConfigModule";
import getMessage from "../i18n";
import { TTS_PLAYBACK_RATES } from "../tts/playbackRate";
import type { ListenProblem } from "./contract";

export type PlayerView =
  /** Asks before reading the page. */
  | { kind: "offer"; minutes: number }
  /** `waiting`: for the microphone to be free. */
  | { kind: "loading"; slow: boolean; elapsed: number; total: number }
  | { kind: "playing" | "paused" | "waiting" | "stopped" | "finished"; elapsed: number; total: number }
  | { kind: "problem"; problem: ListenProblem };

export interface PlayerActions {
  play(): void;
  pause(): void;
  stop(): void;
  setSpeed(speed: number): void;
  close(): void;
}

function problemMessage(problem: ListenProblem) {
  switch (problem) {
    case "nothingToRead": return getMessage("listenNothing");
    case "noEverydayVoice": return getMessage("listenNoVoice");
    // The same words as in a chat, with a link to follow.
    case "outOfCredit": return getMessage("voicePaused");
    default: return getMessage("listenFailed");
  }
}

function status(view: PlayerView): string {
  switch (view.kind) {
    case "offer": return getMessage("listenOffer", view.minutes.toLocaleString());
    case "loading": return view.slow ? getMessage("listenLoading") : "";
    case "waiting": return getMessage("listenWaiting");
    case "finished": return getMessage("listenFinished");
    case "problem": return problemMessage(view.problem);
    // The buttons say it. Announcing it too would talk over the voice.
    default: return "";
  }
}

export function clock(seconds: number): string {
  const whole = Math.round(seconds);
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, "0")}`;
}

/** For a control that costs the user something, or silences it: only they may use it, not the page. */
const byUser = (act: () => void) => (event: TargetedMouseEvent<HTMLButtonElement>) => {
  if (event.isTrusted && event.button === 0) act();
};
// Keep the page's focus and selection where they are.
const keepFocus = (event: Event) => event.preventDefault();

/** What is being read is never shown: this is the page's own DOM, and its scripts can read it. */
export function ListenPlayer({ view, speed, cappedMinutes, actions }: {
  view: PlayerView;
  speed: number;
  /** Set if the text was too long to read in one go. */
  cappedMinutes?: number;
  actions: PlayerActions;
}) {
  const { kind } = view;
  const active = kind === "loading" || kind === "playing";
  const canPlay = kind !== "problem" || view.problem !== "nothingToRead";
  const problem = kind === "problem";
  const time = "elapsed" in view && `${clock(view.elapsed)} / ${clock(view.total)}`;
  const said = status(view);
  return (
    <>
      <div class="saypi-listen-title">{getMessage("listenTitle")}</div>
      <div key={problem ? "alert" : "status"} class="saypi-listen-status" role={problem ? "alert" : "status"} aria-atomic="true">
        {said}
        {problem && view.problem === "outOfCredit" && <>
          {" "}<a href={`${config.authServerUrl}/app/dashboard`} target="_blank" rel="noopener noreferrer">{getMessage("addCredits")}</a>
        </>}
      </div>
      {cappedMinutes !== undefined && !problem &&
        <p class="saypi-listen-note">{getMessage("listenCapped", cappedMinutes.toLocaleString())}</p>}
      {"elapsed" in view && (
        <div class="saypi-listen-progress">
          <progress max={view.total} value={view.elapsed} aria-label={getMessage("listenProgress")} aria-valuetext={time || undefined} />
          <span dir="ltr" aria-hidden="true">{time}</span>
        </div>
      )}
      <div class="saypi-listen-controls">
        {canPlay && (
          <button key="play" type="button" class="saypi-listen-primary" onMouseDown={keepFocus} onClick={byUser(active ? actions.pause : actions.play)}>
            {getMessage(active ? "listenPause" : problem ? "voiceEditRetry" : "listenPlay")}
          </button>
        )}
        {(active || kind === "paused" || kind === "waiting") &&
          <button key="stop" type="button" onMouseDown={keepFocus} onClick={byUser(actions.stop)}>{getMessage("voicesStopPlayback")}</button>}
        {canPlay && (
          <select key="speed" aria-label={getMessage("ttsPlaybackRateLabel")} title={getMessage("ttsPlaybackRateLabel")} value={String(speed)}
            onChange={(event: TargetedEvent<HTMLSelectElement>) => { if (event.isTrusted) actions.setSpeed(Number(event.currentTarget.value)); }}>
            {TTS_PLAYBACK_RATES.map(rate => <option key={rate} value={String(rate)}>{rate.toLocaleString()}×</option>)}
          </select>
        )}
        <button key="close" type="button" onMouseDown={keepFocus} onClick={byUser(actions.close)}>{getMessage("dismissNotice")}</button>
      </div>
    </>
  );
}
