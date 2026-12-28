import { browser } from "wxt/browser";
import { logger } from "../LoggingModule.js";
import { PLAYBACK_OWNER_REQUEST, type PlaybackOwner } from "../audio/remotePlayback";

export const OFFSCREEN_DOCUMENT_PATH = "offscreen.html";

/** The offscreen document answers this at once, unless it has crashed. */
const OWNER_ANSWER_MS = 1000;

class OffscreenManager {
  private readonly ownerIds = new WeakMap<browser.runtime.Port, string>();
  private creating?: Promise<void>;
  private portMap: Map<number, browser.runtime.Port> = new Map(); // tabId to Port
  private lastOffscreenExistsLog = 0;
  private readonly offscreenExistsThrottleMs = 30000;
  private lastVadEventByTab: Map<number, { type: string; loggedAt: number }> = new Map();
  private pendingAudioMessages: Map<string, {
    type: string;
    tabId?: number;
    url?: string;
    dispatchedAt: number;
  }> = new Map();

  async hasDocument(): Promise<boolean> {
    // Check if browser.offscreen exists first
    if (!browser.offscreen) {
      logger.debug("[OffscreenManager] browser.offscreen API not available in this browser");
      return false;
    }
    
    if (typeof browser.offscreen.hasDocument === 'function') {
      try {
        return await browser.offscreen.hasDocument();
      } catch (error) {
        logger.warn("[OffscreenManager] Error calling browser.offscreen.hasDocument:", error);
        return false;
      }
    }
    
    // Fallback if hasDocument is not available (e.g., older Chrome versions or different environment)
    // This is a rough heuristic; a more robust check might involve trying to send a message
    // and seeing if it fails, or maintaining an internal state variable.
    // For now, we'll rely on our internal state tracking if the API isn't there.
    // This part might need refinement based on testing.
    logger.debug("[OffscreenManager] browser.offscreen.hasDocument API not available. Relying on internal state.");
    // A simple internal check if we've attempted creation.
    // This doesn't confirm the document *still* exists if closed externally.
    return !!this.creating; // A proxy for "attempted to create"
  }

  /**
   * Number of live content-script <-> service-worker ports currently registered
   * (one per connected tab). Read-only. Used by the Layer-3 #308 regression net
   * to assert that an idle offscreen auto-shutdown closes the document WITHOUT
   * evicting the live ports (routing of a subsequent VAD_SPEECH_END is
   * portMap.get(tabId), so a surviving port is what keeps routing working).
   */
  public getConnectedTabCount(): number {
    return this.portMap.size;
  }

  private async setupOffscreenDocument(): Promise<void> {
    // Check if browser.offscreen is available
    if (!browser.offscreen) {
      throw new Error("Offscreen documents API not available in this browser");
    }
    
    const exists = await this.hasDocument();
    // Chrome can report existence before createDocument resolves and the message
    // listener is ready. Check after the await: another caller may also have
    // started creation while this existence query was pending.
    if (this.creating) {
      await this.creating;
      return;
    }

    if (exists) {
      const now = Date.now();
      if (now - this.lastOffscreenExistsLog > this.offscreenExistsThrottleMs) {
        logger.debug("[OffscreenManager] Reusing existing offscreen document for media coordination.", {
          connectedTabs: Array.from(this.portMap.keys()),
          pendingAudio: this.pendingAudioMessages.size
        });
        this.lastOffscreenExistsLog = now;
      }
      return;
    }

    const tabCount = this.portMap.size;
    logger.info("[OffscreenManager] Creating offscreen document to host VAD/TTS pipeline despite page CSP.", {
      reason: tabCount === 0 ? "no existing sandbox" : `servicing ${tabCount} connected tab(s)`,
      pendingAudio: this.pendingAudioMessages.size,
      connectedTabs: Array.from(this.portMap.keys())
    });
    
    try {
      this.creating = browser.offscreen.createDocument({
        url: OFFSCREEN_DOCUMENT_PATH,
        reasons: [browser.offscreen.Reason.USER_MEDIA, browser.offscreen.Reason.AUDIO_PLAYBACK],
        justification: "Microphone VAD and TTS playback under restrictive host-page CSP",
      });

      await this.creating;
      logger.debug("[OffscreenManager] Offscreen document ready for media pipeline.", {
        timestamp: Date.now()
      });
    } catch (error) {
      logger.error("[OffscreenManager] Error creating offscreen document:", error);
      throw error; // Re-throw to be caught by callers
    } finally {
      this.creating = undefined;
    }
  }

