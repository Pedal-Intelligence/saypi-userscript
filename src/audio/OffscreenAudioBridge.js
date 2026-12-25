import { browser } from "wxt/browser";
import { logger } from "../LoggingModule.js";
import EventBus from "../events/EventBus.js";
import {
  getBrowserInfo,
  hostBlocksSpeechMedia,
  likelySupportsOffscreen,
  playsSpeechInBackgroundPage,
} from "../UserAgentModule.ts";
import { ChatbotIdentifier } from "../chatbots/ChatbotIdentifier.ts";
import { UserPreferenceModule } from "../prefs/PreferenceModule.ts";
import { resolveTtsVolume } from "../tts/quietVolume.ts";
import { SPEECH_PLAYBACK_PORT } from "./remotePlayback.ts";

/**
 * Bridge class that connects the content script to the player outside the page: the
 * offscreen document in Chrome/Edge, the background page in Firefox. Both answer the
 * same messages, so "offscreen" below covers either.
 * This class is responsible for:
 * - Detecting if the browser has a player outside the page
 * - Establishing a connection to the background script
 * - Sending audio commands to the offscreen document
 * - Receiving audio events from the offscreen document
 * - Forwarding events to the EventBus for state machines
 */
export default class OffscreenAudioBridge {
  constructor() {
    if (OffscreenAudioBridge.instance) {
      return OffscreenAudioBridge.instance;
    }

    this.initialized = false;
    this.offscreenSupported = null; // Will be set after checking via background
    this.deferredEvents = []; // Store events that arrive before initialization
    this.activeMessageIds = new Set(); // Track in-flight messages
    this.bridgeReadyNotified = false;
    
    // Set up message listener
    browser.runtime.onMessage.addListener(this._handleMessageFromBackground.bind(this));

    queueMicrotask(() => {
      void this._notifyBackgroundReady();
    });
    
    OffscreenAudioBridge.instance = this;
  }

  static getInstance() {
    if (!OffscreenAudioBridge.instance) {
      OffscreenAudioBridge.instance = new OffscreenAudioBridge();
    }
    return OffscreenAudioBridge.instance;
  }

  /**
   * Check if the browser supports offscreen documents.
   * This is a two-step process:
   * 1. Quick check based on browser type (immediate)
   * 2. Actual capability check via background (async)
   * 
   * @returns {Promise<boolean>} Promise that resolves to true if offscreen is supported
   */
  async _checkOffscreenSupport() {
    // Firefox has no offscreen API, but its background page is a document that
    // can play audio. That holds for every Firefox build, so there's no need to
    // ask the background, which may still be starting when a tab is restored.
    if (playsSpeechInBackgroundPage()) {
      logger.debug("[OffscreenAudioBridge] Speech can play in the background page");
      return true;
    }

    // Quick fail for known unsupported browsers
    if (!likelySupportsOffscreen()) {
      const browserInfo = getBrowserInfo();
      logger.debug(`[OffscreenAudioBridge] ${browserInfo.name} detected - offscreen documents not supported`, {
        browser: browserInfo.name,
        isMobile: browserInfo.isMobile,
        userAgent: browserInfo.userAgent
      });
      return false;
    }
    
    try {
      // Ask the background service worker to check if offscreen API is available
      const response = await browser.runtime.sendMessage({ 
        type: "CHECK_OFFSCREEN_SUPPORT" 
      });
      
      logger.debug(`[OffscreenAudioBridge] Offscreen support check response: ${JSON.stringify(response)}`);
      
      if (response && response.supported === true) {
        logger.debug("[OffscreenAudioBridge] Offscreen documents confirmed as supported");
        return true;
      } else {
        // If we got a response but supported is false
        logger.debug("[OffscreenAudioBridge] Offscreen documents confirmed as not supported by runtime check");
        return false;
      }
    } catch (error) {
      // If message sending failed, the background service worker might not be available
      logger.error("[OffscreenAudioBridge] Error checking offscreen support:", error);
      return false;
    }
  }

