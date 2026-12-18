import { audioSource, isPiNativeSpeechSource } from "./PiNativeAudioGuard";
import { piAutoRead } from "../chatbots/pi/PiAutoRead";

// Pi can replace the player we primed at pickup. On iPhone the new one
// buffers but rejects play() until another tap, including the tap to hang up.
// Keep one empty player with the original gesture for this call only.
export class SafariPiReply {
  private readonly player = new Audio();
  private turn?: AbortController;
  private host?: HTMLAudioElement;
  private waiting = false;
  private playingReply = false;

  constructor(
    private eligible: (host: HTMLAudioElement) => boolean,
    private report: (event: string, source: string) => void,
    private reset: () => void,
  ) {
    void this.player.play().catch(() => {});
    this.player.pause();
  }

  sent() {
    this.stop();
    this.waiting = true;
  }

  get output() {
    return this.playingReply ? this.player : null;
  }

  detached(host: HTMLAudioElement) {
    if (this.host === host) this.stop();
  }

  stop() {
    this.waiting = false;
    this.turn?.abort();
    this.turn = undefined;
    this.host = undefined;
    if (!this.playingReply) return;
    this.playingReply = false;
    this.player.pause();
    this.player.removeAttribute("src");
    this.player.load();
    this.reset();
  }

  // Only a new native source after a spoken send is a candidate. Never
  // restart an earlier reply, a muted player or an intentional pause.
  loading(host: HTMLAudioElement) {
    if (!this.waiting) {
      this.stop();
      return false;
    }
    this.waiting = false;
    const source = audioSource(host);
    if (!isPiNativeSpeechSource(source) || !piAutoRead.isAudioOutputEnabled()) return false;
    this.host = host;
    const turn = this.turn = new AbortController();
    const options = { signal: turn.signal, once: true };
    const valid = () => !turn.signal.aborted && this.eligible(host) && host.isConnected &&
      host.paused && !host.ended && !host.muted && host.volume > 0 && !host.currentTime &&
      source === audioSource(host) && piAutoRead.isAudioOutputEnabled();
    const cancel = () => { if (!this.playingReply) turn.abort(); };
    for (const event of ["play", "pause", "ended", "error", "emptied"]) {
      host.addEventListener(event, cancel, options);
    }
    // A replacement may stop at HAVE_METADATA until play is requested.
    // Waiting for canplay here left redial silent on iPhone.
    host.addEventListener("loadedmetadata", async () => {
      if (!valid()) return;
      try {
        await host.play();
      } catch (error) {
        if ((error as Error)?.name !== "NotAllowedError" || !valid()) return;
        this.transfer(host, source, turn.signal);
      }
    }, options);
    return true;
  }

  private transfer(host: HTMLAudioElement, source: string, signal: AbortSignal) {
    this.playingReply = true;
    suppressDeferredPlay(host, source);
    const player = this.player;
    const syncVolume = () => {
      player.muted = host.muted;
      player.volume = host.volume;
    };
    syncVolume();
    host.addEventListener("volumechange", syncVolume, { signal });
    // Pi uses a second player for the user's Read Aloud button.
    document.addEventListener("play", e => {
      if ((e.target !== host || host.controls) && e.target instanceof window.HTMLAudioElement &&
          isPiNativeSpeechSource(audioSource(e.target))) this.stop();
    }, { capture: true, signal });
    for (const event of ["playing", "waiting", "pause", "ended"]) {
      player.addEventListener(event, () => {
        if (event === "pause" && player.ended) return;
        this.report(event, source);
        if (event === "ended" && !signal.aborted) this.stop();
      }, { signal });
    }
    const fail = () => {
      if (signal.aborted) return;
      allowPiReplay(host);
      this.stop();
    };
    player.addEventListener("error", fail, { signal });
    player.src = source;
    player.playbackRate = host.playbackRate;
    void player.play().catch(error => {
      // Pausing to listen for an interruption can cancel a pending play.
      if (error?.name !== "AbortError" || !player.paused) fail();
    });
  }
}

// Pi retries a blocked play on the next tap. The retry can arrive even
// after hang-up. Guard this load only. A fresh load or replay belongs to Pi.
const suppressed = new WeakSet<Event>();
const guards = new WeakMap<HTMLAudioElement, AbortController>();

export function allowPiReplay(host: HTMLAudioElement) {
  guards.get(host)?.abort();
  guards.delete(host);
}

function suppressDeferredPlay(host: HTMLAudioElement, source: string) {
  allowPiReplay(host);
  const guard = new AbortController();
  guards.set(host, guard);
  const options = { signal: guard.signal, capture: true };
  // A paused WebKit request can still stall or fail seconds later. If
  // forwarded, the retry machine reloads it and plays it after hang-up.
  let retryPaused = false;
  for (const event of ["play", "playing", "waiting", "pause", "stalled", "error"]) {
    host.addEventListener(event, e => {
      if (source !== audioSource(host) || host.controls || (retryPaused && event === "play")) {
        return allowPiReplay(host);
      }
      suppressed.add(e);
      if (event === "play") host.pause();
      if (event === "pause") retryPaused = true;
    }, options);
  }
  host.addEventListener("loadstart", () => allowPiReplay(host), options);
}

export function isDeferredRetry(event: Event): boolean {
  return suppressed.has(event);
}
