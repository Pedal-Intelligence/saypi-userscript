/**
 * AuthPromptController - Decides when and what authentication prompts to show
 *
 * Progressive prompting strategy:
 * - After 5 transcriptions: Toast notification (non-blocking)
 * - After 10 transcriptions: Soft modal (dismissible)
 * - After 20 transcriptions: Modal with value proposition
 *
 * Respects:
 * - User dismissals (backs off after repeated dismissals)
 * - Cooldown periods between prompts
 * - Authentication state (no prompts for authenticated users)
 */

import EventBus from "../events/EventBus";
import { logger } from "../LoggingModule";
import { isSafari } from "../UserAgentModule";
import { UsageTracker, getUsageTracker } from "./UsageTracker";

// Cross-browser runtime API.
// `browser` (WXT) and `chrome` have structurally-different generated types, so the
// ternary widens to a union that TS can't call uniformly. We use the chrome-style
// API surface here (callback-based sendMessage, runtime.lastError), so type the
// handle as `typeof chrome`. This is a type-only assertion; the runtime value is
// unchanged (still the polyfilled `browser` when present).
const browserAPI = (typeof browser !== "undefined" ? browser : chrome) as typeof chrome;

/**
 * Prompt levels from least to most intrusive
 */
export type PromptLevel = "toast" | "soft-modal" | "modal";

/**
 * Prompt configuration thresholds
 */
export interface PromptThresholds {
  /** Transcriptions before showing toast */
  toast: number;
  /** Transcriptions before showing soft modal */
  softModal: number;
  /** Transcriptions before showing full modal */
  modal: number;
}

/**
 * Default thresholds - can be overridden via config
 */
const DEFAULT_THRESHOLDS: PromptThresholds = {
  toast: 5,
  softModal: 10,
  modal: 20,
};

/**
 * Cooldown between prompts (in milliseconds)
 * Increases with each dismissal
 */
const BASE_COOLDOWN_MS = 5 * 60 * 1000; // 5 minutes
const MAX_COOLDOWN_MS = 24 * 60 * 60 * 1000; // 24 hours

/**
 * Maximum dismissals before stopping prompts entirely
 */
const MAX_DISMISSALS = 5;

type UsageUpdate = { transcriptionCount: number; firstUseDate: number };

/**
 * AuthPromptController singleton
 */
export class AuthPromptController {
  private static instance: AuthPromptController;
  private usageTracker: UsageTracker;
  private thresholds: PromptThresholds;
  private isInitialized: boolean = false;
  private isListening: boolean = false;
  private cachedAuthStatus: boolean | null = null;
  private safariCall: "idle" | "starting" | "active" = "idle";
  private deferredUsage?: UsageUpdate;
  private statusRevision = 0;

  private constructor(thresholds?: Partial<PromptThresholds>) {
    this.usageTracker = getUsageTracker();
    this.thresholds = { ...DEFAULT_THRESHOLDS, ...thresholds };
    logger.debug("[AuthPromptController] Created with thresholds:", this.thresholds);
  }

  public static getInstance(thresholds?: Partial<PromptThresholds>): AuthPromptController {
    if (!AuthPromptController.instance) {
      AuthPromptController.instance = new AuthPromptController(thresholds);
    }
    return AuthPromptController.instance;
  }

  /**
   * Initialize the controller
   */
  public async initialize(): Promise<void> {
    if (this.isInitialized) {
      logger.debug("[AuthPromptController] Already initialized");
      return;
    }

    // Initialize usage tracker first
    await this.usageTracker.initialize();

    // Check initial auth status
    this.cachedAuthStatus = await this.getAuthStatus();

    // Set up event listeners
    this.setupEventListeners();

    this.isInitialized = true;
    logger.debug("[AuthPromptController] Initialized");
  }

  /**
   * Set up event listeners for usage updates and auth changes
   */
  private setupEventListeners(): void {
    if (this.isListening) {
      return;
    }

    // Listen for usage updates from UsageTracker
    EventBus.on("saypi:usage:updated", this.handleUsageUpdate);

    if (isSafari()) {
      EventBus.on("audio:preparePiReply", this.onPiPickup);
      EventBus.on("audio:stopRecording", this.onRecordingStopped);
      EventBus.on("session:started", this.onCallStarted);
      EventBus.on("session:ended", this.onCallEnded);
    }

    // Listen for auth status changes
    browserAPI.runtime.onMessage.addListener(this.handleMessage);

    this.isListening = true;
    logger.debug("[AuthPromptController] Event listeners set up");
  }

  private onPiPickup = () => {
    // Pi accepts pickup before waiting for microphone permission.
    this.safariCall = "starting";
  };

  private onRecordingStopped = () => {
    // A cancelled, failed, timed-out or abandoned start has no session:ended.
    if (this.safariCall === "starting") this.onCallEnded();
  };

