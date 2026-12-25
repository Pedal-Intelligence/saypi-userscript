import { createElement } from "preact";
import { createActor, fromPromise, type SnapshotFrom } from "xstate";
import { playSpeechUrl, type SpeechPlayback } from "../audio/playSpeechUrl";
import { askToSignIn, isSignedIn } from "../auth/signedIn";
import getMessage from "../i18n";
import { logger } from "../LoggingModule.js";
import { UserPreferenceModule } from "../prefs/PreferenceModule";
import { listenMachine, listenProgress } from "../state-machines/ListenMachine";
import { resolveTtsPlaybackRate } from "../tts/playbackRate";
import { mountInto, unmountFrom } from "../ui/preact/mount";
import { createPanelHost, isEscape, swallow } from "../voice-edit/panelHost";
import { focusedElement } from "../voice-edit/selection";
import { LISTEN, LISTEN_SPEED_KEY, MAX_LISTEN_TEXT, type ListenMessage } from "./contract";
import { ListenPlayer, type PlayerActions, type PlayerView } from "./ListenPlayer";
import { watchMicrophone } from "./micWatch";
import { articleReading, selectedReading, type Reading } from "./readableText";
import { estimateSeconds, segment } from "./segments";
import { createSpeechSource } from "./speech";

export interface ListenHost {
  /** This page is in a call, or a reply is on its way. */
  isBusy?(): boolean;
  /** Tells us when that begins. */
  onBusy?(listener: () => void): () => void;
}

type Snapshot = SnapshotFrom<typeof listenMachine>;
interface Session {
  /** What it reads, to tell a new request from the same one again. Undefined if there was nothing. */
  text?: string;
  focus(): void;
  close(): void;
}

let session: Session | undefined;

const toMinutes = (seconds: number, speed: number) => Math.max(1, Math.round(seconds / speed / 60));

function viewOf(snapshot: Snapshot): PlayerView {
  const { context } = snapshot;
  const progress = listenProgress(context);
  if (snapshot.matches("offering")) return { kind: "offer", minutes: toMinutes(progress.total, context.speed) };
  if (snapshot.matches("failed")) return { kind: "problem", problem: context.problem ?? "failed" };
  if (snapshot.matches("stopped")) return { kind: context.finished ? "finished" : "stopped", ...progress };
  if (snapshot.matches("paused")) return { kind: context.waiting ? "waiting" : "paused", ...progress };
  const audible = snapshot.matches({ running: "audible" }) || snapshot.matches({ running: "settling" });
  return audible ? { kind: "playing", ...progress } : { kind: "loading", slow: context.slow, ...progress };
}

/** The player's place on the page. Unlike a voice edit, it can be up for minutes, so it leaves the page's keys alone. */
function createPlayer(close: () => void) {
  const before = focusedElement();
  const host = createPanelHost("saypi-listen", undefined, null, close, { follow: true });
  const { element } = host;
  element.setAttribute("aria-label", getMessage("listenTitle"));
  element.addEventListener("keydown", event => {
    if (!isEscape(event)) return;
    swallow(event);
    close();
  });
  const focus = () => element.querySelector("button")?.focus();
  return {
    focus,
    show(props: Parameters<typeof ListenPlayer>[0]) {
      const focused = element.contains(focusedElement());
      mountInto(element, createElement(ListenPlayer, props));
      host.place();
      // Pressing a button from the keyboard can remove it.
      if (focused && !element.contains(focusedElement())) focus();
    },
    remove() {
      const focused = element.contains(focusedElement());
      unmountFrom(element);
      host.remove();
      if (focused && before instanceof HTMLElement && before.isConnected) before.focus({ preventScroll: true });
    },
  };
}

function showNothingToRead(): Session {
  const close = () => {
    player.remove();
    if (session === hint) session = undefined;
  };
  const player = createPlayer(close);
  const none = () => {};
  player.show({ view: { kind: "problem", problem: "nothingToRead" }, speed: 1, actions: { play: none, pause: none, stop: none, setSpeed: none, close } });
  const hint: Session = { focus: player.focus, close };
  return hint;
}