  /**
   * Initialize the bridge
   * @returns {Promise<boolean>} Promise that resolves to true if initialization was successful
   */
  async initialize() {
    if (this.initialized) {
      return this.offscreenSupported;
    }
    
    // Check if offscreen is supported first
    if (this.offscreenSupported === null) {
      this.offscreenSupported = await this._checkOffscreenSupport();
    }
    
    if (!this.offscreenSupported) {
      logger.debug("[OffscreenAudioBridge] Offscreen not supported, bridge initialization skipped");
      this.initialized = true;
      return false;
    }
    
    this.initialized = true;
    logger.debug("[OffscreenAudioBridge] Bridge initialized (using direct messaging)");
    
    // Process any deferred events
    this._processDeferredEvents();
    return true;
  }

  async _notifyBackgroundReady() {
    if (this.bridgeReadyNotified) {
      return;
    }
    try {
      await browser.runtime.sendMessage({ type: "AUDIO_BRIDGE_READY" });
      this.bridgeReadyNotified = true;
      logger.debug("[OffscreenAudioBridge] Notified background that audio bridge is ready");
    } catch (error) {
      logger.warn("[OffscreenAudioBridge] Failed to notify background of readiness", error);
      // Retry after a short delay to handle transient service worker startup delays
      setTimeout(() => {
        this.bridgeReadyNotified = false;
        void this._notifyBackgroundReady();
      }, 250);
    }
  }

  /**
   * Process any events that were received before initialization
   */
  _processDeferredEvents() {
    if (this.deferredEvents.length > 0) {
      logger.debug(`[OffscreenAudioBridge] Processing ${this.deferredEvents.length} deferred events`);
      
      for (const { type, detail } of this.deferredEvents) {
        this._sendMessageToOffscreen(type, detail);
      }
      
      this.deferredEvents = [];
    }
  }

  /**
   * Handle messages from the background script
   * @param {Object} message The message from the background script
   * @param {Object} sender The sender of the message
   * @param {Function} sendResponse Function to send a response
   * @returns {boolean} Whether we'll send a response asynchronously
   */
  _handleMessageFromBackground(message, sender, sendResponse) {
    if (!message || !message.type) {
      return false;
    }
    
    // Only process audio-related messages - ignore VAD messages to prevent conflicts
    const isAudioMessage = message.type.startsWith("AUDIO_") || message.type.startsWith("OFFSCREEN_AUDIO_");
    const isPermissionMessage = message.type === "MICROPHONE_PERMISSION_RESPONSE";
    
    if (!isAudioMessage && !isPermissionMessage) {
      // Ignore VAD messages and other non-audio messages - they should go to OffscreenVADClient
      return false;
    }
    
    // Log receipt of the message
    logger.debug(`[OffscreenAudioBridge] Received message: ${message.type}`, {
      origin: message.origin || 'unknown',
      timestamp: Date.now()
    });
    
    // Forward audio events to the EventBus
    if (message.type.startsWith("AUDIO_")) {
      const eventType = message.type.replace("AUDIO_", "").toLowerCase();
      logger.debug(`[OffscreenAudioBridge] Received audio event: ${eventType}`);
      
      // Map offscreen audio events to EventBus events that mirror the audio element events
      // This ensures consistency with registerAudioPlaybackEvents in AudioModule
      let eventBusEvent = null;
      let eventDetail = message.detail || {};
      
      switch (eventType) {
        // Events that include source information (matching sourcedEvents in registerAudioPlaybackEvents)
        case "loadstart":
        case "play":
        case "playing":
        case "error":
          eventBusEvent = `audio:offscreen:${eventType}`;
          // Ensure source is included in detail
          if (!eventDetail.source && message.source) {
            eventDetail.source = message.source;
          }
          break;
          
        // Standard events (matching events array in registerAudioPlaybackEvents)  
        case "loadedmetadata":
        case "canplaythrough":
        case "pause":
        case "ended":
        case "seeked":
        case "emptied":
          eventBusEvent = `audio:offscreen:${eventType}`;
          break;
          
        // Handle other audio events with a generic pattern
        default:
          eventBusEvent = `audio:offscreen:${eventType}`;
      }
      
      if (eventBusEvent) {
        logger.debug(`[OffscreenAudioBridge] Emitting EventBus event: ${eventBusEvent}`);
        EventBus.emit(eventBusEvent, eventDetail);
      }
      
      return false; // No async response
    } else if (message.type.startsWith("OFFSCREEN_AUDIO_")) {
      // Handle offscreen audio responses
      const responseType = message.type.replace("OFFSCREEN_AUDIO_", "").toLowerCase();
      logger.debug(`[OffscreenAudioBridge] Received offscreen response: ${responseType}`, 
        message.payload ? { success: message.payload.success } : {});
      
      // If this is a response to a message we sent, mark it as received
      if (message.messageId && this.activeMessageIds.has(message.messageId)) {
        this.activeMessageIds.delete(message.messageId);
      }
      
      // If there's an error, emit it to the EventBus
      if (message.payload && message.payload.error) {
        logger.error(`[OffscreenAudioBridge] Error from offscreen: ${message.payload.error}`);
        this._emitAudioErrorEvent(responseType, message.payload.error);
      }
      
      return false; // No async response
    } else if (message.type === "MICROPHONE_PERMISSION_RESPONSE") {
      // Handle microphone permission responses (may be relevant for audio functionality)
      logger.debug(`[OffscreenAudioBridge] Received permission response: ${message.granted}`);
      
      // You could emit this to EventBus if other components need to know about permission status
      EventBus.emit("microphonePermission", { 
        granted: message.granted, 
        error: message.error 
      });
      
      return false; // No async response
    }
    
    return false; // No async response
  }

