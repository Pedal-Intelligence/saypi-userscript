import { logger } from '../LoggingModule';
import { VADStatusIndicator } from '../ui/VADStatusIndicator';
import getMessage from '../i18n';
import { VADClientInterface, VADClientCallbacks } from './VADClientInterface';
import { sanitizeMessageForLogs } from '../offscreen/media_coordinator';
import { FOCUS_LEVEL_BATCH_SIZE, reportFocusLevel, watchFocusLevelDemand } from "./focusLevel";

logger.debug("[SayPi OffscreenVADClient] Client loaded.");

/**
 * Logs transfer delays based on threshold values
 * @param captureTimestamp - When the audio was originally captured
 * @param receiveTimestamp - When the client received the data
 * @param description - Description of what's being measured
 */
function logTransferDelay(captureTimestamp: number, receiveTimestamp: number, description: string = "transfer"): void {
  const delay = receiveTimestamp - captureTimestamp;
  
  if (delay > 500) {
    logger.warn(`[SayPi OffscreenVADClient] High ${description} delay: ${delay}ms from capture to client receipt`);
  } else if (delay > 200) {
    logger.info(`[SayPi OffscreenVADClient] Elevated ${description} delay: ${delay}ms from capture to client receipt`);
  }
}

// Only used for request/response matching on the extension's internal channel.
const requestId = () => crypto.randomUUID?.() ?? `${Date.now()}-${Math.random()}`;

export class OffscreenVADClient implements VADClientInterface {
  private port: chrome.runtime.Port;
  private callbacks: VADClientCallbacks = {};
  private isPortConnected: boolean = true;
  // Whether a VAD session is currently active (between start() and stop()/destroy()).
  // Used to tell a genuine mid-call port loss apart from a routine idle recycle.
  private isActive: boolean = false;
  // Offscreen replies route by tab, which can outlive a call. Match the exact
  // recording, even across a pause/resume on the same connection.
  private initMessageId?: string;
  private startMessageId?: string;
  private stopWatchingLevels?: () => void;
  private levelsUntilRenewal = 0;
  // The options (preset) of the last initialize(), re-sent with every start: the offscreen
  // document may have auto-shut-down while idle, and the one START re-creates must build the
  // VAD with the same preset rather than a fallback (#655).
  private initOptions: any = {};
  private statusIndicator: VADStatusIndicator;

  constructor() {
    logger.debug("[SayPi OffscreenVADClient] Constructor called.");
    this.port = chrome.runtime.connect({ name: "vad-content-script-connection" });
    logger.debug("[SayPi OffscreenVADClient] Port established?", this.port);
    this.statusIndicator = new VADStatusIndicator();
    this.setupListeners();
  }