function startSession(text: string, { paragraphs, lang }: Reading, speed: number, offer: boolean, host: ListenHost): Session {
  const { segments, capped } = segment(paragraphs, lang, MAX_LISTEN_TEXT);
  const estimates = segments.map(estimateSeconds);
  const speech = createSpeechSource(segments, lang);
  let playback: Promise<SpeechPlayback> | undefined;
  let stopWatching: Array<() => void> = [];

  const control = (act: (playing: SpeechPlayback) => Promise<void>) =>
    void playback?.then(act).catch(error => logger.debug("[Listen] The player didn't answer", error));

  const actor = createActor(listenMachine.provide({
    actors: { prepare: fromPromise(({ input }) => speech.prepare(input)) },
    actions: {
      watchMic: () => {
        const busy = () => actor.send({ type: "micOpen" });
        // Let the machine start first.
        if (host.isBusy?.()) queueMicrotask(busy);
        const stopFollowing = host.onBusy?.(busy);
        stopWatching = [
          ...stopFollowing ? [stopFollowing] : [],
          watchMicrophone(micOpen => actor.send({ type: micOpen ? "micOpen" : "micClear" })),
        ];
      },
      unwatchMic: () => stopWatching.splice(0).forEach(stop => stop()),
      startPlayback: ({ context }, { url, speed }) => {
        const { index } = context;
        const mine = playback = playSpeechUrl(url, {
          speed,
          onStateChange: state => { if (playback === mine) actor.send({ type: "heard", state }); },
          onProgress: progress => { if (playback === mine) actor.send({ type: "progress", ...progress }); },
        });
        void mine.then(({ finished }) => finished, error => {
          logger.warn("[Listen] Could not play", error);
          return "failed" as const;
        }).then(outcome => {
          if (outcome !== "ended") speech.forget(index);
          if (playback === mine) actor.send({ type: "over", outcome });
        });
      },
      resumePlayback: () => control(playing => playing.resume()),
      pausePlayback: () => control(playing => playing.pause()),
      stopPlayback: () => {
        control(playing => playing.stop());
        playback = undefined;
      },
      applySpeed: (_, speed) => {
        control(playing => playing.setSpeed(speed));
        void chrome.storage.local.set({ [LISTEN_SPEED_KEY]: speed }).catch(() => {});
      },
      // A problem now is reported if it is still there when we need the segment.
      prepareNext: (_, index) => void speech.prepare(index).catch(() => {}),
      askToSignIn: () => void askToSignIn(),
    },
  }), { input: { estimates, speed, offer } });

  const close = () => actor.send({ type: "close" });
  const actions: PlayerActions = {
    play: () => actor.send({ type: "play" }),
    pause: () => actor.send({ type: "pause" }),
    stop: () => actor.send({ type: "stop" }),
    setSpeed: speed => actor.send({ type: "speed", speed }),
    close,
  };
  const player = createPlayer(close);
  // Leaving the page stops the speech by itself. A page restored later would show a player with none.
  window.addEventListener("pagehide", close);

  let shown = "";
  actor.subscribe(snapshot => {
    if (snapshot.status !== "active") {
      if (session === current) session = undefined;
      window.removeEventListener("pagehide", close);
      player.remove();
      return;
    }
    const view = viewOf(snapshot);
    const { speed } = snapshot.context;
    const next = JSON.stringify({ view, speed });
    if (next === shown) return;
    shown = next;
    const total = estimates.reduce((sum, seconds) => sum + seconds, 0);
    player.show({ view, speed, actions, ...(capped && { cappedMinutes: toMinutes(total, speed) }) });
  });

  const current: Session = { text, focus: player.focus, close };
  actor.start();
  // It asked a question, and the keys were just used to get here.
  if (offer) player.focus();
  return current;
}

async function speedToStartAt(): Promise<number> {
  const { [LISTEN_SPEED_KEY]: chosen } = await chrome.storage.local.get(LISTEN_SPEED_KEY);
  return resolveTtsPlaybackRate(chosen ?? UserPreferenceModule.getInstance().getCachedTtsPlaybackRate());
}

/**
 * Carries out the worker's `listen` on this page: read out the selected text or,
 * if the shortcut was used with nothing selected, offer to read the page's main
 * text. The shortcut and the context menu are browser features that only the
 * user can operate, and the page cannot send us extension messages, so it cannot
 * spend the user's allowance or have its text sent anywhere.
 */
export function bindListen(host: ListenHost = {}): () => void {
  let request = 0;

  async function begin({ fromMenu, selection }: ListenMessage) {
    const selected = selectedReading(selection);
    // The shortcut is also the way to reach the player from the keyboard.
    if (session?.text && !selected && !fromMenu) return session.focus();
    // One character too many is enough to know that it is too long.
    const found = selected ?? (fromMenu ? undefined : articleReading(MAX_LISTEN_TEXT + 1));
    const text = found?.paragraphs.join("\n");
    if (session && text !== undefined && text === session.text) return session.focus();

    const turn = ++request;
    if (!found || !text) {
      session?.close();
      session = showNothingToRead();
      return;
    }
    const signedIn = await isSignedIn();
    const speed = await speedToStartAt();
    if (turn !== request) return;
    session?.close();
    if (!signedIn) return askToSignIn();
    session = startSession(text, found, speed, !selected, host);
  }

  const listener = (message: any, sender: chrome.runtime.MessageSender, reply: (value: unknown) => void) => {
    // Only the worker: other extension pages in tabs identify themselves.
    if (message?.type !== LISTEN || sender.id !== chrome.runtime.id || sender.tab) return false;
    reply(true);
    void begin(message).catch(error => logger.error("[Listen] Could not start", error));
    return false;
  };
  chrome.runtime.onMessage.addListener(listener);

  return () => {
    request++;
    session?.close();
    chrome.runtime.onMessage.removeListener(listener);
  };
}