  /**
   * Generate a unique message ID
   * @returns {string} A unique message ID
   */
  _generateMessageId() {
    return `audio-msg-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
  }

  /**
   * Send a message to the offscreen document via background
   * @param {string} type The message type
   * @param {Object} detail Additional message details
   * @returns {Promise<boolean>} Promise that resolves to true if message was sent successfully
   */
  async _sendMessageToOffscreen(type, detail = {}) {
    if (!this.initialized) {
      // Store the event to be processed after initialization
      this.deferredEvents.push({ type, detail });
      const initSuccess = await this.initialize();
      
      // If initialization failed and this is a critical audio message, emit an error event
      if (!initSuccess && type.startsWith("AUDIO_")) {
        this._emitAudioErrorEvent(type, "Offscreen initialization failed");
        return false;
      }
      
      return initSuccess;
    }
    
    if (!this.offscreenSupported) {
      // If offscreen is not supported, we can't send messages
      logger.debug(`[OffscreenAudioBridge] Offscreen not supported, cannot send ${type}`);
      
      // For audio messages, emit an error event so the UI can handle it
      if (type.startsWith("AUDIO_")) {
        this._emitAudioErrorEvent(type, "Offscreen not supported in this browser");
      }
      
      return false;
    }
    
    // Generate a unique ID for this message
    const messageId = this._generateMessageId();
    this.activeMessageIds.add(messageId);
    
    // Format the message for the background script
    const message = {
      type,
      messageId,
      source: "content-script",
      timestamp: Date.now(),
      ...detail
    };
    
    logger.debug(`[OffscreenAudioBridge] 📤 Sending message to background: ${type}`, {
      messageId,
      messageDetails: JSON.stringify(message),
      timestamp: Date.now()
    });
    
    try {
      // Set up a timeout for message sending
      const timeout = 5000; // 5 seconds
      
      // Create a promise that resolves when the message is sent
      const sendPromise = (async () => {
        try {
          const response = await browser.runtime.sendMessage(message);
          // Only the background page answers for the player itself. Chrome's
          // reply just says that the message was passed on.
          if (response?.success === false) throw new Error(response.error);
        } catch (error) {
          const err = error instanceof Error ? error : new Error(String(error));
          throw new Error(`Failed to send message: ${err.message}`);
        }
      })();

      // Create a promise that rejects after the timeout
      const timeoutPromise = new Promise((_, reject) => {
        setTimeout(() => {
          reject(new Error(`Message sending timed out after ${timeout}ms`));
        }, timeout);
      });

      // Race the promises
      await Promise.race([sendPromise, timeoutPromise]);
      
      logger.debug(`[OffscreenAudioBridge] ✅ Message ${type} (ID: ${messageId}) sent successfully`);
      return true;
    } catch (error) {
      logger.error(`[OffscreenAudioBridge] ❌ Error sending message ${type}:`, error);
      
      // Clean up the message ID
      this.activeMessageIds.delete(messageId);
      
      // If this is an audio message, emit an error event
      if (type.startsWith("AUDIO_")) {
        this._emitAudioErrorEvent(type, `Failed to send message: ${error.message || "Unknown error"}`);
      }
      
      return false;
    }
  }

  /**
   * Emit an audio error event to the EventBus so that UI components can handle it
   * @param {string} requestType The original request type that failed
   * @param {string} errorMessage The error message
   */
  _emitAudioErrorEvent(requestType, errorMessage) {
    // Map request types to appropriate error information
    let errorContext;
    
    switch (requestType) {
      case "AUDIO_PLAY_REQUEST":
        errorContext = "playing audio";
        break;
      case "AUDIO_PAUSE_REQUEST":
        errorContext = "pausing audio";
        break;
      case "AUDIO_RESUME_REQUEST":
        errorContext = "resuming audio";
        break;
      case "AUDIO_STOP_REQUEST":
        errorContext = "stopping audio";
        break;
      default:
        errorContext = "audio operation";
    }
    
    const errorDetail = {
      source: "OffscreenAudioBridge",
      message: `Error ${errorContext}: ${errorMessage}`,
      originalRequest: requestType,
      timestamp: Date.now()
    };
    
    logger.error(`[OffscreenAudioBridge] ${errorDetail.message}`);
    
    // Emit an error event that UI components can listen for
    EventBus.emit("error", errorDetail);
  }

  /**
   * Load an audio file in the offscreen document
   * @param {string} url The URL of the audio file to load
   * @param {boolean} autoPlay Whether to play the audio immediately after loading
   * @param {{standalone?: boolean, playbackRate?: number}} options `standalone` is speech
   *   that isn't a chat reply. It also reports its progress. See playSpeechUrl.ts.
   * @returns {Promise<boolean>} Promise that resolves to true if message was sent successfully
   */
  async loadAudio(url, autoPlay = true, { standalone = false, playbackRate: chosenRate } = {}) {
    // One player: whoever was using it from this page has now lost it.
    EventBus.emit("audio:offscreen:loadrequested", { url, standalone });
    if (!url) {
      logger.error("[OffscreenAudioBridge] No URL provided for loadAudio");
      this._emitAudioErrorEvent("AUDIO_LOAD_REQUEST", "No URL provided");
      return false;
    }
    
    // The user's chosen volume (#117), attenuated further by quiet/whisper mode
    // (#437), and their chosen speed (#96). Both ride every load request: the
    // offscreen <audio> element is shared by all tabs, so it must be told what
    // THIS tab wants rather than keeping whatever the last one left.
    const preferences = UserPreferenceModule.getInstance();
    const volume = resolveTtsVolume({
      volume: preferences.getCachedTtsVolume(),
      quietMode: preferences.getCachedQuietMode(),
    });
    const playbackRate = chosenRate ?? preferences.getCachedTtsPlaybackRate();
    if (playsSpeechInBackgroundPage()) this._holdPlaybackLifetime();
    return await this._sendMessageToOffscreen("AUDIO_LOAD_REQUEST", {
      url, autoPlay, volume, playbackRate, ...(standalone && { reportProgress: true }),
    });
  }

  /**
   * Hold a port open so the background page notices when this document goes away.
   *
   * The background player outlives every tab. Closing the tab, navigating away and
   * a crashed content process all drop the port, and the player then stops. Without
   * it, speech would carry on with no page left to pause it.
   */
  _holdPlaybackLifetime() {
    if (this.playbackPort) return;
    let port;
    try {
      port = browser.runtime.connect({ name: SPEECH_PLAYBACK_PORT });
    } catch (error) {
      // The extension was updated under this page. The load itself fails too,
      // and reports it.
      logger.warn("[OffscreenAudioBridge] Could not reach the background page", error);
      return;
    }
    const release = () => {
      window.removeEventListener("pagehide", onPageHide);
      if (this.playbackPort === port) this.playbackPort = null;
    };
    const onPageHide = (event) => {
      release();
      port.disconnect();
      // The page may come back from the back/forward cache. Its reply has
      // stopped for good, so it mustn't return believing it is still speaking.
      if (event.persisted) EventBus.emit("audio:offscreen:ended", {});
    };
    window.addEventListener("pagehide", onPageHide);
    port.onDisconnect.addListener(() => {
      release();
      // Firefox killed or restarted the extension, and the player went with it.
      EventBus.emit("audio:offscreen:ended", { lost: true });
    });
    this.playbackPort = port;
  }

  /**
   * Load and play an audio file in the offscreen document
   * @param {string} url The URL of the audio file to play
   * @returns {Promise<boolean>} Promise that resolves to true if message was sent successfully
   */
  async playAudio(url) {
    if (url) {
      // If URL is provided, load and play
      return await this.loadAudio(url, true);
    } else {
      // If no URL, assume we're playing an already loaded audio
      return await this._sendMessageToOffscreen("AUDIO_PLAY_REQUEST");
    }
  }

  /**
   * Pause currently playing audio
   * @returns {Promise<boolean>} Promise that resolves to true if message was sent successfully
   */
  async pauseAudio() {
    logger.debug("[OffscreenAudioBridge] [pauseAudio] Pausing audio");
    return await this._sendMessageToOffscreen("AUDIO_PAUSE_REQUEST");
  }

  /**
   * Resume paused audio
   * @returns {Promise<boolean>} Promise that resolves to true if message was sent successfully
   */
  async resumeAudio() {
    return await this._sendMessageToOffscreen("AUDIO_RESUME_REQUEST");
  }

  /**
   * Change the speed of whatever this page has loaded, without touching the saved preference
   * @param {number} playbackRate
   * @returns {Promise<boolean>} Promise that resolves to true if message was sent successfully
   */
  async setPlaybackRate(playbackRate) {
    return await this._sendMessageToOffscreen("AUDIO_SPEED_REQUEST", { playbackRate });
  }

  /**
   * Stop audio playback completely
   * @returns {Promise<boolean>} Promise that resolves to true if message was sent successfully
   */
  async stopAudio() {
    return await this._sendMessageToOffscreen("AUDIO_STOP_REQUEST");
  }
  
  /**
   * Whether this browser has a player outside the page, on any site.
   * @returns {Promise<boolean>}
   */
  async canPlayOutsidePage() {
    if (this.offscreenSupported === null) {
      this.offscreenSupported = await this._checkOffscreenSupport();
    }
    return this.offscreenSupported;
  }

  /**
   * Whether replies on this chat site should play outside the page.
   *
   * Always in Chrome/Edge. In Firefox only where the site's CSP leaves no choice:
   * elsewhere the page's own player works, and Pi's voice handover relies on it.
   * @returns {Promise<boolean>}
   */
  async isSupported() {
    if (playsSpeechInBackgroundPage() && !hostBlocksSpeechMedia(ChatbotIdentifier.identifyChatbot())) {
      return false;
    }
    return this.canPlayOutsidePage();
  }
} 