  private setupListeners(): void {
    const port = this.port;
    port.onMessage.addListener((message: any) => {
      if (port !== this.port || !this.isPortConnected) return;
      if ((message.type === "VAD_SPEECH_START" || message.type === "VAD_SPEECH_END" || message.type === "VAD_MISFIRE") &&
          (!this.isActive || !this.startMessageId || message.requestMessageId !== this.startMessageId)) return;
      if (message.requestMessageId && message.requestMessageId !== this.initMessageId &&
          message.type.startsWith("OFFSCREEN_VAD_INITIALIZE_REQUEST_")) return;
      if (message.requestMessageId && message.requestMessageId !== this.startMessageId &&
          (message.type === "VAD_INPUT_LOST" || message.type === "VAD_PREEMPTED" ||
           message.type.startsWith("OFFSCREEN_VAD_START_REQUEST_"))) return;
      const receiveTimestamp = Date.now();
      
      if(message.type !== "VAD_FRAME_PROCESSED") {
        // frame processed messages are too chatty, so we don't log them
        const sanitizedMessage = sanitizeMessageForLogs(message);
        logger.debug("[SayPi OffscreenVADClient] Received message from background:", sanitizedMessage);
      }
      if (message.origin !== "offscreen-document") {
        // console.warn("[SayPi OffscreenVADClient] Ignoring message not from offscreen document via background:", message);
        return;
      }

      // Ignore audio messages - they should be handled by OffscreenAudioBridge
      if (message.type.startsWith("AUDIO_") || message.type.startsWith("OFFSCREEN_AUDIO_")) {
        logger.debug("[SayPi OffscreenVADClient] Ignoring audio message (should go to OffscreenAudioBridge):", message.type);
        return;
      }

      // Synthetic audio acknowledgements only exist in the development harness.
      if (import.meta.env.DEV && (
        message.type === "OFFSCREEN_VAD_USE_SYNTHETIC_AUDIO_RESPONSE" ||
        message.type === "OFFSCREEN_VAD_USE_SYNTHETIC_AUDIO_ERROR"
      )) return;

      switch (message.type) {
        case "VAD_SPEECH_START":
          this.statusIndicator.updateStatus(getMessage('vadStatusListening'), getMessage('vadDetailSpeechDetected'));
          this.callbacks.onSpeechStart?.();
          break;
        case "VAD_SPEECH_END":
          this.statusIndicator.updateStatus(getMessage('vadStatusProcessing'), getMessage('vadDetailSpeechEndedDuration', message.duration.toString()), 'ready');
          
          const speechDuration = message.duration;
          const captureTimestamp = message.captureTimestamp || 0;

          // Convert the array back to Float32Array
          const rawAudioData = new Float32Array(message.audioData || []);
          const frameCount = message.frameCount || rawAudioData.length;
          const frameRate = 16000;
          const duration = frameCount / frameRate;
          
          // Only log basic information at debug level
          logger.debug(`[SayPi OffscreenVADClient] Speech duration: ${speechDuration}ms, Frame count: ${frameCount}, Frame rate: ${frameRate}, Duration: ${duration}s`);
          
          // Log transfer delays only if they exceed thresholds
          logTransferDelay(captureTimestamp, receiveTimestamp);

          // Pass the reconstructed Float32Array's buffer as ArrayBuffer
          this.callbacks.onSpeechEnd?.({
            duration: message.duration,
            audioBuffer: rawAudioData.buffer,
            captureTimestamp: captureTimestamp,
            clientReceiveTimestamp: receiveTimestamp,
            // #420 — forward the VAD's per-segment speech-probability stats instead of
            // dropping them at this boundary (the gap the issue identifies).
            peakSpeechProb: message.peakSpeechProb,
            meanSpeechProb: message.meanSpeechProb,
            speechFrameCount: message.speechFrameCount,
          });
          break;
        case "VAD_MISFIRE": {
          // #420 — an admission-gate drop heard speech-like audio that was just too
          // faint to transcribe; "Non-speech audio detected" would be self-contradictory,
          // so show a distinct detail and surface the drop in the content-script log.
          const isGateDrop =
            typeof message.reason === "string" && message.reason.startsWith("admission-gate");
          const misfireDetail = isGateDrop
            ? getMessage('vadDetailAudioTooFaint')
            : getMessage('vadDetailNonSpeechAudioDetected');
          this.statusIndicator.updateStatus(getMessage('vadStatusMisfire'), misfireDetail, 'ready');
          if (isGateDrop) {
            logger.info(
              `[SayPi OffscreenVADClient] Admission gate dropped a segment (${message.reason}): ` +
              `peak=${message.peakSpeechProb}, speechFrames=${message.speechFrameCount}.`
            );
          }
          this.callbacks.onVADMisfire?.({
            reason: message.reason,
            peakSpeechProb: message.peakSpeechProb,
            meanSpeechProb: message.meanSpeechProb,
            speechFrameCount: message.speechFrameCount,
          });
          break;
        }
        case "VAD_FRAME_PROCESSED":
          // Level-only updates have their own cadence. Keep the existing probability
          // callback and its trailing debounce independent of the animation.
          if (message.probabilities) this.callbacks.onFrameProcessed?.(message.probabilities);
          if (this.levelsUntilRenewal > 0 && message.focusLevel !== undefined) {
            if (--this.levelsUntilRenewal === 0) this.requestFocusLevels(true);
            reportFocusLevel(message.focusLevel);
          }
          break;
        case "VAD_INPUT_LOST":
          if (this.isActive && message.requestMessageId === this.startMessageId) {
            this.endSession();
            this.callbacks.onInputLost?.();
          }
          break;
        case "VAD_ERROR":
          this.statusIndicator.updateStatus(getMessage('vadStatusError'), message.error || getMessage('vadDetailUnknownVADError'));
          this.callbacks.onError?.(message.error || getMessage('vadDetailUnknownVADError'));
          break;
        case "VAD_PREEMPTED":
          // Another tab claimed the single shared offscreen mic (#320). This is an
          // orderly handoff, NOT an error: show a calm "voice moved" status and let
          // the call tear down cleanly via onPreempted. Clear isActive so a later
          // idle port recycle isn't misreported as a mid-call failure.
          this.endSession();
          this.statusIndicator.updateStatus(getMessage('vadStatusPreempted'), getMessage('vadDetailVoiceMovedToOtherTab'));
          this.callbacks.onPreempted?.();
          break;
        case "OFFSCREEN_VAD_INITIALIZE_REQUEST_RESPONSE":
          if (message.payload.success) {
            const mode = message.payload.mode;
            const detailMessage = mode && mode !== 'N/A' ? getMessage('vadDetailInitializedMode', mode) : getMessage('vadDetailInitializedModeNA');
            this.statusIndicator.updateStatus(getMessage('vadStatusReady'), detailMessage);
          } else {
            const detail = message.payload.error ? getMessage('vadDetailInitError', message.payload.error) : getMessage('vadDetailInitErrorUnknown');
            this.statusIndicator.updateStatus(getMessage('vadStatusFailed'), detail);
          }
          this.callbacks.onInitialized?.(message.payload.success, message.payload.error, message.payload.mode);
          break;
        case "OFFSCREEN_VAD_INITIALIZE_REQUEST_ERROR":
            const initPromiseErrorDetail = message.payload.error ? getMessage('vadDetailInitError', message.payload.error) : getMessage('vadDetailInitErrorPromise');
            this.statusIndicator.updateStatus(getMessage('vadStatusFailed'), initPromiseErrorDetail);
            this.callbacks.onInitialized?.(false, message.payload.error || getMessage('vadDetailInitErrorPromise'));
            break;
        case "OFFSCREEN_VAD_START_REQUEST_RESPONSE":
          if (message.payload.success) {
            this.statusIndicator.updateStatus(getMessage('vadStatusReady'), getMessage('vadDetailWaitingForSpeech'));
          } else {
            const detail = message.payload.error ? getMessage('vadDetailStartError', message.payload.error) : getMessage('vadDetailStartErrorUnknown');
            this.statusIndicator.updateStatus(getMessage('vadStatusFailed'), detail);
          }
          this.callbacks.onStarted?.(message.payload.success, message.payload.error);
          break;
        case "OFFSCREEN_VAD_START_REQUEST_ERROR":
            const startPromiseErrorDetail = message.payload.error ? getMessage('vadDetailStartError', message.payload.error) : getMessage('vadDetailStartErrorPromise');
            this.statusIndicator.updateStatus(getMessage('vadStatusFailed'), startPromiseErrorDetail);
            this.callbacks.onStarted?.(false, message.payload.error || getMessage('vadDetailStartErrorPromise'));
            break;
        case "OFFSCREEN_VAD_STOP_REQUEST_RESPONSE":
          if (message.payload.success) {
            this.statusIndicator.updateStatus(getMessage('vadStatusStopped'), getMessage('vadDetailVADProcessingStopped'), 'hide');
          } else {
            const detail = message.payload.error ? getMessage('vadDetailStopError', message.payload.error) : getMessage('vadDetailStopErrorUnknown');
            this.statusIndicator.updateStatus(getMessage('vadStatusFailed'), detail);
          }
          this.callbacks.onStopped?.(message.payload.success, message.payload.error);
          break;
        case "OFFSCREEN_VAD_STOP_REQUEST_ERROR":
            const stopPromiseErrorDetail = message.payload.error ? getMessage('vadDetailStopError', message.payload.error) : getMessage('vadDetailStopErrorPromise');
            this.statusIndicator.updateStatus(getMessage('vadStatusFailed'), stopPromiseErrorDetail);
            this.callbacks.onStopped?.(false, message.payload.error || getMessage('vadDetailStopErrorPromise'));
            break;
        case "OFFSCREEN_VAD_DESTROY_REQUEST_RESPONSE":
          this.statusIndicator.updateStatus(getMessage('vadStatusDestroyed'), getMessage('vadDetailVADServiceShutdown'), 'hide');
          logger.info("[SayPi OffscreenVADClient] VAD destroyed in offscreen:", message.payload);
          break;
        default:
          logger.warn("[SayPi OffscreenVADClient] Received unknown message type:", message.type);
      }
    });

    port.onDisconnect.addListener(() => {
      if (port !== this.port || !this.isPortConnected) return;
      this.isPortConnected = false;
      // No response can arrive on this port now. Let a pending acquisition
      // settle so the next attempt can connect to a new worker.
      this.callbacks.onInitialized?.(false, getMessage("vadDetailVADServiceDisconnected"));
      const wasActive = this.isActive;
      this.endSession();

      if (wasActive) {
        // The port dropped mid-session (during a live call). This genuinely
        // interrupts voice input, so surface it to the user and the error callback.
        logger.warn("[SayPi OffscreenVADClient] Port disconnected during an active VAD session.");
        this.statusIndicator.updateStatus(getMessage('vadStatusError'), getMessage('vadDetailVADServiceDisconnected'));
        this.callbacks.onError?.(getMessage('vadDetailVADServiceDisconnected'));
        this.callbacks.onInputLost?.();
      } else {
        // Idle disconnect: Chrome recycled the MV3 service worker / offscreen
        // document while no call was active. This is expected and self-healing —
        // initialize() transparently re-establishes the port on the next call —
        // so don't alarm the user with a persistent "Try reloading" error.
        logger.debug("[SayPi OffscreenVADClient] Port disconnected while idle; will reconnect on next use.");
        this.statusIndicator.hide();
      }
    });
  }