  public async closeOffscreenDocument(): Promise<void> {
    // Check if browser.offscreen is available
    if (!browser.offscreen) {
      logger.debug("[OffscreenManager] browser.offscreen API not available - cannot close offscreen document");
      return;
    }
    
    if (!(await this.hasDocument())) {
      logger.debug("[OffscreenManager] No offscreen document to close or hasDocument API not available to confirm.");
      // If hasDocument isn't available, we might still try to close if we think one exists
      // For now, if hasDocument says no, we assume no.
      return;
    }
    logger.info("[OffscreenManager] Closing offscreen document because no media clients remain.", {
      connectedTabs: Array.from(this.portMap.keys()),
      pendingAudio: this.pendingAudioMessages.size
    });
    
    try {
      await browser.offscreen.closeDocument();
      // Do NOT clear portMap here. The content-script <-> service-worker ports are
      // independent of the offscreen document's lifecycle and are still alive when
      // the document is closed by the idle auto-shutdown (OFFSCREEN_AUTO_SHUTDOWN).
      // They are removed per-tab by each port's onDisconnect handler when a tab
      // actually disconnects. Clearing them here evicted live ports, so the next
      // utterance's VAD_SPEECH_END could no longer be routed to the tab and was
      // silently dropped until a full page reload.
      this.pendingAudioMessages.clear();
      logger.debug("[OffscreenManager] Offscreen document closed.");
    } catch (error) {
      logger.warn("[OffscreenManager] Error closing offscreen document:", error);
      // Same reasoning as above: the content-script ports outlive the offscreen
      // document, so don't evict them here either.
      this.pendingAudioMessages.clear();
    }
  }

  /** Which tab is listening through the document, if any. */
  private async playbackOwner(): Promise<PlaybackOwner | null> {
    try {
      const owner: PlaybackOwner | null | undefined = await Promise.race([
        browser.runtime.sendMessage({ type: PLAYBACK_OWNER_REQUEST, origin: "background" }),
        new Promise<null>(resolve => setTimeout(resolve, OWNER_ANSWER_MS, null)),
      ]);
      if (!owner) return null;
      const tab = await browser.tabs.get(owner.tabId);
      // Chrome can throw away a background tab to save memory. It comes back as a new page.
      return tab.discarded ? null : owner;
    } catch {
      return null; // Nobody answered, or the tab is closed.
    }
  }

  /**
   * Close the document unless a page is still listening through it. Ask the
   * document rather than count connections: Chrome restarts this worker when it
   * has been idle, and pages from before that don't connect again until they
   * need the microphone.
   *
   * @param leavingTabId The tab that has just disconnected. Nobody is left to
   * hear its chat reply. Stand-alone speech stops by itself with its page, and
   * the tab may only be done with its microphone.
   */
  public async closeUnlessListening(leavingTabId?: number): Promise<void> {
    if (!(await this.hasDocument())) return;
    const owner = await this.playbackOwner();
    if (owner && (owner.standalone || owner.tabId !== leavingTabId)) {
      logger.debug(`[OffscreenManager] Keeping the offscreen document: tab ${owner.tabId} is listening.`);
      return;
    }
    // A page may have connected while we waited for the answer.
    if (leavingTabId !== undefined && this.portMap.size > 0) return;
    await this.closeOffscreenDocument();
  }

  private trackAudioDispatch(message: any, targetTabId?: number) {
    const messageId = message?.messageId;
    if (!messageId || typeof messageId !== "string") {
      return;
    }
    this.pendingAudioMessages.set(messageId, {
      type: message?.type,
      tabId: targetTabId,
      url: message?.url,
      dispatchedAt: Date.now()
    });
  }

  public resolveAudioDispatch(messageId?: string): {
    type: string;
    tabId?: number;
    url?: string;
    dispatchedAt: number;
  } | undefined {
    if (!messageId) {
      return undefined;
    }
    const detail = this.pendingAudioMessages.get(messageId);
    if (detail) {
      this.pendingAudioMessages.delete(messageId);
      return detail;
    }
    return undefined;
  }

