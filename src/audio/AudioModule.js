// import state machines for audio input and output
import { createActor } from "xstate";
import { audioInputMachine } from "../state-machines/AudioInputMachine.ts";
import { voiceConverterMachine } from "../state-machines/VoiceConverter.ts";
import { ChatbotIdentifier } from "../chatbots/ChatbotIdentifier.ts";
import { machine as audioRetryMachine } from "../state-machines/AudioRetryMachine.ts";
import { logger, logStateTransitions } from "../LoggingModule.js";
import EventBus from "../events/EventBus.js";
import { isSafari } from "../UserAgentModule.ts";
// SlowResponseHandler and adapter are imported dynamically for Pi.ai only
import { CacheBuster } from "../CacheBuster.ts";
import { UserPreferenceModule } from "../prefs/PreferenceModule.ts";
import { resolveTtsVolume } from "../tts/quietVolume.ts";
import { loadTtsSource } from "./ttsPlayback.ts";
import { ChatbotService } from "../chatbots/ChatbotService.ts";
import OffscreenAudioBridge from "./OffscreenAudioBridge.js";
import { BrowserCompatibilityModule } from "../compat/BrowserCompatibilityModule.ts";
import { createAudioRemovalObserverCallback } from "./audioElementRemoval.ts";
import { findHostAudioElements, shouldMuteHostAudio } from "./hostAudio.ts";
import { audioProviders } from "../tts/SpeechModel.ts";
import { SpeechSynthesisModule } from "../tts/SpeechSynthesisModule.ts";
import { isVoiceSampleUrl } from "../tts/SpeechSourceParsers.ts";
import { PiNativeAudioGuard, audioSource, isPiNativeSpeechSource } from "./PiNativeAudioGuard.ts";
import { piAutoRead } from "../chatbots/pi/PiAutoRead.ts";
import { SafariPiReply, isDeferredRetry, allowPiReplay } from "./SafariPiReply.ts";
import { AudioSelectionSync } from "./AudioSelectionSync.ts";

const sourcedPlaybackEvents = new Set(["loadstart", "play", "playing", "error"]);
const playbackEvents = [
  "loadedmetadata", "canplaythrough", "pause", "ended", "seeked", "emptied", "waiting",
  ...sourcedPlaybackEvents,
];

const INITIAL_PLAYBACK_BUFFER_TIMEOUT_MS = 5000;

export default class AudioModule {
  constructor() {
    if (AudioModule.instance) {
      return AudioModule.instance;
    }

    this.AUDIO_ELEMENT_ID = "saypi-audio-main";
    this.audioElement = null;
    /** Are WE the voice? Reconciled from current preferences and auth. */
    this.providerIsSayPi = false;
    this.mutationObserver = null;
    this.swapObserver = null;
    
    // Initialize offscreen bridge
    this.offscreenBridge = OffscreenAudioBridge.getInstance();
    this.useOffscreenAudio = false; // Will be set in start() based on bridge.isSupported()

    // Only initialize audio output machine for chatbot sites that need TTS
    this.audioOutputActor = null;
    this.needsAudioOutput = ChatbotIdentifier.isInChatMode();

    this.pendingPlaybackController = null;
    
    if (this.needsAudioOutput) {
      // Dynamically import and initialize audio output machine only when needed
      this.audioOutputReady = this.initializeAudioOutputMachine();
    }

    this.audioInputActor = createActor(audioInputMachine);
    logStateTransitions(this.audioInputActor, "Audio Input Machine");

    this.voiceConverter = createActor(voiceConverterMachine);
    logStateTransitions(this.voiceConverter, "Voice Converter Machine");

    // Safari audio error handling logic (known issue in at least Safari <= 17.4)
    if (isSafari()) {
      this.audioRetryActor = createActor(audioRetryMachine);
      logStateTransitions(this.audioRetryActor, "Audio Retry Machine");
    }

    this.registerOfflineAudioCommands();

    AudioModule.instance = this;
  }

  static getInstance() {
    if (!AudioModule.instance) {
      AudioModule.instance = new AudioModule();
    }

    return AudioModule.instance;
  }

  async initializeAudioOutputMachine() {
    try {
      // Dynamically import the audio output machine only when needed
      const { audioOutputMachine } = await import(
        /* webpackMode: "eager" */ "../state-machines/AudioOutputMachine.ts"
      );
      
      this.audioOutputActor = createActor(audioOutputMachine);
      logStateTransitions(this.audioOutputActor, "Audio Output Machine");
    } catch (error) {
      logger.error("[AudioModule] Failed to initialize audio output machine:", error);
      this.needsAudioOutput = false;
    }
  }

  async start() {
    try {
      await this.audioOutputReady;
      // Initialize offscreen bridge and check if supported
      this.useOffscreenAudio = await this.offscreenBridge.isSupported();

      logger.debug(`[AudioModule] Using offscreen audio: ${this.useOffscreenAudio}`);

      // Check for TTS compatibility issues (Firefox/Safari/mobile on Claude/ChatGPT)
      // BrowserCompatibilityModule will emit events if issues detected
      // CompatibilityNotificationUI (initialized separately) will handle showing notifications
      const compatModule = BrowserCompatibilityModule.getInstance();
      compatModule.checkTTSCompatibility();

      // even if we're not using offscreen audio, set up the in-page audio element
      this.initialiseOnscreenAudio();

      this.listenForAudioElementSwap();

      if (this.useOffscreenAudio)  {
        // If we're using offscreen audio, make sure the bridge is initialized
        await this.offscreenBridge.initialize();
      }
      
      // Start all state machines
      if (this.audioOutputActor) {
        this.audioOutputActor.start();
      }
      this.audioInputActor.start();
      this.voiceConverter.start();
      if (isSafari()) {
        this.audioRetryActor.start();
      }
      
      // Register commands that will direct audio events to the appropriate target
      // (offscreen or in-page)
      this.registerAudioCommands(
        this.audioInputActor,
        this.audioOutputActor
      );
      

      // Register EventBus listeners for offscreen audio events and forward them to audio actors
      if (this.audioOutputActor) {
        this.registerOffscreenAudioEvents(this.audioOutputActor);
      }
      await this.initializeAudioSelection();
    } catch (error) {
      logger.error("[AudioModule] Error during start:", error);
      // Fallback to in-page audio if there was an error with offscreen initialization
      this.useOffscreenAudio = false;
      // Try to set up in-page audio as a fallback
      this.findAndDecorateAudioElement();
      this.registerAudioPlaybackEvents(this.audioElement, this.audioOutputActor);
      this.registerAudioPlaybackEvents(this.audioElement, this.voiceConverter);
      this.registerLifecycleDebug();
      
      // Start state machines and register commands
      if (this.audioOutputActor) {
        this.audioOutputActor.start();
      }
      this.audioInputActor.start();
      this.voiceConverter.start();
      this.registerAudioCommands(this.audioInputActor, this.audioOutputActor);
      
      // Ensure audio element swapping is monitored in fallback mode
      this.listenForAudioElementSwap();
      
      // Register EventBus listeners for offscreen audio events even in fallback mode
      // (in case we switch back to offscreen audio later)
      if (this.audioOutputActor) {
        this.registerOffscreenAudioEvents(this.audioOutputActor);
      }
      await this.initializeAudioSelection();
    }
  }