  private onCallStarted = () => {
    this.safariCall = "active";
  };

  private onCallEnded = () => {
    this.safariCall = "idle";
    const pending = this.deferredUsage;
    this.deferredUsage = undefined;
    // Run the normal checks again. Sign-in, cooldown or dismissals may have changed.
    if (pending) void this.handleUsageUpdate(pending);
  };

  /**
   * Handle messages from background script (auth status changes)
   */
  private handleMessage = (
    message: { type: string; isAuthenticated?: boolean },
    _sender: chrome.runtime.MessageSender,
    _sendResponse: (response?: unknown) => void
  ): boolean | void => {
    if (message.type === "AUTH_STATUS_CHANGED") {
      logger.debug("[AuthPromptController] Auth status changed:", message.isAuthenticated);
      this.statusRevision++;
      this.cachedAuthStatus = message.isAuthenticated ?? false;

      // If user just authenticated, hide any visible prompts
      if (this.cachedAuthStatus) {
        this.deferredUsage = undefined;
        EventBus.emit("saypi:authPrompt:hide");
      }
    }
  };

  /**
   * Refresh auth status from background script
   */
  private async getAuthStatus(): Promise<boolean> {
    try {
      const response = await browserAPI.runtime.sendMessage({ type: "GET_AUTH_STATUS" });
      return response?.isAuthenticated ?? false;
    } catch (error) {
      logger.debug("[AuthPromptController] Failed to get auth status:", error);
      return false;
    }
  }

  // On iPhone even the small toast overlaps End. Keep just the latest interaction for hang-up.
  private deferCallPrompt(data: UsageUpdate): boolean {
    if (this.safariCall === "idle") return false;
    if (!this.determinePromptLevel(data.transcriptionCount)) return false;
    this.deferredUsage = data;
    return true;
  }

  /**
   * Handle usage update events from UsageTracker
   */
  private handleUsageUpdate = async (data: UsageUpdate): Promise<void> => {
    logger.debug("[AuthPromptController] Usage update:", data);

    // Don't prompt if user is authenticated
    if (this.cachedAuthStatus) {
      logger.debug("[AuthPromptController] User is authenticated, skipping prompt check");
      return;
    }

    // A newer usage event, sign-in or teardown supersedes an outstanding check.
    const revision = ++this.statusRevision;
    if (this.deferCallPrompt(data)) return;
    const isAuthenticated = await this.getAuthStatus();
    if (revision !== this.statusRevision) return;
    this.cachedAuthStatus = isAuthenticated;
    if (isAuthenticated) {
      logger.debug("[AuthPromptController] User is now authenticated, skipping prompt");
      return;
    }

    // Another call may have started while checking sign-in.
    if (this.deferCallPrompt(data)) return;
    const promptLevel = this.determinePromptLevel(data.transcriptionCount);
    if (promptLevel) {
      await this.maybeShowPrompt(promptLevel, data.transcriptionCount);
    }
  };

  /**
   * Determine what prompt level to show based on transcription count
   */
  private determinePromptLevel(transcriptionCount: number): PromptLevel | null {
    const stats = this.usageTracker.getStats();
    const lastLevel = stats.lastPromptLevel as PromptLevel | undefined;

    // Check thresholds in order from most to least intrusive
    // Only upgrade if we've crossed a new threshold
    if (transcriptionCount >= this.thresholds.modal) {
      if (lastLevel !== "modal") {
        return "modal";
      }
    } else if (transcriptionCount >= this.thresholds.softModal) {
      if (lastLevel !== "soft-modal" && lastLevel !== "modal") {
        return "soft-modal";
      }
    } else if (transcriptionCount >= this.thresholds.toast) {
      if (!lastLevel) {
        return "toast";
      }
    }

    return null;
  }

  /**
   * Show a prompt if cooldown has passed and user hasn't dismissed too many times
   */
  private async maybeShowPrompt(
    level: PromptLevel,
    transcriptionCount: number
  ): Promise<void> {
    const stats = this.usageTracker.getStats();

    // Check if user has dismissed too many times
    if (stats.promptsDismissed >= MAX_DISMISSALS) {
      logger.debug(
        `[AuthPromptController] User dismissed ${stats.promptsDismissed} times, not showing more prompts`
      );
      return;
    }

    // Calculate cooldown based on number of dismissals
    const cooldown = Math.min(
      BASE_COOLDOWN_MS * Math.pow(2, stats.promptsDismissed),
      MAX_COOLDOWN_MS
    );

    // Check if cooldown has passed
    if (!this.usageTracker.hasPromptCooldownPassed(cooldown)) {
      logger.debug("[AuthPromptController] Cooldown not passed, skipping prompt");
      return;
    }

    // Emit event to show the prompt
    logger.debug(`[AuthPromptController] Showing ${level} prompt`);
    EventBus.emit("saypi:authPrompt:show", {
      level,
      transcriptionCount,
      dismissedCount: stats.promptsDismissed,
    });

    // Record that we showed a prompt
    await this.usageTracker.recordPromptShown(level);
  }