  public async sendMessageToOffscreenDocument(message: any, targetTabId?: number): Promise<void> {
    try {
      // Check if browser.offscreen is available before trying to set up
      if (!browser.offscreen) {
        throw new Error("Offscreen documents API not available in this browser");
      }
      
      await this.setupOffscreenDocument(); // Ensure document exists
      
      // Create the message with correct properties
      const resolvedTabId = targetTabId ?? message?.sourceTabId ?? message?.tabId;
      const messageWithTabId = { 
        ...message,
        tabId: resolvedTabId,
        sourceTabId: message?.sourceTabId ?? resolvedTabId,
        proxiedByBackground: true,
        origin: 'background',
        originalOrigin: message?.origin ?? message?.source
      };
      if (typeof resolvedTabId !== 'number') {
        logger.warn("[OffscreenManager] Forwarding message without resolved tab id", {
          messageType: message?.type,
          targetTabId,
          messageSourceTabId: message?.sourceTabId,
          messageTabId: message?.tabId,
          rawMessage: message,
        });
      }

      // If the message has 'source' but not 'origin', map it correctly for the offscreen document
      if (message.source === "content-script") {
        messageWithTabId.source = message.source;
      }

      // Add specific logging for audio messages
      if (message.type && typeof message.type === 'string' && message.type.includes('AUDIO_')) {
        logger.debug(`[OffscreenManager] Forwarding audio message to offscreen: ${message.type}`, {
          tabId: targetTabId,
          url: message.url,
          messageId: message.messageId,
          pendingAudioBeforeSend: this.pendingAudioMessages.size
        });
        this.trackAudioDispatch(message, targetTabId);
      }
      
      // Create a timeout promise to ensure we don't hang if message delivery fails
      const messageDeliveryTimeout = 2000; // 2 seconds timeout
      const timeoutPromise = new Promise<void>((_, reject) => {
        setTimeout(() => reject(new Error(`Message delivery timed out after ${messageDeliveryTimeout}ms`)), messageDeliveryTimeout);
      });
      
      // Promise for the actual message sending
      const sendPromise = (async () => {
        try {
          logger.debug(`[OffscreenManager] Forwarding message to offscreen: ${messageWithTabId.type}`, {
            tabId: messageWithTabId.tabId,
            sourceTabId: messageWithTabId.sourceTabId,
            origin: messageWithTabId.origin,
          });

          await browser.runtime.sendMessage(messageWithTabId);
        } catch (error: any) {
          const errMsg = error instanceof Error ? error.message : String(error);
          const isNoResponse = errMsg.includes('The message port closed before a response was received');
          if (isNoResponse) {
            logger.debug('[OffscreenManager] Message delivered without explicit response', {
              messageType: messageWithTabId.type,
              tabId: messageWithTabId.tabId,
              messageId: messageWithTabId.messageId,
            });
            return;
          }
          throw error;
        }
      })();
      
      // Race the message sending against the timeout
      await Promise.race([sendPromise, timeoutPromise]);
    } catch (error: any) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      const expectedDisconnect = errorMessage.includes('Receiving end does not exist') ||
        errorMessage.includes('Could not establish connection');

      const logPayload = {
        messageType: message?.type,
        targetTabId,
        timestamp: Date.now(),
        hasPort: targetTabId ? this.portMap.has(targetTabId) : this.portMap.size > 0,
        trackedTabs: Array.from(this.portMap.keys()),
        pendingAudioCount: this.pendingAudioMessages.size
      };

      if (expectedDisconnect) {
        logger.debug('[OffscreenManager] Offscreen document disconnected before message delivery', {
          ...logPayload,
          error: errorMessage
        });
      } else {
        logger.error(`[OffscreenManager] Error sending message to offscreen document: ${errorMessage}`, logPayload);
      }
      
      // If this is an audio message, notify content scripts unless the disconnect was expected
      if (!expectedDisconnect && message.type && typeof message.type === 'string' && message.type.includes('AUDIO_') && targetTabId) {
        this.notifyMessageFailure(message.type, targetTabId, errorMessage);
      }
    }
  }

  /**
   * Notify the content script that a message failed to be delivered to the offscreen document
   */
  private notifyMessageFailure(messageType: string, tabId: number, errorMessage: string): void {
    const port = this.portMap.get(tabId);
    if (port) {
      const responseType = messageType.replace('REQUEST', 'ERROR');
      port.postMessage({
        type: responseType,
        error: `Failed to send message to offscreen document: ${errorMessage}`,
        timestamp: Date.now()
      });
    }
  }

  // Mirror the lifetime of the exact requesting port into the offscreen document.
  // Losing the worker itself disconnects this port even if the tab also vanished.
  private bindVadOwner(port: browser.runtime.Port): void {
    if (port.sender?.url !== chrome.runtime.getURL(OFFSCREEN_DOCUMENT_PATH)) {
      port.disconnect();
      return;
    }
    const bind = (request: object) => {
      const { tabId, ownerId } = request as { tabId: number; ownerId: string };
      port.onMessage.removeListener(bind);
      const source = this.portMap.get(tabId);
      if (!source || !ownerId || this.ownerIds.get(source) !== ownerId) {
        port.disconnect();
        return;
      }
      const release = () => port.disconnect();
      source.onDisconnect.addListener(release);
      port.onDisconnect.addListener(() => source.onDisconnect.removeListener(release));
      port.postMessage({ active: true });
    };
    port.onMessage.addListener(bind);
  }

  public registerContentScriptConnection(port: browser.runtime.Port): void {
    if (port.name === "vad-owner") return this.bindVadOwner(port);
    // Accept both the old VAD connection name and the new media connection name
    if (port.name !== "vad-content-script-connection" && port.name !== "media-content-script-connection") {
      return;
    }
    const tabId = port.sender?.tab?.id;
    const tabTitle = port.sender?.tab?.title;
    if (!tabId) {
      console.error("Port connection from content script without tab ID.", port);
      return;
    }

    this.portMap.set(tabId, port);
    const connectedTabs = Array.from(this.portMap.keys());
    logger.debug(`[OffscreenManager] Registered ${port.name} connection from tab ${tabId} to broker audio/video via offscreen.`, {
      tabName: tabTitle,
      connectedTabs,
      pendingAudio: this.pendingAudioMessages.size
    });

    port.onMessage.addListener(async (message: any) => {
      if (this.portMap.get(tabId) !== port) return;
      // Add specific logging for audio messages
      if (message.type && typeof message.type === 'string' && message.type.includes('AUDIO_')) {
        logger.debug(`[OffscreenManager] Port received audio message: ${message.type}`, {
          tabId,
          url: message.url,
          timestamp: Date.now()
        });
      }
      
      logger.debug(`[OffscreenManager] Background received message from content script (tab ${tabId}):`, message);
      // Ensure offscreen document is ready before forwarding certain messages
      if (
        message.type === "VAD_START_REQUEST" || 
        message.type === "AUDIO_CHUNK" || 
        message.type === "VAD_STOP_REQUEST" ||
        message.type === "AUDIO_PLAY_REQUEST" ||
        message.type === "AUDIO_PAUSE_REQUEST" ||
        message.type === "AUDIO_RESUME_REQUEST" ||
        message.type === "AUDIO_STOP_REQUEST"
      ) {
         await this.setupOffscreenDocument(); // Ensure document is active
      }
      if (this.portMap.get(tabId) !== port) return;
      // A new document in the same tab must never inherit an old mic request.
      if (message.type?.startsWith("VAD_")) {
        const ownerId = this.ownerIds.get(port) ?? crypto.randomUUID();
        this.ownerIds.set(port, ownerId);
        message = { ...message, ownerId };
      }
      this.sendMessageToOffscreenDocument({ ...message, sourceTabId: tabId, origin: "content-script" });
    });

    port.onDisconnect.addListener(() => {
      if (this.portMap.get(tabId) !== port) return;
      const remainingTabs = Array.from(this.portMap.keys()).filter(id => id !== tabId);
      logger.debug(`[OffscreenManager] Content script connection from tab ${tabId} disconnected; evaluating teardown.`, {
        tabName: tabTitle,
        remainingTabs
      });
      this.portMap.delete(tabId);
      if (this.portMap.size === 0) {
        logger.debug("[OffscreenManager] All media bridges disconnected; tearing down offscreen document unless it is speaking.");
        void this.closeUnlessListening(tabId);
      }
    });
  }
  
  public forwardMessageToContentScript(tabId: number, message: any): void {
    const port = this.portMap.get(tabId);
    if (port) {
      if (message?.ownerId && this.ownerIds.get(port) !== message.ownerId) return;
      if (typeof message?.type === "string" && message.type.startsWith("VAD_SPEECH_")) {
        const now = Date.now();
        const last = this.lastVadEventByTab.get(tabId);
        if (last && last.type === message.type && now - last.loggedAt < 4000) {
          port.postMessage(message);
          return;
        }
        this.lastVadEventByTab.set(tabId, { type: message.type, loggedAt: now });
        logger.debug(`[OffscreenManager] Forwarding VAD message to content script (tab ${tabId}): ${message.type}`, {
          duration: message?.duration,
          confidence: message?.confidence,
          frameCount: message?.frameCount
        });
      } else {
        logger.debug(`[OffscreenManager] Forwarding message to content script (tab ${tabId}): ${message.type}`);
      }
      port.postMessage(message);
    } else {
      logger.warn(`[OffscreenManager] No active port found for tab ${tabId} to forward message: ${message.type}`);
    }
  }
}

// Export a singleton instance
export const offscreenManager = new OffscreenManager(); 