  private requestFocusLevels(enabled: boolean): void {
    // Renew only on receipt, with a few frames left for the round trip. No timer.
    this.levelsUntilRenewal = enabled ? FOCUS_LEVEL_BATCH_SIZE - 8 : 0;
    try {
      this.port.postMessage({ type: "VAD_SET_FOCUS_LEVEL", enabled });
    } catch {
      // The port disconnect handler owns session errors. This request is optional.
      this.levelsUntilRenewal = 0;
    }
  }

  private endSession(): void {
    this.isActive = false;
    this.callbacks.onStarted?.(false);
    this.levelsUntilRenewal = 0;
    this.stopWatchingLevels?.();
    this.stopWatchingLevels = undefined;
  }

  private sendMessage(message: any): boolean {
    if (this.isPortConnected && this.port) {
      try {
        this.port.postMessage(message);
        return true;
      } catch (error: any) {
        logger.error("[SayPi OffscreenVADClient] Error posting message to port:", error, message);
        this.statusIndicator.updateStatus(getMessage('vadStatusError'), getMessage('vadDetailCommLinkFailed'));
        this.callbacks.onError?.(getMessage('vadDetailCommLinkFailed'));
        if (error.message.includes("Attempting to use a disconnected port object")) {
            this.isPortConnected = false;
        }
      }
    } else {
      logger.error("[SayPi OffscreenVADClient] Port not connected. Cannot send message:", message);
      this.statusIndicator.updateStatus(getMessage('vadStatusError'), getMessage('vadDetailVADServiceNotConnected'));
      this.callbacks.onError?.(getMessage('vadDetailVADServiceNotConnected'));
    }
    return false;
  }

