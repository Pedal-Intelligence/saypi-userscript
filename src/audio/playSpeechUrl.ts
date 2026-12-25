import EventBus from "../events/EventBus.js";
import OffscreenAudioBridge from "./OffscreenAudioBridge.js";
import type { AudioProgressDetail, ForwardedAudioEvent } from "./remotePlayback";
import { isSpeechUrl } from "./speechUrl";

export type SpeechPlaybackState = "loading" | "playing" | "paused";

/**
 * How it finished. `stopped` covers anything else in this page that stops the
 * player, as well as `stop()`. `replaced` means that this page or another tab
 * loaded something else into the player. `lost` means that the browser closed the
 * player, which can come to light only when we try to resume.
 */
export type SpeechPlaybackOutcome = "ended" | "stopped" | "replaced" | "lost" | "failed";

export interface SpeechPlayback {
  /** Always resolves, never rejects. */
  readonly finished: Promise<SpeechPlaybackOutcome>;
  pause(): Promise<void>;
  resume(): Promise<void>;
  /** For this playback only. The saved preference stays as it is. */
  setSpeed(rate: number): Promise<void>;
  stop(): Promise<void>;
}

export interface SpeechPlaybackOptions {
  onStateChange?: (state: SpeechPlaybackState) => void;
  /** Once per second of speech. The duration is known once it has all arrived. */
  onProgress?: (progress: { seconds: number; duration?: number }) => void;
  /** Instead of the speed chosen in Settings. */
  speed?: number;
}

export class SpeechPlaybackUnavailableError extends Error {
  readonly name = "SpeechPlaybackUnavailableError";
  constructor() {
    super("This browser can only play speech inside the page");
  }
}

const STATE_BY_EVENT: Partial<Record<ForwardedAudioEvent, SpeechPlaybackState>> = {
  waiting: "loading",
  playing: "playing",
  pause: "paused",
};

/**
 * Play a speech URL from our API on any site, whatever the site's CSP.
 *
 * It plays in the offscreen document (Chrome/Edge) or the background page
 * (Firefox) at the user's chosen volume and speed, and stops when the page goes
 * away. The player is shared: there is one for all tabs, and the latest load wins.
 *
 * Not for replies on the chat sites: use `audio:load` or `audio:preview` on the
 * EventBus, so that the conversation knows the assistant is speaking. AudioModule
 * ignores the player's events while it plays something from here.
 *
 * @throws TypeError if the URL isn't speech from our API
 * @throws SpeechPlaybackUnavailableError in browsers with no player outside the page
 */
export async function playSpeechUrl(
  url: string,
  { onStateChange = () => {}, onProgress = () => {}, speed }: SpeechPlaybackOptions = {}
): Promise<SpeechPlayback> {
  if (!isSpeechUrl(url)) throw new TypeError("Not a Say, Pi speech URL");
  const bridge = OffscreenAudioBridge.getInstance();
  if (!(await bridge.initialize())) throw new SpeechPlaybackUnavailableError();

  const href = new URL(url).href;
  const cleanups: (() => void)[] = [];
  let live = true;
  let finish!: (outcome: SpeechPlaybackOutcome) => void;
  const finished = new Promise<SpeechPlaybackOutcome>(resolve => {
    finish = outcome => {
      if (!live) return;
      live = false;
      cleanups.forEach(cleanup => cleanup());
      resolve(outcome);
    };
  });
  const listen = (event: string, handler: (detail?: any) => void) => {
    EventBus.on(event, handler);
    cleanups.push(() => EventBus.off(event, handler));
  };

  const loaded = bridge.loadAudio(url, true, { standalone: true, playbackRate: speed });
  // From here on, a load by anyone else in this page takes the player away.
  listen("audio:offscreen:loadrequested", () => finish("replaced"));

  // Until our own source starts to load, events belong to whatever played before.
  let ours = false;
  listen("audio:offscreen:loadstart", detail => {
    ours ||= detail?.source === href;
    if (ours) onStateChange("loading");
  });
  for (const [event, state] of Object.entries(STATE_BY_EVENT)) {
    listen(`audio:offscreen:${event}`, () => { if (ours) onStateChange(state); });
  }
  listen("audio:offscreen:progress", (detail: AudioProgressDetail) => {
    if (detail.source === href) onProgress({ seconds: detail.currentTime, duration: detail.duration });
  });
  listen("audio:offscreen:emptied", () => { if (ours) finish("stopped"); });
  listen("audio:offscreen:ended", detail => {
    if (ours || detail?.source === href) finish(detail?.displaced ? "replaced" : detail?.lost ? "lost" : "ended");
  });
  listen("audio:offscreen:lost", () => finish("lost"));
  listen("audio:offscreen:error", detail => {
    if (ours || detail?.source === href) finish("failed");
  });

  const stop = async () => {
    if (!live) return;
    finish("stopped");
    await bridge.stopAudio();
  };
  // The background page notices a page leaving by itself. The offscreen document
  // doesn't, and would talk on.
  const onPageHide = () => void stop();
  window.addEventListener("pagehide", onPageHide);
  cleanups.push(() => window.removeEventListener("pagehide", onPageHide));

  if (!(await loaded)) finish("failed");

  return {
    finished,
    pause: async () => { if (live) await bridge.pauseAudio(); },
    resume: async () => { if (live) await bridge.resumeAudio(); },
    setSpeed: async rate => { if (live) await bridge.setPlaybackRate(rate); },
    stop,
  };
}
