import { logger } from "../LoggingModule.js";
import { applyTtsPlaybackSettings, loadTtsSource } from "../audio/ttsPlayback";
import {
  audioEventMessage,
  computeAudioPreemption,
  createProgressReporter,
  displacedMessage,
  FORWARDED_AUDIO_EVENTS,
  isAudioRequestFromOwner,
  lostMessage,
  type AudioEventMessage,
  type ForwardedAudioEvent,
} from "../audio/remotePlayback";
import { isSpeechUrl } from "../audio/speechUrl";

const ORIGIN = "background-page";

export interface BackgroundAudioResult {
  success: boolean;
  /** The request came from a tab that no longer owns playback. */
  ignored?: boolean;
  error?: string;
}

/**
 * Plays speech in Firefox's background page.
 *
 * Firefox has no offscreen documents, and Claude's CSP stops its page loading
 * audio from our API. Firefox's MV2 background page is a real document outside
 * that CSP, and Gecko lets extension background pages play sound without a click
 * (`media.autoplay.allow-extension-background-pages`, on by default). It answers
 * the same AUDIO_* requests as `src/offscreen/audio_handler.ts` and reports the
 * same events, so the page side doesn't know which one it is talking to.
 *
 * One element serves every tab: the latest tab to load takes over, as in Chrome.
 */
export class BackgroundAudioPlayer {
  private audio: HTMLAudioElement | null = null;
  private ownerTabId: number | null = null;
  private readonly progress = createProgressReporter(message => this.deliver(message.targetTabId, message));

  constructor(
    private readonly deliver: (tabId: number, message: AudioEventMessage) => void,
    private readonly accepts: (url: unknown) => url is string = isSpeechUrl
  ) {}

  handle(message: any, tabId: number): BackgroundAudioResult {
    if (message?.type === "AUDIO_LOAD_REQUEST") return this.load(message, tabId);

    const resuming = message?.type === "AUDIO_PLAY_REQUEST" || message?.type === "AUDIO_RESUME_REQUEST";
    const owns = isAudioRequestFromOwner(tabId, this.ownerTabId);
    // Nothing to resume, e.g. after a stop.
    if (resuming && !(owns && this.isLoaded())) this.deliver(tabId, lostMessage(tabId, ORIGIN));
    if (!owns) return { success: true, ignored: true };
    switch (message?.type) {
      case "AUDIO_PLAY_REQUEST":
      case "AUDIO_RESUME_REQUEST":
        if (this.isLoaded()) this.play();
        return { success: true };
      case "AUDIO_PAUSE_REQUEST":
        this.audio?.pause();
        return { success: true };
      case "AUDIO_SPEED_REQUEST":
        if (this.isLoaded()) applyTtsPlaybackSettings(this.audio!, { playbackRate: message.playbackRate });
        return { success: true };
      case "AUDIO_STOP_REQUEST":
        this.unload();
        return { success: true };
      default:
        return { success: false, error: "Unknown audio request" };
    }
  }

  /** The tab closed, crashed or left the page. Nobody is left to press pause. */
  releaseTab(tabId: number): void {
    if (this.ownerTabId !== tabId) return;
    // Disown first: the page is gone, so the events from unloading have no reader.
    this.ownerTabId = null;
    this.unload();
  }

  private load(message: any, tabId: number): BackgroundAudioResult {
    const { url } = message;
    if (!this.accepts(url)) {
      logger.warn("[BackgroundAudioPlayer] Refused a URL that isn't Say, Pi speech");
      return { success: false, error: "Not a Say, Pi speech URL" };
    }

    const preemption = computeAudioPreemption(this.ownerTabId, tabId, this.isLoaded() && !this.audio!.ended);
    if (preemption) {
      // The displaced tab would otherwise believe it is still speaking (#452).
      this.deliver(preemption.targetTabId, displacedMessage(this.audio!.src, preemption.targetTabId, ORIGIN));
    }
    // Giving a loaded element a new source fires "emptied", and a page whose last
    // reply ended waits for that before it notices the next one. An unloaded
    // element (another tab took over and closed, say) fires nothing, so tell it.
    if (!this.isLoaded()) this.deliver(tabId, audioEventMessage("emptied", "", tabId, ORIGIN));

    this.ownerTabId = tabId;
    this.progress.reset(message.reportProgress);
    const audio = this.element();
    loadTtsSource(audio, url, { volume: message.volume, playbackRate: message.playbackRate });
    if (message.autoPlay !== false) this.play();
    else audio.load();
    return { success: true };
  }

  private play(): void {
    this.audio?.play()?.catch((error: Error) => {
      // A pause or a new source interrupts play(), and a broken source reports
      // its own "error" event. Being refused permission reports nothing else.
      if (error?.name === "NotAllowedError") this.report("error");
    });
  }

  private unload(): void {
    if (!this.isLoaded()) return;
    this.audio!.pause();
    // Unlike src = "", this drops the connection without raising an error event.
    this.audio!.removeAttribute("src");
    this.audio!.load();
  }

  private isLoaded(): boolean {
    return !!this.audio?.hasAttribute("src");
  }

  private element(): HTMLAudioElement {
    if (!this.audio) {
      this.audio = document.createElement("audio");
      for (const event of FORWARDED_AUDIO_EVENTS) {
        this.audio.addEventListener(event, () => this.report(event));
      }
      this.audio.addEventListener("timeupdate", () => this.progress.update(this.audio!, this.ownerTabId, ORIGIN));
    }
    return this.audio;
  }

  private report(event: ForwardedAudioEvent): void {
    if (this.ownerTabId === null) return;
    this.deliver(this.ownerTabId, audioEventMessage(event, this.audio!.currentSrc, this.ownerTabId, ORIGIN));
  }
}