  /**
   * Initialize the in-page audio element
   * The in-page audio element is used for native audio playback, or when offscreen audio is not supported.
   */
  initialiseOnscreenAudio() {
    this.findAndDecorateAudioElement(); // need to ensure an audio element exists before registering event listeners

    // audio output (Pi) - only if we need audio output functionality
    if (this.audioOutputActor) {
      this.registerAudioPlaybackEvents(this.audioElement, this.audioOutputActor);
    }
    // convert voice for Pi's missing voices - since 2024-09
    this.registerAudioPlaybackEvents(this.audioElement, this.voiceConverter);
    
    // handle slow responses from pi.ai - since 2024-07 (Pi.ai only)
    if (ChatbotIdentifier.isChatbotType("pi")) {
      this.initializeSlowResponseHandler();
    }
    
    this.registerLifecycleDebug();

    // For Safari, register additional error handlers
    if (isSafari()) {
      // audio retry
      logger.debug("Using audio retry handler for Safari.");
      this.audioRetryActor.start();
      this.registerSafariRetries(this.audioElement);
    }
  }

  registerSafariRetries(audio) {
    this.registerAudioPlaybackEvents(audio, this.audioRetryActor);
    this.registerSourceChangeEvents(audio, this.audioRetryActor);
    this.registerAudioErrorEvents(audio, this.audioRetryActor);
  }

  async initializeAudioSelection() {
    if (!this.needsAudioOutput) return;
    if (!this.selectionSync) {
      const chatbot = await ChatbotService.getChatbot();
      this.selectionSync = new AudioSelectionSync({
        hostId: chatbot.getID(),
        resolve: () => SpeechSynthesisModule.getInstance().getActiveAudioSelection(chatbot),
        apply: (selection, intent) => this.applyAudioSelection(selection, intent),
        onError: (error) => logger.error("[AudioModule] Could not reconcile voice selection", error),
      });
    }
    await this.selectionSync.start();
  }

  applyAudioSelection({ provider, voice }, { nativeVoiceRequested = false } = {}) {
    // Keep a pending return alive through duplicate storage/auth notifications,
    // but let a newer voice choice cancel it before releasing any native mute.
    const previous = this.appliedSelection;
    const changed = previous?.provider !== provider || (previous.voice?.id ?? null) !== (voice?.id ?? null);
    if (changed) {
      this.safariReply?.stop();
      this.nativeRestoreRequest = null;
      this.nativeRestoreHold = false;
    }
    const restoreNative = nativeVoiceRequested && provider === audioProviders.Pi && ChatbotIdentifier.isChatbotType("pi");
    const offscreenSource = this.lastAudioUrl;
    if (restoreNative && this.useOffscreenAudio && offscreenSource) this.nativeRestoreHold = true;
    this.appliedSelection = { provider, voice };
    this.audioOutputActor?.send({ type: "changeVoice", voice });
    this.audioOutputActor?.send({ type: "changeProvider", provider });
    this.voiceConverter.send({ type: "changeVoice", voice });
    this.providerIsSayPi = provider === audioProviders.SayPi;
    this.applyHostAudioMute();

    // Auth refreshes and other hosts' storage writes can resolve the same
    // selection again. Preserve intentional historical replays in that case.
    let previousPlaybackStopped;
    if (this.useOffscreenAudio && offscreenSource && (nativeVoiceRequested ||
        (changed && !isVoiceSampleUrl(offscreenSource) &&
          (!provider.matches(offscreenSource) || (voice && !voice.matchesSource(offscreenSource)))))) {
      this.lastAudioUrl = null;
      this.offscreenReplyActive = false;
      this.offscreenPlaybackCancelled = true;
      // The stopped player's own events are ignored from here, so end the reply
      // now. A call would otherwise wait, microphone paused, for it to finish.
      this.audioOutputActor?.send({ type: "resetPlayback" });
      previousPlaybackStopped = this.offscreenBridge.stopAudio().catch((error) => {
        logger.error("[AudioModule] Could not stop the previous voice", error);
        return false;
      }).then(stopped => {
        // The bridge reports transport failures as false, not just rejection.
        // Retain the source so a later explicit return retries the stop first.
        if (stopped === false && this.nativeRestoreHold && !this.lastAudioUrl) this.lastAudioUrl = offscreenSource;
        return stopped;
      });
    }

    // Firefox/Safari share the page player with SayPi. Muting would silence
    // our speech too, but an already-playing native source must still stop.
    const source = this.audioElement?.currentSrc || this.audioElement?.src;
    if (!this.useOffscreenAudio && source &&
        ((nativeVoiceRequested && !isPiNativeSpeechSource(source)) ||
        (changed && !isVoiceSampleUrl(source) &&
          (!provider.matches(source) || (voice && !voice.matchesSource(source)))))) {
      this.stopOnscreenAudio();
    }

    if (restoreNative && !this.nativeRestoreRequest) {
      // A user request is stronger than passive auth/startup reconciliation:
      // release inherited mutes, skip/replay state and canceled custom events.
      this.offscreenPlaybackCancelled = true;
      this.audioOutputActor?.send({ type: "resetPlayback" });
      const request = {};
      this.nativeRestoreRequest = request;
      void this.restorePiNativePlayback(request, previousPlaybackStopped).catch(error => {
        logger.error("[AudioModule] Could not resume Pi's native speech", error);
      }).finally(() => {
        if (this.nativeRestoreRequest === request) this.nativeRestoreRequest = null;
      });
    }
  }