  public initialize(options: any = {}): Promise<{ success: boolean, error?: string, mode?: string }> {
    this.initOptions = options;
    this.initMessageId = requestId();
    this.startMessageId = undefined;
    // If port is not connected or doesn't exist, establish a new connection
    if (!this.port || !this.isPortConnected) {
      logger.debug("[SayPi OffscreenVADClient] Port was disconnected or not initialized. Reconnecting...");
      try {
        this.port = chrome.runtime.connect({ name: "vad-content-script-connection" });
        this.isPortConnected = true;
        this.setupListeners(); // Re-attach listeners to the new port
        logger.debug("[SayPi OffscreenVADClient] New port established and listeners set up.");
      } catch (e) {
        logger.error("[SayPi OffscreenVADClient] Failed to re-establish port connection:", e);
        this.statusIndicator.updateStatus(getMessage('vadStatusError'), getMessage('vadDetailFailedToReconnectVADService'));
        // Immediately reject the promise if port cannot be re-established
        return Promise.resolve({ success: false, error: getMessage('vadDetailFailedToReconnectVADService') });
      }
    }

    this.statusIndicator.updateStatus(getMessage('vadStatusInitializing'), getMessage('vadDetailRequestingVADSetup'));
    return new Promise((resolve) => {
      this.callbacks.onInitialized = (success, error, mode) => {
        this.callbacks.onInitialized = undefined;
        resolve({ success, error, mode });
      };
      if (!this.sendMessage({ type: "VAD_INITIALIZE_REQUEST", messageId: this.initMessageId, options })) {
        this.callbacks.onInitialized?.(false, getMessage("vadDetailVADServiceDisconnected"));
      }
    });
  }

