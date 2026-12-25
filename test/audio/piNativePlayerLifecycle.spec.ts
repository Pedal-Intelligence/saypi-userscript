// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import EventBus from "../../src/events/EventBus";
import { audioProviders } from "../../src/tts/SpeechModel";
import { machine as audioRetryMachine } from "../../src/state-machines/AudioRetryMachine";
import { audioOutputMachine } from "../../src/state-machines/AudioOutputMachine";
import { createTestActor, type TestActor } from "../state-machines/support/testActor";
import { isPiNativeSpeechSource } from "../../src/audio/PiNativeAudioGuard";
import { piAutoRead } from "../../src/chatbots/pi/PiAutoRead";
import AudioModule from "../../src/audio/AudioModule.js";

// Keep the real output actor, bus and AudioModule apply/mute methods. The input
// and converter imports otherwise bootstrap unrelated recording/UI singletons.
vi.mock("../../src/state-machines/AudioInputMachine", () => ({ audioInputMachine: {} }));
vi.mock("../../src/state-machines/VoiceConverter", () => ({ voiceConverterMachine: {} }));
vi.mock("../../src/chatbots/ChatbotService", () => ({ ChatbotService: {} }));
vi.mock("../../src/compat/BrowserCompatibilityModule", () => ({ BrowserCompatibilityModule: { getInstance: () => ({ checkTTSCompatibility() {} }) } }));
vi.mock("../../src/audio/OffscreenAudioBridge.js", () => ({ default: {} }));
vi.mock("../../src/prefs/PreferenceModule", () => ({ UserPreferenceModule: { getInstance: () => ({
  getCachedQuietMode: () => false,
  // loadAudio also resolves the voice-playback preferences (#96/#117).
  getCachedTtsVolume: () => 100,
  getCachedTtsPlaybackRate: () => 1,
}) } }));
vi.mock("../../src/tts/SpeechSynthesisModule", () => ({ SpeechSynthesisModule: {} }));
vi.mock("../../src/ConfigModule", () => ({ config: { apiServerUrl: "https://api.saypi.ai" } }));

vi.mock("../../src/chatbots/ChatbotIdentifier", () => ({ ChatbotIdentifier: { isChatbotType: () => true, identifyChatbot: () => "pi" } }));