  async restorePiNativePlayback(request, previousPlaybackStopped) {
    if (previousPlaybackStopped && await previousPlaybackStopped === false) return;
    const isCurrent = () => this.nativeRestoreRequest === request && this.appliedSelection?.provider === audioProviders.Pi;
    if (!isCurrent()) return;
    // A muted native player may already be running. Release it only after the
    // custom stream has stopped, including capture events during that wait.
    this.nativeRestoreHold = false;
    this.piNativeAudioGuard.restoreNative([...document.querySelectorAll("audio")]);
    // Reuse Pi's read-before-write control without call-start's skipNext policy.
    await piAutoRead.setAudioOutputEnabled(true);
    // The menu can mount asynchronously. A newer custom choice must win, and
    // Pi may have replaced or started the player while enabling auto-read.
    if (!isCurrent()) return;
    const canResume = candidate => candidate?.isConnected &&
      isPiNativeSpeechSource(audioSource(candidate)) && !candidate.ended && candidate.readyState >= 1;
    let audio = this.audioElement;
    if (!canResume(audio)) {
      // Shared-page custom playback can keep the module bound while Pi inserts
      // its next native player. Reuse that retained reply instead of waiting for
      // another insertion or a page refresh. Never resume every coexisting player.
      audio = [...document.querySelectorAll("audio")].reverse().find(canResume);
    }
    if (!audio) return;
    if (audio !== this.audioElement) this.swapAudioElement(audio);
    audio.muted = false;
    const actor = this.audioOutputActor;
    actor?.send({ type: "loadstart", source: audioSource(audio) });
    actor?.send({ type: "loadedmetadata" });
    if (audio.paused) await audio.play();
    // An unpaused player may already be waiting for data when reattached.
    // In that case the next playing event will confirm playback.
    if (isCurrent() && audio === this.audioElement && !audio.paused &&
        audio.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA) {
      actor?.send({ type: "play", source: audioSource(audio) });
    }
  }

  async initializeSlowResponseHandler() {
    try {
      // Dynamically import SlowResponseHandler modules only for Pi.ai
      const [SlowResponseHandlerModule, SlowResponseHandlerAdapterModule] = await Promise.all([
        import(/* webpackMode: "eager" */ "../SlowResponseHandler.ts"),
        import(/* webpackMode: "eager" */ "./SlowResponseHandlerAdapter.js")
      ]);
      
      const SlowResponseHandler = SlowResponseHandlerModule.default;
      const { SlowResponseHandlerAdapter } = SlowResponseHandlerAdapterModule;
      
      const slowResponseHandler = SlowResponseHandler.getInstance();
      const slowResponseAdapter = new SlowResponseHandlerAdapter(slowResponseHandler);
      this.registerAudioErrorEvents(this.audioElement, slowResponseAdapter);
    } catch (error) {
      logger.error("[AudioModule] Failed to initialize slow response handler:", error);
    }
  }

  isHostAudioCandidate(audio) {
    return !ChatbotIdentifier.isChatbotType("pi") || !audioSource(audio) || isPiNativeSpeechSource(audioSource(audio));
  }

  findAudioElement(searchRoot) {
    const candidates = findHostAudioElements(searchRoot).filter(audio => audio === this.audioElement || this.isHostAudioCandidate(audio));
    return candidates.find(audio => audio.id === this.AUDIO_ELEMENT_ID) ?? candidates[0] ?? null;
  }

  decorateAudioElement(audioElement) {
    if (audioElement) {
      this.originalAudioIds ??= new WeakMap();
      if (!this.originalAudioIds.has(audioElement)) this.originalAudioIds.set(audioElement, audioElement.id);
      audioElement.id = this.AUDIO_ELEMENT_ID;
    }
  }

  findAndDecorateAudioElement(searchRoot = document) {
    this.audioElement = this.findAudioElement(searchRoot);
    if (!this.audioElement) {
      // an audio element is required for audio input/output, so create one if it doesn't exist
      this.audioElement = new Audio();
      document.body.appendChild(this.audioElement); // <- this happens too soon for pi.ai, before it loads its own audio element
    }
    this.decorateAudioElement(this.audioElement);
    this.registerRemovalListener();
    this.applyHostAudioMute();
  }

  swapAudioElement(newAudioElement) {
    if (this.audioElement) {
      this.cleanupAudioElement(this.audioElement, this.audioElement.isConnected);
    }

    this.audioElement = newAudioElement;
    this.decorateAudioElement(this.audioElement);
    if (this.audioOutputActor) {
      this.registerAudioPlaybackEvents(this.audioElement, this.audioOutputActor);
    }
    this.registerAudioPlaybackEvents(this.audioElement, this.voiceConverter);

    // handle slow responses from pi.ai - since 2024-07 (Pi.ai only)
    if (ChatbotIdentifier.isChatbotType("pi")) {
      this.initializeSlowResponseHandler();
    }
    if (isSafari()) {
      // A replacement may already have its src at attachment. Redial alone
      // must not re-arm a failed request from the previous call.
      this.audioRetryActor?.send({ type: "sourceChanged" });
      this.registerSafariRetries(this.audioElement);
    }
    this.registerRemovalListener();
    this.registerLifecycleDebug();
    // A fresh element arrives unmuted, and the host may already be playing
    // through it, so re-assert the invariant rather than waiting for a
    // loadstart we might have just missed (#602).
    this.applyHostAudioMute();
  }