  public start(): Promise<{ success: boolean, error?: string }> {
    this.startMessageId = requestId();
    this.isActive = true;
    this.statusIndicator.updateStatus(getMessage('vadStatusStarting'), getMessage('vadDetailActivatingMicrophone'));
    return new Promise((resolve) => {
      this.callbacks.onStarted = (success, error) => {
        this.callbacks.onStarted = undefined;
        // If the start never succeeded, the session isn't really active. Clear the
        // flag so a later idle port recycle isn't misreported as a mid-call failure.
        if (!success && this.isActive) this.endSession();
        else if (this.isActive) {
          this.stopWatchingLevels = watchFocusLevelDemand(enabled => this.requestFocusLevels(enabled));
        }
        resolve({ success, error });
      };
      if (!this.sendMessage({ type: "VAD_START_REQUEST", options: this.initOptions, messageId: this.startMessageId })) {
        this.callbacks.onStarted?.(false, getMessage("vadDetailVADServiceDisconnected"));
      }
    });
  }

  public stop(): Promise<{ success: boolean, error?: string }> {
    this.endSession();
    if (!this.isPortConnected) return Promise.resolve({ success: true });
    this.statusIndicator.updateStatus(getMessage('vadStatusStopping'), getMessage('vadDetailDeactivatingMicrophone'));
    return new Promise((resolve) => {
      this.callbacks.onStopped = (success, error) => resolve({ success, error });
      this.sendMessage({ type: "VAD_STOP_REQUEST" });
    });
  }

  public destroy(): void {
    this.endSession();
    if (!this.isPortConnected) {
      // An idle service worker recycle already closed this connection.
      this.statusIndicator.hide();
      return;
    }
    this.statusIndicator.updateStatus(getMessage('vadStatusShuttingDown'), getMessage('vadDetailReleasingVADResources'), 'hide');
    this.sendMessage({ type: "VAD_DESTROY_REQUEST" });
    if (this.isPortConnected && this.port) {
        try {
            this.port.disconnect();
        } catch (e) {
            console.warn("[SayPi OffscreenVADClient] Error during explicit port disconnect:", e);
        }
    }
    this.isPortConnected = false;
  }

  // Register VAD event callbacks
  public on(eventName: keyof VADClientCallbacks, callback: Function): void {
    // Register VAD event callback unconditionally
    // @ts-ignore
    this.callbacks[eventName] = callback;
  }
} 