describe("Pi native player lifecycle", () => {
  let audio: any;
  let actor: TestActor;
  const nativeSource = "https://pi.ai/api/chat/voice?voice=voice4&messageSid=lifecycle";
  const player = (src = nativeSource) => {
    const element = document.createElement("audio");
    if (src) element.src = src;
    element.pause = vi.fn();
    element.load = vi.fn();
    element.play = vi.fn().mockResolvedValue(undefined);
    return element;
  };
  beforeEach(() => {
    EventBus.removeAllListeners();
    document.body.innerHTML = "";
    vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
    actor = createTestActor(audioOutputMachine.provide({ actions: { notifySpeechStart: () => {} } })).start();
    audio = Object.create(AudioModule.prototype);
    Object.assign(audio, { AUDIO_ELEMENT_ID: "saypi-audio-main", audioOutputActor: actor,
      voiceConverter: { send: vi.fn() }, providerIsSayPi: true, useOffscreenAudio: true,
      initializeSlowResponseHandler() {}, registerLifecycleDebug() {},
      offscreenBridge: { stopAudio: vi.fn().mockResolvedValue(undefined) },
    });
    document.body.append(player());
    audio.findAndDecorateAudioElement();
    audio.registerAudioPlaybackEvents(audio.audioElement, actor);
    audio.registerAudioCommands({ send() {} }, actor);
    actor.send({ type: "changeProvider", provider: audioProviders.SayPi });
    audio.listenForAudioElementSwap();
  });
  afterEach(() => {
    audio.swapObserver?.disconnect(); audio.mutationObserver?.disconnect();
    if (audio.onHostAudioPlayback) for (const type of ["loadstart", "play", "playing"])
      document.removeEventListener(type, audio.onHostAudioPlayback, true);
    actor.stop(); EventBus.removeAllListeners(); vi.restoreAllMocks();
  });

  describe("preparing Safari for a delayed reply (#902)", () => {
    let native: HTMLAudioElement;
    afterEach(() => { vi.unstubAllGlobals(); });
    beforeEach(() => {
      vi.spyOn(navigator, "userAgent", "get").mockReturnValue("iPhone Version/26.1 Mobile Safari/604.1");
      vi.stubGlobal("Audio", vi.fn(function () { return player(""); }));
      audio.useOffscreenAudio = false;
      audio.providerIsSayPi = false;
      actor.send({ type: "changeProvider", provider: audioProviders.Pi });
      native = audio.audioElement;
      native.removeAttribute("src");
    });

    it("primes only the empty player without starting speech or blocking later playback", () => {
      vi.mocked(native.play).mockRejectedValue(new DOMException("Paused", "AbortError"));
      EventBus.emit("audio:preparePiReply");
      expect(native.play).toHaveBeenCalledOnce();
      expect(native.pause).toHaveBeenCalledOnce();
      expect(vi.mocked(native.play).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(native.pause).mock.invocationCallOrder[0]);
      // WebKit queues media events even when the user cancels mic access.
      for (const type of ["play", "waiting", "pause"]) native.dispatchEvent(new Event(type));
      expect(actor.state.matches("idle")).toBe(true);
      native.src = nativeSource;
      for (const type of ["loadstart", "loadedmetadata", "playing"]) native.dispatchEvent(new Event(type));
      expect(actor.state.matches({ loaded: "playing" })).toBe(true);
    });

    it.each(["src", "source", "stream", "playing", "another browser", "custom voice", "disconnected", "missing"])(
      "leaves media alone for %s", kind => {
        if (kind === "src") native.src = nativeSource;
        if (kind === "source") native.appendChild(document.createElement("source"));
        if (kind === "stream") Object.defineProperty(native, "srcObject", { value: {} });
        if (kind === "playing") Object.defineProperty(native, "paused", { value: false });
        if (kind === "another browser") vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Chrome Safari");
        if (kind === "custom voice") audio.providerIsSayPi = true;
        if (kind === "disconnected") native.remove();
        if (kind === "missing") audio.audioElement = null;
        EventBus.emit("audio:preparePiReply");
        expect(native.play).not.toHaveBeenCalled();
        expect(native.pause).not.toHaveBeenCalled();
      }
    );

    describe("when Pi replaces its player after a spoken send", () => {
      let reserved: HTMLAudioElement;
      beforeEach(() => {
        reserved = player("");
        audio.audioRetryActor = { send: vi.fn() };
        vi.stubGlobal("Audio", vi.fn(function () { return reserved; }));
        vi.spyOn(piAutoRead, "isAudioOutputEnabled").mockReturnValue(true);
        EventBus.emit("audio:preparePiReply");
        EventBus.emit("session:started");
      });


      const blocked = new DOMException("Tap required", "NotAllowedError");
      function replace(source = nativeSource) {
        const next = player(source);
        Object.defineProperty(next, "currentSrc", { get: () => next.src });
        native.replaceWith(next);
        native = next;
        audio.swapAudioElement(next);
        vi.mocked(next.play).mockRejectedValue(blocked);
        next.dispatchEvent(new Event("loadstart"));
        return next;
      }
      async function ready() {
        native.dispatchEvent(new Event("loadedmetadata"));
        native.dispatchEvent(new Event("canplay"));
        await Promise.resolve();
        await Promise.resolve();
      }

      it("plays the blocked native reply once, follows interruptions and handles the next turn", async () => {
        expect(reserved.play).toHaveBeenCalledOnce();
        expect(reserved.pause).toHaveBeenCalledOnce();
        for (const id of ["one", "two"]) {
          EventBus.emit("session:message-sent");
          const source = nativeSource.replace("lifecycle", id);
          const next = replace(source);
          vi.mocked(reserved.play).mockClear();
          await ready();
          await ready();
          expect(next.play).toHaveBeenCalledOnce();
          expect(reserved.src).toBe(source);
          expect(reserved.play).toHaveBeenCalledOnce();
          expect(actor.state.matches({ loaded: "playing" })).toBe(false);
          reserved.dispatchEvent(new Event("playing"));
          expect(actor.state.matches({ loaded: "playing" })).toBe(true);
          vi.mocked(reserved.pause).mockClear();
          EventBus.emit("audio:output:pause");
          expect(reserved.pause).toHaveBeenCalledOnce();
          reserved.dispatchEvent(new Event("pause"));
          EventBus.emit("audio:output:resume");
          expect(reserved.play).toHaveBeenCalledTimes(2);
          reserved.dispatchEvent(new Event("playing"));
          reserved.dispatchEvent(new Event("ended"));
          expect(actor.state.matches({ loaded: "playing" })).toBe(false);
        }
      });

      it("silences Pi's queued retry on the next tap but allows a deliberate reload", async () => {
        EventBus.emit("session:message-sent");
        const next = replace();
        await ready();
        reserved.dispatchEvent(new Event("playing"));
        EventBus.emit("session:ended");
        expect(reserved.pause).toHaveBeenCalledTimes(2);
        expect(reserved.hasAttribute("src")).toBe(false);
        vi.mocked(next.pause).mockClear();
        next.dispatchEvent(new Event("play"));
        expect(next.pause).toHaveBeenCalledOnce();
        next.dispatchEvent(new Event("loadstart"));
        next.dispatchEvent(new Event("loadedmetadata"));
        next.dispatchEvent(new Event("play"));
        expect(next.pause).toHaveBeenCalledOnce();
      });

      it.each(["while buffering", "after End"])("blocks the pending host retry %s", async when => {
        EventBus.emit("session:message-sent");
        const next = replace();
        let finish!: () => void;
        vi.mocked(reserved.play).mockReturnValueOnce(new Promise<void>(resolve => { finish = resolve; }));
        await ready();
        if (when === "after End") EventBus.emit("session:ended");
        vi.mocked(next.pause).mockClear();
        next.dispatchEvent(new Event("play"));
        expect(next.pause).toHaveBeenCalledOnce();
        next.dispatchEvent(new Event("pause"));
        finish();
        await Promise.resolve();
        expect(reserved.hasAttribute("src")).toBe(when === "while buffering");
      });

      it.each(["during playback", "after hangup"])("does not retry the abandoned host stream %s", async when => {
        EventBus.emit("session:message-sent");
        const next = replace();
        const errors = { send: vi.fn() };
        audio.registerAudioErrorEvents(next, errors);
        await ready();
        reserved.dispatchEvent(new Event("playing"));
        if (when === "after hangup") EventBus.emit("session:ended");
        // Pi's next-touch retry gets paused, then the original stream fails.
        for (const type of ["play", "waiting", "pause"]) next.dispatchEvent(new Event(type));
        Object.defineProperties(next, {
          networkState: { value: 2 }, readyState: { value: 1 }, duration: { value: Infinity },
        });
        vi.mocked(audio.audioRetryActor.send).mockClear();
        next.dispatchEvent(new Event("stalled"));
        next.dispatchEvent(new Event("error"));
        expect(audio.audioRetryActor.send).not.toHaveBeenCalled();
        expect(errors.send).not.toHaveBeenCalled();
        expect(actor.state.matches({ loaded: "playing" })).toBe(when === "during playback");
        next.dispatchEvent(new Event("loadstart"));
        next.dispatchEvent(new Event("error"));
        expect(audio.audioRetryActor.send).toHaveBeenCalledWith(expect.objectContaining({ type: "error" }));
        expect(errors.send).toHaveBeenCalledOnce();
      });

      it.each(["scheduled", "reloading", "late error", "redial"])("cancels a native Safari retry on hangup (%s)", async when => {
        vi.useFakeTimers();
        const retry = createTestActor(audioRetryMachine).start();
        try {
          audio.audioRetryActor = retry;
          EventBus.emit("session:message-sent");
          const next = replace();
          vi.mocked(next.play).mockResolvedValue(undefined);
          await ready();
          next.dispatchEvent(new Event("play"));
          next.dispatchEvent(new Event("waiting"));
          const reload = vi.fn(), resume = vi.fn();
          EventBus.on("audio:reload", reload);
          EventBus.on("audio:output:play", resume);
          if (when === "scheduled" || when === "reloading") next.dispatchEvent(new Event("error"));
          if (when === "reloading") {
            vi.advanceTimersByTime(1500);
            expect(reload).toHaveBeenCalledOnce();
            reload.mockClear();
          }
          EventBus.emit("session:ended");
          if (when === "redial") EventBus.emit("session:started");
          if (when === "late error" || when === "redial") next.dispatchEvent(new Event("error"));
          vi.advanceTimersByTime(2000);
          next.dispatchEvent(new Event("loadedmetadata"));
          expect(reload).not.toHaveBeenCalled();
          expect(resume).not.toHaveBeenCalled();
          // A new player must be able to recover even before its first play.
          if (when === "redial") {
            replace(nativeSource + "2").dispatchEvent(new Event("error"));
          } else {
            next.dispatchEvent(new Event("play"));
            next.dispatchEvent(new Event("error"));
          }
          vi.advanceTimersByTime(1500);
          expect(reload).toHaveBeenCalledOnce();
        } finally {
          retry.stop();
          vi.useRealTimers();
        }
      });

      it("can report a stalled player without trying to recover in the debug callback", () => {
        AudioModule.prototype.registerLifecycleDebug.call(audio);
        expect(() => native.onstalled!.call(native, new Event("stalled"))).not.toThrow();
        expect(audio.audioRetryActor.send).not.toHaveBeenCalled();
      });

      it("recovers once from a replacement stuck at metadata and resets for the next source", async () => {
        EventBus.emit("session:message-sent");
        const next = replace();
        vi.mocked(next.play).mockResolvedValue(undefined);
        Object.defineProperties(next, {
          networkState: { value: 2 }, readyState: { value: 1 }, duration: { value: Infinity },
          paused: { configurable: true, value: false },
        });
        await ready();
        const errors = () => vi.mocked(audio.audioRetryActor.send).mock.calls
          .filter(([event]: [{ type: string }]) => ["error", "stalled"].includes(event.type)).length;
        next.dispatchEvent(new Event("stalled"));
        expect(errors()).toBe(1);
        // The retry loads the same URL and may stall again.
        next.dispatchEvent(new Event("loadstart"));
        next.dispatchEvent(new Event("stalled"));
        expect(errors()).toBe(1);
        next.src = nativeSource + "2";
        next.dispatchEvent(new Event("loadstart"));
        next.dispatchEvent(new Event("stalled"));
        expect(errors()).toBe(2);
        // Don't restart a player that is already speaking or intentionally paused.
        next.src = nativeSource + "3";
        next.dispatchEvent(new Event("loadstart"));
        next.currentTime = 3;
        next.dispatchEvent(new Event("stalled"));
        next.currentTime = 0;
        Object.defineProperty(next, "paused", { value: true });
        next.dispatchEvent(new Event("stalled"));
        expect(errors()).toBe(2);
        next.dispatchEvent(new Event("error"));
        expect(errors()).toBe(3);
      });

      it.each(["pause", "playing", "replacement", "source", "still stalled"])(
        "rechecks pending Safari stall recovery after %s", async change => {
          vi.useFakeTimers();
          const retry = createTestActor(audioRetryMachine).start();
          try {
            audio.audioRetryActor = retry;
            const next = replace();
            Object.defineProperties(next, {
              networkState: { value: 2 }, readyState: { value: 1 }, duration: { value: Infinity },
              paused: { value: false },
            });
            next.dispatchEvent(new Event("play"));
            const reload = vi.fn(), resume = vi.fn();
            EventBus.on("audio:reload", reload);
            EventBus.on("audio:output:play", resume);
            next.dispatchEvent(new Event("stalled"));
            vi.advanceTimersByTime(900);
            if (change === "source") {
              next.src = nativeSource + "2";
              next.dispatchEvent(new Event("loadstart"));
            } else if (change === "replacement") replace(nativeSource + "2");
            else if (change !== "still stalled") next.dispatchEvent(new Event(change));
            vi.advanceTimersByTime(1000);
            next.dispatchEvent(new Event("loadedmetadata"));
            const count = change === "still stalled" ? 1 : 0;
            expect(reload).toHaveBeenCalledTimes(count);
            expect(resume).toHaveBeenCalledTimes(count);
          } finally {
            retry.stop();
            vi.useRealTimers();
          }
        });

      it.each([900, 1600])("does not force-play a replacement %i ms into an error retry", async ms => {
        vi.useFakeTimers();
        const retry = createTestActor(audioRetryMachine).start();
        try {
          audio.audioRetryActor = retry;
          const previous = replace();
          const resume = vi.fn();
          EventBus.on("audio:output:play", resume);
          previous.dispatchEvent(new Event("error"));
          vi.advanceTimersByTime(ms);
          const fresh = replace(nativeSource + "2");
          fresh.dispatchEvent(new Event("loadedmetadata"));
          expect(resume).not.toHaveBeenCalled();
        } finally {
          retry.stop();
          vi.useRealTimers();
        }
      });

      it("honours mute and volume changes and stops on a separate native replay", async () => {
        EventBus.emit("session:message-sent");
        const next = replace();
        await ready();
        reserved.dispatchEvent(new Event("playing"));
        next.muted = true;
        next.dispatchEvent(new Event("volumechange"));
        expect(reserved.muted).toBe(true);
        next.muted = false;
        next.volume = 0;
        next.dispatchEvent(new Event("volumechange"));
        expect(reserved.volume).toBe(0);
        const replay = player(nativeSource);
        document.body.append(replay);
        replay.dispatchEvent(new Event("play"));
        expect(reserved.hasAttribute("src")).toBe(false);
      });

      it.each([false, true])("allows an explicit same-player replay (retry already fired: %s)", async retried => {
        EventBus.emit("session:message-sent");
        const next = replace();
        await ready();
        reserved.dispatchEvent(new Event("playing"));
        reserved.dispatchEvent(new Event("ended"));
        if (retried) {
          next.dispatchEvent(new Event("play"));
          next.dispatchEvent(new Event("pause"));
        }
        vi.mocked(next.pause).mockClear();
        EventBus.emit("saypi:tts:replaying");
        next.dispatchEvent(new Event("play"));
        next.dispatchEvent(new Event("playing"));
        expect(next.pause).not.toHaveBeenCalled();
        expect(actor.state.matches({ loaded: "playing" })).toBe(true);
      });

      it("stops a detached reply after a navigation", async () => {
        EventBus.emit("session:message-sent");
        const next = replace();
        await ready();
        next.remove();
        audio.cleanupAudioElement(next);
        expect(reserved.hasAttribute("src")).toBe(false);
      });

      it("hands control back when even the prepared player refuses playback", async () => {
        EventBus.emit("session:message-sent");
        const next = replace();
        vi.mocked(reserved.play).mockRejectedValueOnce(blocked);
        await ready();
        expect(reserved.hasAttribute("src")).toBe(false);
        next.dispatchEvent(new Event("play"));
        expect(next.pause).not.toHaveBeenCalled();
      });

      it("starts when Safari buffers metadata but never fires canplay after redial", async () => {
        EventBus.emit("session:message-sent");
        const next = replace();
        next.dispatchEvent(new Event("loadedmetadata"));
        next.dispatchEvent(new Event("stalled"));
        await Promise.resolve();
        expect(reserved.src).toBe(nativeSource);
        next.controls = true;
        next.dispatchEvent(new Event("play"));
        expect(reserved.hasAttribute("src")).toBe(false);
      });

      it("ignores Pi loading another reply after switching to a custom voice mid-call", () => {
        audio.applyAudioSelection({ provider: audioProviders.SayPi, voice: null });
        audio.playWhenBuffered = vi.fn().mockResolvedValue(undefined);
        audio.registerOfflineAudioCommands();
        EventBus.emit("audio:load", { url: "https://api.saypi.ai/speak/new/stream?voice_id=shimmer" });
        for (const type of ["loadstart", "loadedmetadata", "playing"]) native.dispatchEvent(new Event(type));
        expect(actor.state.matches({ loaded: "playing" })).toBe(true);
        EventBus.emit("session:message-sent");
        replace();
        expect(actor.state.matches({ loaded: "playing" })).toBe(true);
      });

      it("follows a normal Pi reply with a blocked new player without an intervening emptied event", async () => {
        EventBus.emit("session:message-sent");
        const first = replace();
        vi.mocked(first.play).mockResolvedValue(undefined);
        await ready();
        for (const type of ["play", "playing", "pause", "ended"]) first.dispatchEvent(new Event(type));
        expect(actor.state.matches({ loaded: "paused" })).toBe(true);
        EventBus.emit("session:message-sent");
        const second = replace(nativeSource + "2");
        await ready();
        expect(second.play).toHaveBeenCalledOnce();
        expect(reserved.src).toBe(second.src);
        reserved.dispatchEvent(new Event("playing"));
        expect(actor.state.matches({ loaded: "playing" })).toBe(true);
      });

      it.each(["hangup", "interrupted", "new source", "new turn", "custom", "auto-read off", "detached"])(
        "ignores a late refusal after %s", async kind => {
          EventBus.emit("session:message-sent");
          const next = replace();
          let reject!: (e: DOMException) => void;
          vi.mocked(next.play).mockReturnValue(new Promise<void>((_, fail) => { reject = fail; }));
          await ready();
          expect(next.play).toHaveBeenCalledOnce();
          if (kind === "hangup") EventBus.emit("session:ended");
          if (kind === "interrupted") EventBus.emit("audio:output:pause");
          if (kind === "new source") next.src = nativeSource + "2";
          if (kind === "new turn") EventBus.emit("session:message-sent");
          if (kind === "custom") audio.providerIsSayPi = true;
          if (kind === "auto-read off") vi.mocked(piAutoRead.isAudioOutputEnabled).mockReturnValue(false);
          if (kind === "detached") next.remove();
          reject(blocked);
          await Promise.resolve();
          expect(reserved.hasAttribute("src")).toBe(false);
        }
      );

      it.each(["ordinary host play", "other error", "off", "paused by user", "no send", "ended", "muted", "other media", "skip"])(
        "leaves the host alone for %s", async kind => {
          if (kind !== "no send") EventBus.emit("session:message-sent");
          if (kind === "skip") actor.send({ type: "skipNext" });
          const next = replace(kind === "other media" ? "https://pi.ai/music.mp3" : nativeSource);
          if (kind === "ordinary host play") vi.mocked(next.play).mockResolvedValue(undefined);
          if (kind === "other error") vi.mocked(next.play).mockRejectedValue(new DOMException("Stopped", "AbortError"));
          if (kind === "off") vi.mocked(piAutoRead.isAudioOutputEnabled).mockReturnValue(false);
          if (kind === "paused by user") next.dispatchEvent(new Event("pause"));
          if (kind === "muted") next.muted = true;
          if (kind === "ended") EventBus.emit("session:ended");
          await ready();
          if (kind !== "ordinary host play" && kind !== "other error") expect(next.play).not.toHaveBeenCalled();
          expect(reserved.hasAttribute("src")).toBe(false);
        }
      );
    });

    it("continues pickup when the browser refuses to prepare the player", () => {
      vi.mocked(native.play).mockImplementation(() => { throw new DOMException("Blocked"); });
      expect(() => EventBus.emit("audio:preparePiReply")).not.toThrow();
      expect(native.play).toHaveBeenCalledOnce();
      expect(native.pause).not.toHaveBeenCalled();
    });
  });

  it("ends Pi speech on hangup without silencing other page audio (#841)", () => {
    const native = audio.audioElement;
    const music = player("https://pi.ai/attachments/music.mp3");
    document.body.append(music);
    Object.defineProperty(native, "paused", { value: false });
    Object.defineProperty(music, "paused", { value: false });
    EventBus.emit("session:ended");
    expect(native.pause).not.toHaveBeenCalled();
    EventBus.emit("session:started");
    EventBus.emit("session:ended");
    expect(native.pause).toHaveBeenCalledOnce();
    expect(music.pause).not.toHaveBeenCalled();
    expect(audio.offscreenBridge.stopAudio).not.toHaveBeenCalled();
    expect(actor.state.context.callActive).toBe(false);
  });

  it.each([true, false])("stops a custom Pi reply on hangup (offscreen=%s) (#841)", offscreen => {
    audio.useOffscreenAudio = offscreen;
    audio.offscreenBridge.loadAudio = vi.fn().mockResolvedValue(undefined);
    audio.playWhenBuffered = vi.fn().mockResolvedValue(undefined);
    audio.registerOfflineAudioCommands();
    audio.registerOffscreenAudioEvents(actor);
    const source = "https://api.saypi.ai/speak/new/stream?voice_id=shimmer";
    EventBus.emit("session:started");
    EventBus.emit("audio:load", { url: source });
    const shared = audio.audioElement;
    for (const event of ["loadstart", "loadedmetadata", "playing"]) {
      if (offscreen) EventBus.emit(`audio:offscreen:${event}`, { source });
      else shared.dispatchEvent(new Event(event));
    }
    vi.mocked(shared.pause).mockClear();
    expect(actor.state.matches({ loaded: "playing" })).toBe(true);
    EventBus.emit("session:ended");
    expect(offscreen ? audio.offscreenBridge.stopAudio : shared.pause).toHaveBeenCalledOnce();
    expect(actor.state.context.callActive).toBe(false);
  });

  it("keeps speech that isn't a reply out of the conversation, and hears the next reply", () => {
    audio.offscreenBridge.loadAudio = vi.fn().mockResolvedValue(true);
    audio.registerOfflineAudioCommands();
    audio.registerOffscreenAudioEvents(actor);
    const source = "https://api.saypi.ai/speak/new/stream?voice_id=shimmer";
    const speak = () => {
      for (const event of ["loadstart", "loadedmetadata", "playing"]) EventBus.emit(`audio:offscreen:${event}`, { source });
    };
    EventBus.emit("audio:load", { url: source });
    speak();
    EventBus.emit("audio:offscreen:pause", {});

    EventBus.emit("audio:offscreen:loadrequested", { url: source, standalone: true });
    expect(actor.state.matches("idle"), "the paused reply has lost the player").toBe(true);
    speak();
    expect(actor.state.matches("idle")).toBe(true);
    expect(audio.offscreenBridge.stopAudio, "it isn't skipped as the wrong voice").not.toHaveBeenCalled();
    EventBus.emit("session:ended");
    expect(audio.offscreenBridge.stopAudio).not.toHaveBeenCalled();

    EventBus.emit("audio:offscreen:loadrequested", { url: source, standalone: false });
    speak();
    expect(actor.state.matches({ loaded: "playing" })).toBe(true);
  });

  it.each(["requested", "loading", "ready"])("cancels a %s offscreen reply on hangup and ignores late playback (#841)", phase => {
    audio.offscreenBridge.loadAudio = vi.fn().mockResolvedValue(true);
    audio.registerOfflineAudioCommands();
    audio.registerOffscreenAudioEvents(actor);
    const source = "https://api.saypi.ai/speak/new/stream?voice_id=shimmer";
    EventBus.emit("session:started");
    EventBus.emit("audio:load", { url: source });
    if (phase !== "requested") EventBus.emit("audio:offscreen:loadstart", { source });
    if (phase === "ready") EventBus.emit("audio:offscreen:loadedmetadata", {});
    EventBus.emit("session:ended");
    expect(audio.offscreenBridge.stopAudio).toHaveBeenCalledOnce();
    const speak = () => {
      for (const event of ["loadstart", "loadedmetadata", "playing"]) {
        EventBus.emit(`audio:offscreen:${event}`, { source });
      }
    };
    speak();
    expect(actor.state.matches("idle")).toBe(true);
    EventBus.emit("session:started");
    EventBus.emit("audio:load", { url: source });
    speak();
    expect(actor.state.matches({ loaded: "playing" })).toBe(true);
    EventBus.emit("audio:offscreen:ended", {});
    EventBus.emit("session:ended");
    expect(audio.offscreenBridge.stopAudio).toHaveBeenCalledOnce();
  });

  it("leaves a voice sample alone at hangup (#841)", () => {
    audio.offscreenBridge.loadAudio = vi.fn().mockResolvedValue(true);
    audio.registerOfflineAudioCommands();
    EventBus.emit("audio:load", { url: "https://api.saypi.ai/voices/shimmer/sample" });
    EventBus.emit("session:started");
    EventBus.emit("session:ended");
    expect(audio.offscreenBridge.stopAudio).not.toHaveBeenCalled();
  });

  it.each([true, false])("explicit native return restores a previously muted, paused player (offscreen=%s)", async offscreen => {
    audio.useOffscreenAudio = offscreen;
    audio.applyAudioSelection({ provider: audioProviders.SayPi, voice: null });
    const native = player(); native.muted = true;
    let paused = true;
    Object.defineProperties(native, {
      paused: { get: () => paused }, readyState: { value: 4 },
      currentSrc: { value: nativeSource },
    });
    native.play = vi.fn(async () => { paused = false; native.dispatchEvent(new Event("play")); });
    document.body.append(native);
    await vi.waitFor(() => expect(audio.audioElement).toBe(native));
    vi.spyOn(piAutoRead, "setAudioOutputEnabled").mockResolvedValue(undefined);
    actor.send({ type: "callStarted" });
    actor.send({ type: "skipNext" });
    audio.lastAudioUrl = "https://api.saypi.ai/speak/live/stream?voice_id=shimmer";
    audio.registerOffscreenAudioEvents(actor);

    audio.applyAudioSelection({ provider: audioProviders.Pi, voice: null }, { nativeVoiceRequested: true });
    await vi.waitFor(() => expect(native.play).toHaveBeenCalledTimes(1));
    expect(native.muted).toBe(false); expect(native.paused).toBe(false);
    expect(piAutoRead.setAudioOutputEnabled).toHaveBeenCalledWith(true);
    expect(actor.state.context.skip).toBe(false);
    expect(actor.state.context.callActive).toBe(true);
    expect(actor.state.matches({ loaded: "playing" })).toBe(true);
    vi.mocked(native.pause).mockClear();
    for (const event of ["pause", "emptied", "play"]) EventBus.emit(`audio:offscreen:${event}`, {
      source: "https://api.saypi.ai/speak/live/stream?voice_id=shimmer",
    });
    expect(native.pause).not.toHaveBeenCalled();
    expect(actor.state.matches({ loaded: "playing" })).toBe(true);
  });

  it("restores existing native audio while Firefox is still bound to its custom player", async () => {
    audio.useOffscreenAudio = false;
    audio.playWhenBuffered = vi.fn().mockResolvedValue(undefined);
    audio.registerOfflineAudioCommands();
    audio.applyAudioSelection({ provider: audioProviders.SayPi, voice: null });
    EventBus.emit("audio:load", { url: "https://api.saypi.ai/speak/live/stream?voice_id=shimmer" });
    const shared = audio.audioElement;
    const native = player();
    let paused = false;
    Object.defineProperties(native, { paused: { get: () => paused }, readyState: { value: 4 } });
    native.pause = vi.fn(() => { paused = true; });
    native.play = vi.fn(async () => { paused = false; native.dispatchEvent(new Event("play")); });
    document.body.append(native);
    await vi.waitFor(() => expect(native.pause).toHaveBeenCalled());
    expect(audio.audioElement).toBe(shared);
    vi.spyOn(piAutoRead, "setAudioOutputEnabled").mockResolvedValue(undefined);
    audio.applyAudioSelection({ provider: audioProviders.Pi, voice: null }, { nativeVoiceRequested: true });
    await vi.waitFor(() => expect(audio.audioElement).toBe(native));
    expect(native.paused).toBe(false); expect(native.muted).toBe(false);
    expect(actor.state.matches({ loaded: "playing" })).toBe(true);
  });

  it.each(["audio:load", "audio:reload"])("accepts new offscreen playback after native return via %s", async command => {
    vi.spyOn(piAutoRead, "setAudioOutputEnabled").mockResolvedValue(undefined);
    audio.offscreenBridge.loadAudio = vi.fn().mockResolvedValue(undefined);
    audio.registerOfflineAudioCommands(); audio.registerOffscreenAudioEvents(actor);
    audio.applyAudioSelection({ provider: audioProviders.Pi, voice: null }, { nativeVoiceRequested: true });
    audio.applyAudioSelection({ provider: audioProviders.SayPi, voice: null });
    const source = "https://api.saypi.ai/speak/new/stream?voice_id=shimmer";
    if (command === "audio:reload") audio.lastAudioUrl = source;
    EventBus.emit(command, { url: source });
    await vi.waitFor(() => expect(audio.offscreenBridge.loadAudio).toHaveBeenCalled());
    EventBus.emit("audio:offscreen:loadstart", { source });
    EventBus.emit("audio:offscreen:loadedmetadata", {});
    EventBus.emit("audio:offscreen:play", { source });
    expect(actor.state.matches({ loaded: "ready" })).toBe(true);
    EventBus.emit("audio:offscreen:playing", { source });
    const gap = vi.fn(), resume = vi.fn();
    EventBus.on("saypi:playbackWaiting", gap);
    EventBus.on("saypi:playbackResumed", resume);
    EventBus.emit("audio:offscreen:waiting", {});
    expect(gap).toHaveBeenCalledOnce();
    EventBus.emit("audio:offscreen:playing", { source });
    expect(resume).toHaveBeenCalledOnce();
    expect(actor.state.matches({ loaded: "playing" })).toBe(true);
  });

  it("stops an active offscreen preview before resuming native speech", async () => {
    let stopped!: () => void;
    audio.offscreenBridge.stopAudio.mockImplementation(() => new Promise<void>(r => { stopped = r; }));
    audio.offscreenBridge.loadAudio = vi.fn().mockResolvedValue(undefined);
    audio.registerOfflineAudioCommands(); audio.registerOffscreenAudioEvents(actor);
    vi.spyOn(piAutoRead, "setAudioOutputEnabled").mockResolvedValue(undefined);
    const native = audio.audioElement;
    Object.defineProperty(native, "readyState", { value: 4 });
    const source = "https://api.saypi.ai/voices/shimmer/sample";
    actor.send({ type: "preview", source });
    EventBus.emit("audio:offscreen:loadstart", { source });
    EventBus.emit("audio:offscreen:loadedmetadata", {});
    EventBus.emit("audio:offscreen:play", { source });
    expect(actor.state.matches({ loaded: "ready" })).toBe(true);
    EventBus.emit("audio:offscreen:playing", { source });
    audio.applyAudioSelection({ provider: audioProviders.Pi, voice: null }, { nativeVoiceRequested: true });
    expect(audio.offscreenBridge.stopAudio).toHaveBeenCalledTimes(1);
    await Promise.resolve(); expect(native.play).not.toHaveBeenCalled();
    stopped(); await vi.waitFor(() => expect(native.play).toHaveBeenCalledTimes(1));
  });

  it("waits for playback when a retained native reply is starved", async () => {
    vi.spyOn(piAutoRead, "setAudioOutputEnabled").mockResolvedValue(undefined);
    const native = audio.audioElement;
    Object.defineProperties(native, { readyState: { value: 2 }, paused: { value: false } });
    audio.applyAudioSelection({ provider: audioProviders.Pi, voice: null }, { nativeVoiceRequested: true });
    await vi.waitFor(() => expect(audio.nativeRestoreRequest).toBeNull());
    expect(actor.state.matches({ loaded: "ready" })).toBe(true);
    native.dispatchEvent(new Event("playing"));
    expect(actor.state.matches({ loaded: "playing" })).toBe(true);
  });

  it("holds an already-playing native reply silent until offscreen stop finishes", async () => {
    let stopped!: () => void;
    audio.offscreenBridge.stopAudio.mockReturnValue(new Promise<void>(r => { stopped = r; }));
    vi.spyOn(piAutoRead, "setAudioOutputEnabled").mockResolvedValue(undefined);
    const native = audio.audioElement;
    Object.defineProperties(native, { readyState: { value: 4 }, paused: { value: false } });
    audio.lastAudioUrl = "https://api.saypi.ai/voices/shimmer/sample";
    audio.applyAudioSelection({ provider: audioProviders.Pi, voice: null }, { nativeVoiceRequested: true });
    expect(native.muted).toBe(true);
    native.dispatchEvent(new Event("play"));
    expect(native.muted).toBe(true);
    expect(piAutoRead.setAudioOutputEnabled).not.toHaveBeenCalled();
    stopped(); await vi.waitFor(() => expect(native.muted).toBe(false));
    expect(native.play).not.toHaveBeenCalled();
    expect(actor.state.matches({ loaded: "playing" })).toBe(true);
  });

  it.each([false, "reject"])("retries a failed offscreen stop before releasing native mute (%s)", async failure => {
    if (failure === false) audio.offscreenBridge.stopAudio.mockResolvedValueOnce(false);
    else audio.offscreenBridge.stopAudio.mockRejectedValueOnce(new Error("stop failed"));
    vi.spyOn(piAutoRead, "setAudioOutputEnabled").mockResolvedValue(undefined);
    const native = audio.audioElement;
    Object.defineProperties(native, { readyState: { value: 4 }, paused: { value: false } });
    audio.lastAudioUrl = "https://api.saypi.ai/voices/shimmer/sample";
    const selection = { provider: audioProviders.Pi, voice: null };
    audio.applyAudioSelection(selection, { nativeVoiceRequested: true });
    await vi.waitFor(() => expect(audio.nativeRestoreRequest).toBeNull());
    expect(native.muted).toBe(true);
    let stopped!: () => void;
    audio.offscreenBridge.stopAudio.mockReturnValue(new Promise<void>(r => { stopped = r; }));
    audio.applyAudioSelection(selection, { nativeVoiceRequested: true });
    expect(audio.offscreenBridge.stopAudio).toHaveBeenCalledTimes(2);
    expect(native.muted).toBe(true);
    stopped(); await vi.waitFor(() => expect(native.muted).toBe(false));
  });

  it.each(["ended", "unloaded"])("restores a retained reply when the tracked native player is %s", async state => {
    const tracked = audio.audioElement;
    const retained = player();
    Object.defineProperty(retained, "readyState", { value: 4 });
    document.body.append(retained);
    await Promise.resolve();
    audio.swapAudioElement(tracked);
    Object.defineProperties(tracked, { readyState: { value: state === "ended" ? 4 : 0 }, ended: { value: state === "ended" } });
    vi.spyOn(piAutoRead, "setAudioOutputEnabled").mockResolvedValue(undefined);
    audio.applyAudioSelection({ provider: audioProviders.Pi, voice: null }, { nativeVoiceRequested: true });
    await vi.waitFor(() => expect(retained.play).toHaveBeenCalledTimes(1));
    expect(tracked.play).not.toHaveBeenCalled(); expect(audio.audioElement).toBe(retained);
  });

  it.each(["ended", "unrelated"])("does not start an %s player on explicit native return", async state => {
    vi.spyOn(piAutoRead, "setAudioOutputEnabled").mockResolvedValue(undefined);
    const native = audio.audioElement;
    Object.defineProperties(native, { readyState: { value: 4 }, ended: { value: state === "ended" } });
    if (state === "unrelated") native.src = "https://pi.ai/attachments/music.mp3";
    audio.applyAudioSelection({ provider: audioProviders.Pi, voice: null }, { nativeVoiceRequested: true });
    await Promise.resolve(); await Promise.resolve();
    expect(native.play).not.toHaveBeenCalled();
  });

  it("uses Pi's replacement started while enabling auto-read without playing it twice", async () => {
    const old = audio.audioElement;
    const next = player();
    Object.defineProperties(next, { readyState: { value: 4 }, paused: { value: false } });
    vi.spyOn(piAutoRead, "setAudioOutputEnabled").mockImplementation(async () => {
      document.body.append(next);
      audio.swapAudioElement(next);
    });
    audio.applyAudioSelection({ provider: audioProviders.Pi, voice: null }, { nativeVoiceRequested: true });
    await Promise.resolve(); await Promise.resolve();
    expect(next.muted).toBe(false); expect(next.play).not.toHaveBeenCalled(); expect(old.play).not.toHaveBeenCalled();
    expect(actor.state.matches({ loaded: "playing" })).toBe(true);
  });

  it("coalesces local and storage notifications for the same native request", async () => {
    let enabled!: () => void;
    vi.spyOn(piAutoRead, "setAudioOutputEnabled").mockReturnValue(new Promise<void>(r => { enabled = r; }));
    const native = audio.audioElement;
    Object.defineProperty(native, "readyState", { value: 4 });
    const selection = { provider: audioProviders.Pi, voice: null };
    audio.applyAudioSelection(selection, { nativeVoiceRequested: true });
    audio.applyAudioSelection(selection, { nativeVoiceRequested: true });
    expect(piAutoRead.setAudioOutputEnabled).toHaveBeenCalledTimes(1);
    enabled(); await vi.waitFor(() => expect(native.play).toHaveBeenCalledTimes(1));
  });

  it("a new custom choice cancels native restoration while auto-read opens", async () => {
    let enabled!: () => void;
    vi.spyOn(piAutoRead, "setAudioOutputEnabled").mockReturnValue(new Promise(r => { enabled = r; }));
    const native = audio.audioElement;
    Object.defineProperty(native, "readyState", { value: 4 });
    audio.applyAudioSelection({ provider: audioProviders.Pi, voice: null }, { nativeVoiceRequested: true });
    expect(piAutoRead.setAudioOutputEnabled).toHaveBeenCalled();
    audio.applyAudioSelection({ provider: audioProviders.SayPi, voice: null });
    enabled(); await Promise.resolve(); await Promise.resolve();
    expect(native.play).not.toHaveBeenCalled(); expect(native.muted).toBe(true);
  });

  it.each([false, true])("binds directly/nested inserted native audio (nested=%s)", async nested => {
    const next = player();
    const root = nested ? document.createElement("div") : next;
    if (nested) root.append(next);
    document.body.append(root);
    await vi.waitFor(() => expect(audio.audioElement).toBe(next));
    expect(next.muted).toBe(true);
    expect(document.querySelectorAll("#saypi-audio-main")).toHaveLength(1);
  });

  it("suppresses all retained native players and restores their original mute states", async () => {
    const first = audio.audioElement;
    const second = player();
    const alreadyMuted = player(); alreadyMuted.muted = true;
    document.body.append(second, alreadyMuted);
    await vi.waitFor(() => expect([first, second, alreadyMuted].every(el => el.muted)).toBe(true));
    audio.providerIsSayPi = false; audio.applyHostAudioMute();
    expect(first.muted).toBe(false); expect(second.muted).toBe(false); expect(alreadyMuted.muted).toBe(true);
  });

  it("keeps same-batch replacement connected and ignores a removed insertion", async () => {
    const old = audio.audioElement;
    const next = player(); const transient = player();
    document.body.append(next, transient); old.remove(); transient.remove();
    await vi.waitFor(() => expect(audio.audioElement).toBe(next));
    expect(next.isConnected).toBe(true); expect(next.muted).toBe(true);
  });

  it("leaves unrelated media alone and restores mute when a native player changes source", async () => {
    const tracked = audio.audioElement;
    const attachment = player("https://pi.ai/attachments/memo.mp3");
    document.body.append(attachment);
    await Promise.resolve();
    expect(audio.audioElement).toBe(tracked); expect(attachment.muted).toBe(false);
    tracked.src = attachment.src; tracked.dispatchEvent(new Event("loadstart"));
    expect(tracked.muted).toBe(false);
  });

  it("covers a native source assigned after insertion without disturbing custom output", async () => {
    const next = player(""); document.body.append(next);
    await Promise.resolve();
    next.src = nativeSource;
    Object.defineProperty(next, "currentSrc", { configurable: true, value: nativeSource });
    next.dispatchEvent(new Event("loadstart")); next.dispatchEvent(new Event("play"));
    expect(next.muted).toBe(true);
    expect(audio.offscreenBridge.stopAudio).not.toHaveBeenCalled();
    expect(actor.state.matches("idle")).toBe(true);
  });

  it("does not forward events from a retired player into the current output actor", async () => {
    const old = audio.audioElement; const next = player(); document.body.append(next);
    await vi.waitFor(() => expect(audio.audioElement).toBe(next));
    audio.providerIsSayPi = false;
    const send = vi.spyOn(actor, "send");
    old.dispatchEvent(new Event("ended"));
    expect(send).not.toHaveBeenCalled();
  });

  it("detaches a retired player's source-change and retry handlers", async () => {
    audio.useOffscreenAudio = false;
    const old = audio.audioElement;
    const retry = { send: vi.fn() };
    audio.registerSourceChangeEvents(old, retry);
    audio.registerAudioErrorEvents(old, retry);
    const next = player(); document.body.append(next);
    await vi.waitFor(() => expect(audio.audioElement).toBe(next));
    audio.providerIsSayPi = false;
    old.dispatchEvent(new Event("loadstart")); old.dispatchEvent(new Event("error"));
    expect(retry.send).not.toHaveBeenCalled();
  });

  it("allows an explicit native reply replay through Firefox's shared player", async () => {
    audio.useOffscreenAudio = false;
    audio.playWhenBuffered = vi.fn().mockResolvedValue(undefined);
    audio.registerOfflineAudioCommands();
    const shared = audio.audioElement;
    Object.defineProperty(shared, "paused", { configurable: true, value: false });
    Object.defineProperty(shared, "currentSrc", { configurable: true, value: nativeSource });
    EventBus.emit("saypi:tts:replaying", {});
    EventBus.emit("audio:load", { url: nativeSource });
    // Replacing a source emits emptied before the new loadstart.
    shared.dispatchEvent(new Event("emptied"));
    shared.dispatchEvent(new Event("loadstart"));
    expect(shared.muted).toBe(false);
    expect(shared.pause).not.toHaveBeenCalled();
    expect(actor.state.matches("loading")).toBe(true);
    const next = player(); document.body.append(next);
    await Promise.resolve();
    expect(audio.audioElement).toBe(shared);
  });

  it("revokes a finished native replay before Pi starts that source automatically again", () => {
    audio.useOffscreenAudio = false;
    audio.playWhenBuffered = vi.fn().mockResolvedValue(undefined);
    audio.registerOfflineAudioCommands();
    const shared = audio.audioElement;
    EventBus.emit("saypi:tts:replaying", {});
    EventBus.emit("audio:load", { url: nativeSource });
    Object.defineProperty(shared, "ended", { configurable: true, value: true });
    shared.dispatchEvent(new Event("ended"));
    Object.defineProperty(shared, "paused", { configurable: true, value: false });
    shared.dispatchEvent(new Event("play"));
    expect(shared.pause).toHaveBeenCalled();
  });

  it("releases shared custom playback when selecting native and binds the next native player", async () => {
    audio.useOffscreenAudio = false;
    audio.playWhenBuffered = vi.fn().mockResolvedValue(undefined);
    audio.registerOfflineAudioCommands();
    audio.applyAudioSelection({ provider: audioProviders.SayPi, voice: null });
    EventBus.emit("audio:load", { url: "https://api.saypi.ai/speak/live/stream?voice_id=shimmer" });
    audio.applyAudioSelection({ provider: audioProviders.Pi, voice: null });
    const next = player(); document.body.append(next);
    await vi.waitFor(() => expect(audio.audioElement).toBe(next));
    Object.defineProperty(next, "currentSrc", { value: nativeSource });
    next.dispatchEvent(new Event("loadstart"));
    expect(actor.state.matches("loading")).toBe(true);
  });

  it("revokes native replay permission when a new voice selection cancels it", () => {
    audio.useOffscreenAudio = false;
    audio.playWhenBuffered = vi.fn().mockResolvedValue(undefined);
    audio.registerOfflineAudioCommands();
    audio.applyAudioSelection({ provider: audioProviders.Pi, voice: null });
    EventBus.emit("audio:load", { url: nativeSource });
    audio.applyAudioSelection({ provider: audioProviders.SayPi, voice: null });
    const native = audio.audioElement;
    vi.mocked(native.pause).mockClear();
    Object.defineProperty(native, "paused", { configurable: true, value: false });
    native.dispatchEvent(new Event("play"));
    expect(native.pause).toHaveBeenCalled();
  });

  it.each(["playing", "paused", "buffering"])("preserves Firefox shared custom playback while %s", async state => {
    audio.useOffscreenAudio = false;
    const shared = audio.audioElement;
    audio.playWhenBuffered = vi.fn(() => state === "buffering" ? new Promise(() => {}) : Promise.resolve());
    audio.registerOfflineAudioCommands();
    EventBus.emit("audio:load", { url: "https://api.saypi.ai/speak/live/stream?voice_id=shimmer" });
    Object.defineProperty(shared, "paused", { configurable: true, value: state !== "playing" });
    audio.applyHostAudioMute();
    const native = player(); Object.defineProperty(native, "paused", { configurable: true, value: false });
    document.body.append(native); await Promise.resolve(); native.dispatchEvent(new Event("play"));
    expect(audio.audioElement).toBe(shared); expect(audio.findAudioElement(document)).toBe(shared); expect(shared.muted).toBe(false);
    expect(shared.pause).not.toHaveBeenCalled();
    expect(native.pause).toHaveBeenCalled();
    EventBus.emit("audio:output:resume");
    expect(shared.play).toHaveBeenCalledTimes(1);
    expect(native.play).not.toHaveBeenCalled();
    expect(audio.offscreenBridge.stopAudio).not.toHaveBeenCalled();
  });
});

describe("native Pi speech classification", () => {
  it.each([
    "https://pi.ai/attachments/memo.mp3",
    "https://pi.ai/api/chat/voice-preview",
    "https://pi.ai.evil.test/api/chat/voice",
    "https://other.pi.ai/api/chat/voice",
    "http://pi.ai/api/chat/voice",
    "https://api.saypi.ai/speak/reply/stream",
    "",
  ])("does not suppress other media: %s", source => {
    expect(isPiNativeSpeechSource(source)).toBe(false);
  });
});