  /**
   * Hold the host's audio silent while SayPi is the voice — an invariant, not a
   * reaction to a `loadstart` we have to be attached in time to see (#602).
   * Re-applied whenever the element changes or the provider does.
   */
  applyHostAudioMute() {
    if (ChatbotIdentifier.isChatbotType("pi")) {
      this.piNativeAudioGuard ??= new PiNativeAudioGuard();
      this.piNativeAudioGuard.reconcile([...document.querySelectorAll("audio")], {
        customVoice: this.providerIsSayPi || this.nativeRestoreHold, offscreen: this.useOffscreenAudio, tracked: this.audioElement,
        sharedOutput: this.isSharedPlayback(this.audioElement) ? this.audioElement : null,
      });
      return;
    }
    if (!this.audioElement) return;
    const mute = shouldMuteHostAudio({
      providerIsSayPi: this.providerIsSayPi,
      playbackIsOffscreen: this.useOffscreenAudio,
    });
    if (this.audioElement.muted !== mute) {
      logger.debug(
        `[AudioModule] ${mute ? "Muting" : "Unmuting"} the host's audio element`
      );
      this.audioElement.muted = mute;
    }
  }

  registerRemovalListener() {
    if (this.audioElement) {
      const config = { childList: true, subtree: false };

      // re-registered on every swap; don't leave the previous observer attached
      this.mutationObserver?.disconnect();

      this.mutationObserver = new MutationObserver(
        createAudioRemovalObserverCallback(
          () => this.audioElement,
          () => {
            logger.debug("Audio element removed from the document");
            this.cleanupAudioElement(this.audioElement);
            this.audioElement = null;
            this.rebindAudioElement();
          }
        )
      );

      // Use optional chaining and nullish coalescing for safer access
      const observeTarget = this.audioElement.parentNode ?? document.body;
      this.mutationObserver.observe(observeTarget, config);
    }
  }

  cleanupAudioElement(audioElement, preserveMedia = false) {
    if (!audioElement) return;
    for (const [event, listener] of this.audioPlaybackListeners?.get(audioElement) ?? []) {
      audioElement.removeEventListener(event, listener);
    }
    this.audioPlaybackListeners?.delete(audioElement);
    this.safariReply?.detached(audioElement);
    if (this.preparingPiPlayer === audioElement) this.preparingPiPlayer = null;
    if (audioElement === this.audioElement) this.sharedPlaybackSource = null;
    if (audioElement.id === this.AUDIO_ELEMENT_ID && this.originalAudioIds?.has(audioElement)) {
      audioElement.id = this.originalAudioIds.get(audioElement);
      this.originalAudioIds.delete(audioElement);
    }
    // A retained host player still belongs to Pi. Detach our listeners without
    // clearing its source or pausing unrelated/native host playback.
    if (preserveMedia) return;

    // Stop any ongoing playback
    audioElement.pause();
    audioElement.currentTime = 0;

    // Remove src attribute
    audioElement.removeAttribute("src");

    // Empty the source elements if any
    while (audioElement.firstChild) {
      audioElement.removeChild(audioElement.firstChild);
    }

    // Nullify references in the AudioModule
    this.lastSource = null;

    logger.debug("Cleaned up audio element");
  }

  /**
   * Take up whatever audio element the host has NOW, and only wait for one if
   * there genuinely isn't one.
   *
   * The old recovery went straight to `listenForAudioElementSwap()`, whose
   * observer fires for newly ADDED subtrees. A host that replaces its player
   * rather than reusing it (pi.ai) has already inserted the replacement by the
   * time we notice ours is gone, so nothing was ever added afterwards to react
   * to: the observer waited forever, no `loadstart` reached the output machine,
   * and the host's own voice played on top of ours (#602).
   */
  rebindAudioElement() {
    const replacement = this.findAudioElement(document);
    if (replacement) {
      logger.debug("[AudioModule] Rebinding to the host's audio element");
      this.swapAudioElement(replacement);
      return;
    }
    this.listenForAudioElementSwap();
  }

  listenForAudioElementSwap() {
    this.swapObserver?.disconnect();
    if (ChatbotIdentifier.isChatbotType("pi") && !this.onHostAudioPlayback) {
      this.onHostAudioPlayback = () => this.applyHostAudioMute();
      for (const type of ["loadstart", "play", "playing"]) {
        document.addEventListener(type, this.onHostAudioPlayback, true);
      }
    }
    this.swapObserver = new MutationObserver((mutations) => {
      const addedPlayers = [];
      for (const mutation of mutations) {
        for (const addedNode of mutation.addedNodes) {
          if (addedNode.nodeType === Node.ELEMENT_NODE) addedPlayers.push(...findHostAudioElements(addedNode));
        }
      }
      if (!addedPlayers.length) return;
      this.applyHostAudioMute();
      // Preserve the shared output throughout buffering, playing and pausing,
      // including an explicit replay of an older native Pi reply.
      if (ChatbotIdentifier.isChatbotType("pi") && this.isSharedPlayback(this.audioElement)) return;
      const next = addedPlayers.find(audio => audio.isConnected && audio !== this.audioElement && this.isHostAudioCandidate(audio));
      if (next) this.swapAudioElement(next);
    });
    this.swapObserver.observe(document.body, { childList: true, subtree: true });
  }

  isSharedPlayback(audio) {
    if (!audio || this.useOffscreenAudio || audio !== this.audioElement) return false;
    const source = audioSource(audio);
    return !!source && source === this.sharedPlaybackSource;
  }

  shouldIgnoreHostPlayback(audio) {
    return (this.providerIsSayPi || this.nativeRestoreHold) && ChatbotIdentifier.isChatbotType("pi") &&
      isPiNativeSpeechSource(audioSource(audio)) && !this.isSharedPlayback(audio);
  }

  /**
   *
   * @param {HTMLAudioElement} audio
   * @param {some interpreted state machine} actor
   */
  addAudioListener(audio, event, listener) {
    this.audioPlaybackListeners ??= new Map();
    const listeners = this.audioPlaybackListeners.get(audio) ?? [];
    this.audioPlaybackListeners.set(audio, listeners);
    listeners.push([event, listener]);
    audio.addEventListener(event, listener);
  }