  /**
   * Called when user dismisses a prompt
   */
  public async handlePromptDismissed(): Promise<void> {
    await this.usageTracker.recordPromptDismissed();
    EventBus.emit("saypi:authPrompt:hide");
    logger.debug("[AuthPromptController] Prompt dismissed");
  }

  /**
   * Called when user clicks sign in from a prompt
   * Attempts PKCE authentication directly, falls back to opening settings
   */
  public handleSignInClicked(): void {
    // Hide the prompt immediately for better UX
    EventBus.emit("saypi:authPrompt:hide");
    logger.debug("[AuthPromptController] Sign in clicked, starting authentication");

    // Try PKCE authentication directly via background script
    browserAPI.runtime.sendMessage({ type: "AUTHENTICATE_WITH_PKCE" }, (response) => {
      if (browserAPI.runtime.lastError) {
        logger.warn("[AuthPromptController] PKCE message failed:", browserAPI.runtime.lastError);
        this.openSettingsPage();
        return;
      }

      if (response && response.success) {
        // Authentication succeeded
        logger.info("[AuthPromptController] PKCE authentication successful");
        this.statusRevision++;
        this.deferredUsage = undefined;
        this.cachedAuthStatus = true;
      } else if (response && response.useFallback) {
        // PKCE not supported (Firefox), open settings for tab-based flow
        logger.debug("[AuthPromptController] PKCE not supported, opening settings");
        this.openSettingsPage();
      } else if (response && response.error === "auth_cancelled") {
        // User cancelled - nothing to do
        logger.debug("[AuthPromptController] Authentication cancelled by user");
      } else {
        // PKCE failed, fall back to settings page
        logger.warn("[AuthPromptController] PKCE failed:", response?.error);
        this.openSettingsPage();
      }
    });
  }

  /**
   * Open the settings page as a fallback for authentication
   */
  private openSettingsPage(): void {
    browserAPI.runtime.sendMessage({ action: "openPopup" }).catch(() => {
      // Fallback: open settings directly if message fails
      const settingsUrl = browserAPI.runtime.getURL("settings.html");
      browserAPI.tabs.create({ url: settingsUrl });
    });
  }

  /**
   * Check if prompts are enabled (not maxed out on dismissals)
   */
  public arePromptsEnabled(): boolean {
    const stats = this.usageTracker.getStats();
    return stats.promptsDismissed < MAX_DISMISSALS;
  }

  /**
   * Get current thresholds
   */
  public getThresholds(): PromptThresholds {
    return { ...this.thresholds };
  }

  /**
   * Update thresholds (for A/B testing or configuration)
   */
  public setThresholds(thresholds: Partial<PromptThresholds>): void {
    this.thresholds = { ...this.thresholds, ...thresholds };
    logger.debug("[AuthPromptController] Thresholds updated:", this.thresholds);
  }

  /**
   * Force show a specific prompt level (for testing)
   */
  public async forceShowPrompt(level: PromptLevel): Promise<void> {
    const stats = this.usageTracker.getStats();
    EventBus.emit("saypi:authPrompt:show", {
      level,
      transcriptionCount: stats.transcriptionCount,
      dismissedCount: stats.promptsDismissed,
    });
    await this.usageTracker.recordPromptShown(level);
  }

  /**
   * Reset the controller state (for testing)
   */
  public async reset(): Promise<void> {
    this.statusRevision++;
    this.deferredUsage = undefined;
    await this.usageTracker.resetStats();
    this.cachedAuthStatus = null;
    logger.debug("[AuthPromptController] Reset");
  }

  /**
   * Clean up event listeners
   */
  public cleanup(): void {
    if (this.isListening) {
      EventBus.off("saypi:usage:updated", this.handleUsageUpdate);
      EventBus.off("audio:preparePiReply", this.onPiPickup);
      EventBus.off("audio:stopRecording", this.onRecordingStopped);
      EventBus.off("session:started", this.onCallStarted);
      EventBus.off("session:ended", this.onCallEnded);
      this.statusRevision++;
      this.safariCall = "idle";
      this.deferredUsage = undefined;
      browserAPI.runtime.onMessage.removeListener(this.handleMessage);
      this.isListening = false;
    }
    this.usageTracker.cleanup();
    this.isInitialized = false;
    logger.debug("[AuthPromptController] Cleaned up");
  }
}

// Export singleton instance getter
export const getAuthPromptController = (
  thresholds?: Partial<PromptThresholds>
): AuthPromptController => AuthPromptController.getInstance(thresholds);