  // Both in-page and offscreen players report a play request before the
  // browser can output audio. Keep the idle load/skip path intact, and let
  // conversion/retry observers see their original event sequence.
  forwardPlaybackEvent(actor, event, source) {
    if (actor === this.audioOutputActor && ["play", "playing", "waiting"].includes(event)) {
      const state = actor.getSnapshot();
      if (event === "play" && state.matches("loaded")) return;
      // A replay of an already buffered Pi reply won't emit metadata twice.
      if (event === "playing" && state.matches("loading") && isSafari() && isPiNativeSpeechSource(source)) {
        actor.send({ type: "loadedmetadata" });
      }
      if (state.matches("loaded.playing")) {
        EventBus.emit(event === "waiting" ? "saypi:playbackWaiting" : "saypi:playbackResumed");
        return;
      }
    }
    if (event === "waiting") return;
    actor.send({ type: event === "playing" ? "play" : event,
      ...(sourcedPlaybackEvents.has(event) ? { source } : {}) });
  }

  registerAudioPlaybackEvents(audio, actor) {
    for (const event of playbackEvents) {
      const listener = (mediaEvent) => {
        if (isDeferredRetry(mediaEvent)) return;
        // An empty play/pause queues events in WebKit. Forwarding them would
        // put the output actor in "loading" even if pickup is cancelled.
        if (this.preparingPiPlayer === audio) {
          if (audioSource(audio) || audio.srcObject) this.preparingPiPlayer = null;
          else if (event === "play" || event === "waiting" || event === "pause") return;
        }
        // Muted/paused native speech must not drive the custom output actor:
        // its skipCurrent transition would stop the actual SayPi speech too.
        if (this.shouldIgnoreHostPlayback(audio)) {
          this.applyHostAudioMute();
          return;
        }
        if (actor === this.audioOutputActor && event === "loadstart" && this.safariReply?.loading(audio)) {
          // Pi replaces the previous player without emitting emptied. Leave
          // its paused/ended state without clearing an intentional skip.
          actor.send({ type: "emptied" });
        }
        if (audio === this.audioElement && ((event === "ended" && audio.ended) ||
            (event === "emptied" && !audioSource(audio)))) {
          this.sharedPlaybackSource = null;
        }
        this.forwardPlaybackEvent(actor, event, audio.currentSrc);
      };
      this.addAudioListener(audio, event, listener);
    }
  }

  registerSourceChangeEvents(audio, actor) {
    this.lastSource = audio.src;
    this.addAudioListener(audio, "loadstart", () => {
      if (this.shouldIgnoreHostPlayback(audio)) return;
      if (audio.currentSrc !== this.lastSource) {
        actor.send({ type: "sourceChanged" });
        this.lastSource = audio.currentSrc;
      }
    });
  }

  /* These are events that can be passed to the audio module before start() is called,
   * without the state machines being running, or an audio element being found.
   * When a load event is received, a temporary audio element is created if needed, and the audio file is loaded.
   */
  registerOfflineAudioCommands() {
    // audio output (playback) commands
    EventBus.on(
      "audio:load",
      async (detail) => {
        logger.debug("audio:load", detail, this.useOffscreenAudio ? "offscreen" : "in-page");
        const audio = this.useOffscreenAudio ? this.audioElement : this.findAudioElement(document) || new Audio();
        await this.loadAudio(audio, detail.url);
      },
      this
    );
    EventBus.on("audio:reload", async (reloadAudioRequest) => {
      if (this.useOffscreenAudio) {
        // For offscreen, we'll need to stop and play with a new URL
        const url = reloadAudioRequest?.bypassCache 
          ? CacheBuster.addCacheBuster(this.lastAudioUrl || "")
          : this.lastAudioUrl;
          
        if (url) {
          await this.loadAudio(this.audioElement, url, reloadAudioRequest?.playImmediately !== false);
        }
      } else {
        // For in-page audio
        const audio = this.findAudioElement(document) || new Audio();
        if (reloadAudioRequest?.bypassCache) {
          const url = audio.src;
          audio.src = CacheBuster.addCacheBuster(url);
        }
        this.sharedPlaybackSource = audio.src;
        audio.load();
        if (reloadAudioRequest?.playImmediately) {
          audio.play();
        }
      }
    });
  }

  // Pi either fills the existing player or replaces it on reply. Prepare
  // for both during pickup without playing any existing media.
  preparePiReply() {
    const audio = this.audioElement;
    if (!isSafari() || this.providerIsSayPi || !audio?.isConnected) return;
    this.safariReply?.stop();
    try {
      this.safariReply = new SafariPiReply(
        host => host === this.audioElement && !this.providerIsSayPi &&
          this.audioOutputActor?.getSnapshot().context.callActive &&
          this.audioOutputActor.getSnapshot().matches("loaded.ready"),
        (event, source) => this.forwardPlaybackEvent(this.audioOutputActor, event, source),
        () => this.audioOutputActor?.send({ type: "resetPlayback" }),
      );
    } catch {
      this.safariReply = null;
    }
    if (!audio.paused ||
        audio.currentSrc || audio.hasAttribute("src") || audio.srcObject || audio.querySelector("source")) return;

    this.preparingPiPlayer = audio;
    try {
      // The immediate pause normally rejects the pending play with AbortError.
      void audio.play().catch(() => {});
      audio.pause();
    } catch {
      this.preparingPiPlayer = null;
    }
  }

  registerAudioCommands(inputActor, outputActor) {
    EventBus.on("audio:preparePiReply", () => this.preparePiReply());
    EventBus.on("session:message-sent", () => {
      if (this.safariReply && outputActor?.getSnapshot().context.callActive) this.safariReply.sent();
    });
    // audio input (recording) commands
    EventBus.on("audio:setupRecording", function (e) {
      inputActor.send({ type: "acquire" });
    });

    EventBus.on("audio:tearDownRecording", function (e) {
      inputActor.send({ type: "release" });
    });

    EventBus.on("audio:startRecording", function (e) {
      // Check if Pi is currently speaking and stop her audio
      if (outputActor) {
        outputActor.send({ type: "pause" });
      }

      // Check if the microphone is acquired before starting?
      inputActor.send({ type: "acquire" });
      inputActor.send({ type: "start" });
    });
    EventBus.on("audio:stopRecording", function (e) {
      // soft stop recording
      inputActor.send({ type: "stopRequested" });
    });
    // audio input (recording) events (pass media recorder events -> audio input machine actor)
    EventBus.on("audio:dataavailable", (detail) => {
      inputActor.send({ type: "dataAvailable", ...detail });
    });
    EventBus.on("audio:input:stop", function (e) {
      // hard stop recording
      inputActor.send({ type: "stop" });
    });
    EventBus.on("audio:input:reconnect", function (e) {
      inputActor.send({ type: "release" });
      inputActor.send({ type: "acquire" });
      inputActor.send({ type: "start" });
    });

    // audio output (playback) commands
    EventBus.on("audio:skipNext", (e) => {
      logger.debug("Skipping next audio");
      if (outputActor) {
        outputActor.send({ type: "skipNext" });
      }
    });
    // Voice preview (design §4): audition a canned sample clip. The machine's
    // `preview` transition is idle-only and callActive-gated, so a preview can
    // never talk over live TTS or an active call — the gating lives there, not
    // here. Playback rides the same audio:load channel as conversation TTS.
    EventBus.on("audio:preview", (detail) => {
      if (outputActor && detail?.url) {
        outputActor.send({ type: "preview", source: detail.url });
      }
    });
    // Track the call boundary so previews are refused for its whole duration,
    // even between the call's own utterances (session:* originate in
    // ConversationMachine — the canonical call-boundary signal, not the DOM).
    EventBus.on("session:started", () => {
      if (outputActor) {
        outputActor.send({ type: "callStarted" });
      }
    });
    EventBus.on("session:ended", () => {
      this.safariReply?.stop();
      this.safariReply = null;
      if (outputActor) {
        const state = outputActor.getSnapshot();
        outputActor.send({ type: "callEnded" });
        if (state.context.callActive && ChatbotIdentifier.isChatbotType("pi")) {
          this.stopPiReply(outputActor);
        }
      }
    });
    EventBus.on("audio:skipCurrent", async (e) => {
      this.safariReply?.stop();
      // pause both offscreen and onscreen audio
      this.stopOnscreenAudio();
      if (this.useOffscreenAudio) {
        this.offscreenReplyActive = false;
        await this.offscreenBridge.stopAudio();
      }
    });
    EventBus.on("audio:output:play", async (e) => {
      if (this.safariReply?.output) return this.safariReply.output.play().catch(() => {});
      if (this.useOffscreenAudio) {
        await this.offscreenBridge.resumeAudio();
      } else {
        this.audioElement.play();
      }
    });
    EventBus.on("audio:output:pause", async (e) => {
      if (this.safariReply?.output) return this.safariReply.output.pause();
      this.safariReply?.stop();
      logger.debug("[AudioModule] [audio:output:pause] Pausing audio");
      this.cancelPendingPlayback();
      // pause both offscreen and onscreen audio
      if (this.useOffscreenAudio) {
        await this.offscreenBridge.pauseAudio();
      }
      this.audioElement.pause();
    });
    EventBus.on("audio:output:resume", async (e) => {
      if (this.safariReply?.output) return this.safariReply.output.play().catch(() => {});
      if (this.useOffscreenAudio) {
        await this.offscreenBridge.resumeAudio();
      }
      this.audioElement.play();
    });

    EventBus.on("saypi:tts:replaying", (e) => {
      this.safariReply?.stop();
      if (this.audioElement) allowPiReplay(this.audioElement);
      // notify the audio output machine that the next audio is a replay
      if (outputActor) {
        outputActor.send({ type: "replaying" });
      }
    });
  }

  stopPiReply(outputActor) {
    this.audioRetryActor?.send({ type: "callEnded" });
    // Pi can mount a second player before the first one finishes. Pause only
    // speech, preserving the host sources for a deliberate replay.
    for (const audio of findHostAudioElements(document)) {
      if (!audio.paused && isPiNativeSpeechSource(audioSource(audio))) audio.pause();
    }

    // Firefox shares the page player. Chrome's offscreen player is shared
    // across tabs, so use its owner-checked stop only for a live reply.
    if (this.isSharedPlayback(this.audioElement) && !isVoiceSampleUrl(this.sharedPlaybackSource)) {
      this.stopOnscreenAudio();
    } else if (this.useOffscreenAudio && this.offscreenReplyActive) {
      // Autoplay can be pending before even the first loadstart arrives.
      // Ignore callbacks until another explicit load and release the actor
      // now, since it won't receive the cancelled player's emptied event.
      this.offscreenReplyActive = false;
      this.offscreenPlaybackCancelled = true;
      this.lastAudioUrl = null;
      outputActor.send({ type: "resetPlayback" });
      this.offscreenBridge.stopAudio().catch(error => {
        logger.error("[AudioModule] Could not stop the current reply", error);
      });
    }
  }

  stopOnscreenAudio() {
    this.sharedPlaybackSource = null;
    this.cancelPendingPlayback();
    this.audioElement.pause();

    // Skip to the end to simulate the completion of the audio, preventing it from being resumed
    if (Number.isFinite(this.audioElement.duration) &&
      !isNaN(this.audioElement.duration)) {
      this.audioElement.currentTime = this.audioElement.duration;
    }
  }

  /**
   * Load an audio file into the main audio element,
   * replacing the current audio source, i.e. Pi's speech.
   *
   * To invoke this function with loose coupling to the audio module,
   * raise a "audio:load" event with the URL of the audio file to load.
   * @param {string} url
   */
  async loadAudio(audioElement, url, play = true) {
    if (url) {
      // Store the last URL for potential cache busting on reload
      this.lastAudioUrl = url;
      this.offscreenPlaybackCancelled = false;

      this.cancelPendingPlayback();

      if (this.useOffscreenAudio) {
        this.offscreenReplyActive = !isVoiceSampleUrl(url);
        await this.offscreenBridge.loadAudio(url, play);
        return;
      }
      
      // Track this explicit load independently of the URL retained for reload.
      // Stop/completion revoke the shared-player exemption; pause preserves it.
      this.sharedPlaybackSource = url;
      // Fallback to in-page audio, at the user's chosen speed (#96) and volume
      // (#117) — quiet/whisper mode plays the reply softly on top of that (#437).
      // loadTtsSource owns the src-then-rate ordering the media load algorithm
      // demands.
      const preferences = UserPreferenceModule.getInstance();
      loadTtsSource(audioElement, url, {
        volume: resolveTtsVolume({
          volume: preferences.getCachedTtsVolume(),
          quietMode: preferences.getCachedQuietMode(),
        }),
        playbackRate: preferences.getCachedTtsPlaybackRate(),
      });
      if (play) {
        const playbackController = new AbortController();
        this.pendingPlaybackController = playbackController;
        try {
          await this.playWhenBuffered(audioElement, {
            signal: playbackController.signal,
          });
          if (this.pendingPlaybackController === playbackController) {
            this.pendingPlaybackController = null;
          }
          logger.debug(`Playing audio from ${audioElement.currentSrc}`);
        } catch (error) {
          if (this.pendingPlaybackController === playbackController) {
            this.pendingPlaybackController = null;
          }
          if (error?.name === "AbortError") {
            logger.debug(
              `Playback aborted before start for ${audioElement.currentSrc}`
            );
            return;
          }
          logger.error(
            `Error playing audio from ${audioElement.currentSrc}`,
            error
          );
        }
      } else {
        try {
          audioElement.load();
          logger.debug(`Loaded audio from ${audioElement.currentSrc}`);
        } catch (error) {
          logger.error(
            `Error loading audio from ${audioElement.currentSrc}`,
            error
          );
        }
      }
    }
  }

  playWhenBuffered(audioElement, { signal } = {}) {
    return new Promise((resolve, reject) => {
      let playbackStarted = false;
      let timeoutId = null;
      const createAbortError = () => {
        if (typeof DOMException === "function") {
          return new DOMException(
            "Playback start was aborted before buffering completed.",
            "AbortError"
          );
        }
        const abortError = new Error(
          "Playback start was aborted before buffering completed."
        );
        abortError.name = "AbortError";
        return abortError;
      };
      const cleanup = () => {
        audioElement.removeEventListener("canplaythrough", onCanPlayThrough);
        audioElement.removeEventListener("error", onError);
        if (timeoutId !== null) {
          clearTimeout(timeoutId);
        }
        if (signal) {
          signal.removeEventListener("abort", onAbort);
        }
      };

      const startPlayback = () => {
        if (playbackStarted) {
          return;
        }
        if (signal?.aborted) {
          cleanup();
          reject(createAbortError());
          return;
        }
        playbackStarted = true;
        cleanup();
        try {
          const playResult = audioElement.play();
          if (playResult && typeof playResult.then === "function") {
            playResult.then(resolve).catch((error) => {
              reject(error);
            });
          } else {
            resolve();
          }
        } catch (error) {
          reject(error);
        }
      };

      const onCanPlayThrough = () => {
        startPlayback();
      };

      const onError = (event) => {
        cleanup();
        reject(event?.error || audioElement.error || event);
      };

      function onAbort() {
        cleanup();
        reject(createAbortError());
      }

      audioElement.addEventListener("canplaythrough", onCanPlayThrough);
      audioElement.addEventListener("error", onError);
      if (signal) {
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener("abort", onAbort, { once: true });
      }

      timeoutId = setTimeout(() => {
        startPlayback();
      }, INITIAL_PLAYBACK_BUFFER_TIMEOUT_MS);

      if (
        typeof HTMLMediaElement !== "undefined" &&
        audioElement.readyState >= HTMLMediaElement.HAVE_ENOUGH_DATA
      ) {
        startPlayback();
        return;
      }

      try {
        audioElement.load();
      } catch (error) {
        cleanup();
        reject(error);
      }
    });
  }

  cancelPendingPlayback() {
    if (this.pendingPlaybackController) {
      this.pendingPlaybackController.abort();
      this.pendingPlaybackController = null;
    }
  }

  /**
   * Register debug events on the audio element to track the audio lifecycle
   * This function is only informational, it does not handle any errors.
   */
  registerLifecycleDebug() {
    // Only register if we're not using offscreen audio
    if (this.useOffscreenAudio || !this.audioElement) {
      return;
    }
    
    let starttime;
    this.audioElement.onerror = (event) => {
      logger.error(
        `[audio lifecycle] Error playing audio from ${this.audioElement.currentSrc}`,
        event
      );
    };

    this.audioElement.onloadstart = () => {
      logger.debug(`[audio lifecycle] Loading audio from ${this.audioElement.currentSrc}`);
      starttime = Date.now();
    };

    // Handle successful loading and playing of the audio
    this.audioElement.onloadeddata = () => {
      const endtime = Date.now();
      const elapsedtime = (endtime - starttime) / 1000;
      logger.debug(
        `[audio lifecycle] Audio is loaded after ${elapsedtime.toFixed(1)}s from ${
          this.audioElement.currentSrc
        }`
      );
    };

    this.audioElement.oncanplay = () => {
      const endtime = Date.now();
      const elapsedtime = (endtime - starttime) / 1000;
      logger.debug(
        `[audio lifecycle] Audio is ready to play after ${elapsedtime.toFixed(1)}s from ${
          this.audioElement.currentSrc
        }`
      );
    };

    this.audioElement.oncanplaythrough = () => {
      const endtime = Date.now();
      const elapsedtime = (endtime - starttime) / 1000;
      logger.debug(
        `[audio lifecycle] Audio is ready to play through after ${elapsedtime.toFixed(1)}s from ${
          this.audioElement.currentSrc
        }`
      );
    };

    this.audioElement.onpause = () => {
      const endtime = Date.now();
      const elapsedtime = (endtime - starttime) / 1000;
      logger.debug(`[audio lifecycle] Audio playback paused after ${elapsedtime.toFixed(1)}s`);
    };

    this.audioElement.onabort = () => {
      logger.debug(`[audio lifecycle] Audio playback aborted for ${this.audioElement.currentSrc}`);
    };

    this.audioElement.onstalled = (event) => {
      const isPotentialRangeRequestFailure = 
        this.audioElement.networkState === 2 && // NETWORK_LOADING
        this.audioElement.readyState === 1 &&   // HAVE_METADATA
        this.audioElement.buffered.length === 0 &&
        this.audioElement.duration === Infinity;

      if (isPotentialRangeRequestFailure && isSafari()) {
        logger.debug('[audio lifecycle] Detected potential Safari range request failure');
        // Could potentially trigger retry here instead of waiting for error
      }
      
      const networkStates = {
        0: 'NETWORK_EMPTY',
        1: 'NETWORK_IDLE',
        2: 'NETWORK_LOADING',
        3: 'NETWORK_NO_SOURCE'
      };
      
      const bufferedRanges = Array.from(this.audioElement.buffered).map(i => ({
        start: this.audioElement.buffered.start(i),
        end: this.audioElement.buffered.end(i)
      }));
      
      logger.debug(
        `[audio lifecycle] Audio playback stalled for ${this.audioElement.currentSrc}`,
        {
          networkState: `${this.audioElement.networkState} (${networkStates[this.audioElement.networkState]})`,
          bufferedRanges,
          bufferedAhead: bufferedRanges.length > 0 ? 
            bufferedRanges[0].end - this.audioElement.currentTime : 
            0,
          readyState: this.audioElement.readyState,
          networkState: this.audioElement.networkState,
          error: this.audioElement.error?.code,
          errorMessage: this.audioElement.error?.message,
          timestamp: event.timeStamp,
          buffered: Array.from(this.audioElement.buffered).map(i => ({
            start: this.audioElement.buffered.start(i),
            end: this.audioElement.buffered.end(i)
          })),
          currentTime: this.audioElement.currentTime,
          duration: this.audioElement.duration
        }
      );
    };

    this.audioElement.onsuspend = () => {
      logger.debug(`[audio lifecycle] Audio loading suspended for ${this.audioElement.currentSrc}`);
    };

    this.audioElement.onemptied = () => {
      logger.debug(`[audio lifecycle] Audio element emptied`);
    };

    // Handle audio playback completion
    this.audioElement.onended = () => {
      const endtime = Date.now();
      const elapsedtime = (endtime - starttime) / 1000;
      logger.debug(`[audio lifecycle] Audio playback ended after ${elapsedtime.toFixed(1)}s`);
    };
  }

  /**
   * Register error events on the audio element to handle slow responses from pi.ai
   * @param {HTMLAudioElement} audioElement
   * @param {SlowResponseHandlerAdapter | InterpretedActor} actor
   */
  registerAudioErrorEvents(audio, actor) {
    // Only register if we're not using offscreen audio
    if (this.useOffscreenAudio || !audio) {
      return;
    }
    
    // Playback events already forward errors to Safari's retry machine.
    if (actor !== this.audioRetryActor) {
      this.addAudioListener(audio, "error", (event) => {
        if (isDeferredRetry(event) || this.shouldIgnoreHostPlayback(audio)) return;
        actor.send({ type: "error", source: audio.currentSrc, error: audio.error });
      });
    }

    // WebKit can stay at metadata without ever reporting an error. Give
    // this source one early retry, even if the reload stalls the same way.
    let retriedSource;
    this.addAudioListener(audio, "stalled", (event) => {
      if (isDeferredRetry(event) || this.shouldIgnoreHostPlayback(audio)) return;
      const source = audioSource(audio);
      if (actor === this.audioRetryActor &&
          (audio.paused || audio.currentTime > 0 || !source || source === retriedSource)) return;
      const isPotentialRangeRequestFailure =
        audio.networkState === 2 && // NETWORK_LOADING
        audio.readyState === 1 &&   // HAVE_METADATA
        audio.buffered.length === 0 &&
        audio.duration === Infinity;

      if (isPotentialRangeRequestFailure && isSafari()) {
        retriedSource = source;
        logger.debug('[audio lifecycle] Detected Safari range request failure, triggering retry');
        actor.send({
          type: actor === this.audioRetryActor ? "stalled" : "error",
          source: audio.currentSrc,
          detail: "Safari range request failure detected",
          error: audio.error
        });
      }
    });
  }

  /**
   * Register EventBus listeners for offscreen audio events and forward them to the audio output actor
   * This mirrors the behavior of registerAudioPlaybackEvents but for events from offscreen audio
   * Only the main audio output actor needs to respond to offscreen events - voice converter and
   * retry machines are designed specifically for in-page audio elements.
   * 
   * @param {some interpreted state machine} outputActor - The audio output actor
   */
  registerOffscreenAudioEvents(outputActor) {
    logger.debug("[AudioModule] Registering offscreen audio event listeners for output actor only");

    // Speech that isn't a reply, such as Listen anywhere, shares the player. If
    // the conversation heard it, it would skip it as the wrong voice, or believe
    // that the assistant is speaking.
    let standalone = false;
    EventBus.on("audio:offscreen:loadrequested", (detail) => {
      standalone = detail?.standalone === true;
      if (!standalone) return;
      // It takes the place of whatever reply was still loaded.
      this.offscreenReplyActive = false;
      outputActor.send({ type: "emptied" });
    }, this);

    for (const event of playbackEvents) {
      EventBus.on(`audio:offscreen:${event}`, (detail) => {
        if (standalone || this.offscreenPlaybackCancelled) return;
        if (event === "ended" || event === "error") this.offscreenReplyActive = false;
        this.forwardPlaybackEvent(outputActor, event, detail?.source || "offscreen");
      }, this);
    }
  }
}
