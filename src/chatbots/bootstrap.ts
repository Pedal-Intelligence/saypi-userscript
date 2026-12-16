import { callLeftPiThread } from "./pi/CallRoute";
import { callLeftClaudeThread } from "./claude/CallRoute";
import { callLeftChatGPTThread } from "./chatgpt/readAloudGating";
import { guestPromptSelector, trailingControlsSelector } from "./chatgpt/ComposerSelectors";
import { getDecoratedPrompt, markPrompt } from "./PromptElement";
import { Chatbot } from "./Chatbot";
import { ImmersionService } from "../ImmersionService.js";
import { buttonModule } from "../ButtonModule.js";
import EventBus from "../events/EventBus.js";
import { ChatHistorySpeechManager } from "../tts/ChatHistoryManager";
import { Observation } from "../dom/Observation";
import { PiVoiceSettings } from "./PiVoiceSettings";
import { UserPreferenceModule } from "../prefs/PreferenceModule";
import { ThemeManager } from "../themes/ThemeManagerModule";
import { VoiceMenuUIManager } from "../tts/VoiceMenuUIManager";
import { logger } from "../LoggingModule";
import telemetryModule from "../TelemetryModule";
import { AgentModeNoticeModule } from "../ui/AgentModeNoticeModule";
import { IconModule } from "../icons/IconModule";
import { openSettings } from "../popup/popupopener";
import { addChild } from "../dom/DOMModule";
import getMessage from "../i18n";
import { isPiNavigationAwayFromConversation } from "./piRouteUtils";

export class DOMObserver {
  ttsUiMgr: ChatHistorySpeechManager | null = null;
  voiceMenuUiMgr: VoiceMenuUIManager;
  agentNoticeModule: AgentModeNoticeModule;
  private domObserver: MutationObserver | null = null;
  private isObservingDom: boolean = false;
  // Bumped by every initial-decoration pass so an older pass's pending retries
  // stand down instead of racing the newer one (see startInitialDecoration).
  private decorationGeneration: number = 0;
  // Ancestors already watched for submit-button re-renders. decoratePromptControls
  // is re-runnable now (#593), and without this each re-run would stack another
  // MutationObserver on the same row.
  private submitButtonMonitoredAncestors = new WeakSet<HTMLElement>();
  // Per-composer budget for call-button restore attempts, reset whenever the
  // button is present, so repeated losses each get a fresh set of tries while a
  // permanently-failing create can't spin once per mutation batch (#593).
  private callButtonRestoreAttempts = new WeakMap<HTMLElement, number>();
  private static readonly MAX_CALL_BUTTON_RESTORE_ATTEMPTS = 3;
  // Claude can leave its old composer mounted but hidden while introducing
  // a new textbox. The existing IDs must not bind speech to the old draft.
  private claudeComposer?: { prompt: HTMLElement; fieldset: HTMLElement };

  private retireStaleClaudeComposer(): boolean {
    if (!this.claudeComposer) return false;
    const { prompt, fieldset } = this.claudeComposer;
    if (prompt.isConnected && fieldset.contains(prompt) && !fieldset.classList.contains("opacity-0")) {
      return false;
    }
    this.claudeComposer = undefined;
    // End the old turn BEFORE assigning #saypi-prompt to another editor.
    // This also cancels a deferred Enter waiting for Claude to finish (#751).
    EventBus.emit("saypi:hangup");
    prompt.removeAttribute("id");
    fieldset.classList.remove("saypi-prompt-container");
    fieldset.querySelector(".saypi-claude-controls")?.remove();
    fieldset.querySelector("#claude-placeholder")?.removeAttribute("id");
    return true;
  }

  // An abandoned reply has no final token to clear “Writing”. End the call
  // before decorating a different thread, even if React reused the composer.
  private checkCallRoute(): void {
    const host = this.chatbot.getID?.();
    if ((host === "pi" && callLeftPiThread()) ||
        (host === "chatgpt" && callLeftChatGPTThread()) ||
        (host === "claude" && callLeftClaudeThread())) {
      EventBus.emit("saypi:hangup");
      ImmersionService.onRouteChange(true);
    }
  }

  private domMutationCallback = (mutations: MutationRecord[]) => {
    this.checkCallRoute();
    const retired = this.retireStaleClaudeComposer();
    // Skip decoration work entirely on non-chatable pages
    if (!this.shouldDecorateUI()) {
      return;
    }
    if (retired) this.startInitialDecoration();
    mutations.forEach((mutation) => {
      [...mutation.addedNodes]
        .filter((node) => node instanceof HTMLElement)
        .forEach((node) => {
          const addedElement = node as HTMLElement;
          const promptObs = this.decorateElementsUnder(addedElement);
          if (promptObs.isReady()) {
            EventBus.emit("saypi:ui:content-loaded");
          }
        });
      [...mutation.removedNodes]
        .filter((node) => node instanceof HTMLElement)
        .forEach((node) => {
          const removedElement = node as HTMLElement;
          const obs = this.findPrompt(removedElement);
          if (obs.found) {
            // if the prompt is removed, we need to find a new one
            const replacementPromptObs = this.findAndDecoratePrompt(document.body);
            if (replacementPromptObs.found && replacementPromptObs.isNew && replacementPromptObs.decorated) {
              EventBus.emit("saypi:ui:content-loaded");
            }
          }
          const ctrlPanelObs = this.findControlPanel(removedElement);
          if (ctrlPanelObs.found) {
            this.findAndDecorateControlPanel(document.body);
          }
          const audioControlsObs = this.findAudioControls(removedElement);
          if (audioControlsObs.found) {
            const replacementAudioControls = this.findAndDecorateAudioControls(document.body);
            if (replacementAudioControls.isReady()) {
              this.voiceMenuUiMgr.findAndDecorateVoiceMenu(
                replacementAudioControls.target as HTMLElement
              );
            }
          }
          const audioOutputButtonObs =
            this.findAudioOutputButton(removedElement);
          if (audioOutputButtonObs.found) {
            this.findAndDecorateAudioOutputButton(document.body);
          }
          const chatHistoryObs = this.findChatHistory(removedElement);
          if (chatHistoryObs.found) {
            this.findAndDecorateChatHistory(document.body);
          }
        });
    });
    // Pi's Voice settings page (pi.ai/profile/settings) has NO chat prompt, so
    // the content-loaded chain that scans for voice settings never fires there;
    // and its voice grid lives in the main content, not the sidebar. Decorate it
    // independently of the sidebar gate, scanning the whole body once per batch
    // so the grid is found wherever/whenever the SPA renders it. Idempotent
    // (getElementById guard → cheap early-return once decorated), and a no-op on
    // hosts whose getVoiceSettingsSelector is empty (ChatGPT) or doesn't match
    // (Claude).
    this.findAndDecorateVoiceSettings(document.body);
    // A host re-render can drop the injected call button without touching the
    // prompt, and no finder notices — the prompt still reports "already
    // decorated". Re-assert the invariant once per batch (#593).
    this.ensureCallButtonPresent();
  };
  constructor(private chatbot: Chatbot) {
    this.voiceMenuUiMgr = new VoiceMenuUIManager(
      this.chatbot,
      UserPreferenceModule.getInstance()
    );
    this.agentNoticeModule = AgentModeNoticeModule.getInstance();
    this.monitorForRouteChanges();
  }

  /**
   * Checks if we should decorate UI elements based on the current path.
   * Only decorate on chatable pages to prevent controls appearing on onboarding, etc.
   */
  private shouldDecorateUI(): boolean {
    return this.chatbot.isChatablePath(window.location.pathname);
  }

  monitorForRouteChanges(): void {
    // Store the current URL for comparison
    let lastUrl = window.location.href;
    
    // Check for URL changes every 300ms
    setInterval(() => {
      const currentUrl = window.location.href;
      if (currentUrl !== lastUrl) {
        logger.debug('Route changed:', lastUrl, '->', currentUrl);
        const prevUrl = lastUrl;
        lastUrl = currentUrl;
        // The URL may also change after the last DOM mutation.
        this.checkCallRoute();
        if (new URL(prevUrl).pathname !== window.location.pathname) ImmersionService.onRouteChange(false);

        // Navigating AWAY from the current conversation (new chat or a different
        // thread) = no active voice turn for the incoming view, so clear the
        // current-turn telemetry (and its global marker); otherwise the greeting
        // on a new chat would inherit the previous thread's telemetry button.
        // But do NOT reset when the current conversation is merely assigned its
        // thread id on first message (/talk -> /talk/<id>) — that would wipe the
        // first turn's just-recorded metrics so its telemetry never shows.
        // Safe on non-Pi hosts: any path outside /talk/<id> returns true here
        // (i.e. reset as before), so this is a no-op change for Claude/ChatGPT.
        try {
          if (
            isPiNavigationAwayFromConversation(
              new URL(prevUrl).pathname,
              new URL(currentUrl).pathname
            )
          ) {
            telemetryModule.resetTelemetry();
          }
        } catch {
          telemetryModule.resetTelemetry();
        }

        // Start/stop observation based on whether the new path is chatable
        if (this.chatbot.isChatablePath(window.location.pathname)) {
          this.startObservingDom();
          // The chat UI can ALREADY be mounted at this instant, and the observer we
          // just attached will never replay its insertion. Pi's own boot does exactly
          // that: pi.ai server-redirects to /redirect (not chatable → no observer, no
          // initial decoration), the composer mounts there, and only then does the SPA
          // route to /talk — leaving the composer permanently bare, i.e. no call button
          // until a full reload (#460). So re-run the same "decorate what is already
          // here" scan we run at startup.
          this.startInitialDecoration();
          this.handleRouteChange();
        } else {
          this.stopObservingDom();
        }
      }
    }, 300);
  }

  handleRouteChange(): void {
    // Allow time for DOM to update after route change
    setTimeout(() => {
      EventBus.emit("saypi:ui:content-loaded");
      // Additional route change handling can be added here
    }, 300);
  }

  observeDOM(): void {
    // Prepare the DOM observer but only start it on chatable pages
    if (!this.domObserver) {
      this.domObserver = new MutationObserver(this.domMutationCallback);
    }
    EventBus.on("saypi:ui:content-loaded", () => {
      if (!this.shouldDecorateUI()) {
        return;
      }
      const audioControlsObs = this.findAndDecorateAudioControls(document.body);
      if (audioControlsObs.isReady()) {
        this.voiceMenuUiMgr.findAndDecorateVoiceMenu(
          audioControlsObs.target as HTMLElement
        );
      }
      
      // First immediate attempt to find chat history
      const chatHistoryObs = this.findAndDecorateChatHistory(document.body);
      const sidebarObs = this.findAndDecorateSidebar(document.body);
      if (sidebarObs.found && sidebarObs.decorated) {
        this.findAndDecorateDiscoveryPanel(document.body);
        this.findAndDecorateVoiceSettings(document.body);
      }
      
      // If not found on first try, start progressive backoff search
      if (!chatHistoryObs.found) {
        logger.debug("Chat history not found on initial load - starting progressive search");
        this.startChatHistoryProgressiveSearch();
      }
    });

    // Start observing immediately only if current page is chatable
    if (this.shouldDecorateUI()) {
      this.startObservingDom();
      // Decorate whatever is ALREADY in the DOM. The MutationObserver only reacts
      // to nodes added *after* it attaches, and monitorForRouteChanges only fires
      // on a URL change — so on a full page reload of an existing thread (e.g.
      // claude.ai/chat/<uuid>), where the composer is already present when we
      // attach and the URL never changes, neither path would ever decorate the
      // prompt. Without this scan the call button (and the rest of the
      // content-loaded chain) never appears. Idempotent and safe to retry.
      this.startInitialDecoration();
    }
  }

  /**
   * Runs a fresh initial-decoration pass, superseding any pass still retrying.
   * Called once at startup and again every time the SPA routes ONTO a chatable
   * path, so rapid navigation can't accumulate retry chains.
   */
  private startInitialDecoration(): void {
    this.decorationGeneration += 1;
    this.bootstrapInitialDecoration(1, 10, this.decorationGeneration);
  }

  /**
   * Decorates everything that is ALREADY present in the DOM, emitting
   * "saypi:ui:content-loaded" once the prompt is ready to kick off the rest of the
   * bootstrap chain. Mirrors startChatHistoryProgressiveSearch's backoff so a
   * composer that hydrates slightly after document_idle is still caught even if
   * its insertion doesn't surface to the MutationObserver as an added node.
   */
  private bootstrapInitialDecoration(
    attempt = 1,
    maxAttempts = 10,
    generation = this.decorationGeneration
  ): void {
    // A newer pass has started (the SPA routed onto another chatable path); let it
    // own the retries rather than running two backoff chains against the same DOM.
    if (generation !== this.decorationGeneration) {
      return;
    }
    if (!this.shouldDecorateUI()) {
      return;
    }
    const promptObs = this.decorateElementsUnder(document.body);
    // Pi's Voice settings page has no chat prompt, so it is scanned separately —
    // see the note on the same call in domMutationCallback.
    this.findAndDecorateVoiceSettings(document.body);
    // The composer may have been decorated on a previous pass and since lost its
    // button (#593) — a state no finder above can detect, and one that route entry
    // is a natural moment to repair.
    this.ensureCallButtonPresent();
    if (promptObs.isReady()) {
      EventBus.emit("saypi:ui:content-loaded");
      return;
    }
    // Already decorated by another path → the chain has already started; stop.
    if (promptObs.found) {
      return;
    }
    if (attempt < maxAttempts) {
      const delay = Math.min(100 * Math.pow(1.5, attempt - 1), 3000);
      setTimeout(
        () => this.bootstrapInitialDecoration(attempt + 1, maxAttempts, generation),
        delay
      );
    }
  }

  /**
   * Decorates every target found under `searchRoot`.
   *
   * ONE routine serves both entry points — the MutationObserver, which passes a
   * freshly-added subtree, and the initial/route-entry scan, which passes
   * document.body. Keeping them literally the same code is the point: a target
   * that only the added-node path knows how to decorate is a target SayPi loses
   * forever whenever it arrives while the observer is detached (#460).
   *
   * Idempotent — every finder short-circuits on an already-decorated target — so
   * it is safe to re-run against the whole document as often as needed.
   * Returns the prompt's Observation, which is what gates "saypi:ui:content-loaded".
   */
  private decorateElementsUnder(searchRoot: HTMLElement): Observation {
    const promptObs = this.findAndDecoratePrompt(searchRoot);
    this.findAndDecorateControlPanel(searchRoot);
    const sidebarObs = this.findAndDecorateSidebar(searchRoot);
    if (sidebarObs.found && sidebarObs.decorated) {
      this.findAndDecorateDiscoveryPanel(searchRoot);
    }
    const audioControlsObs = this.findAndDecorateAudioControls(searchRoot);
    if (audioControlsObs.isReady()) {
      this.voiceMenuUiMgr.findAndDecorateVoiceMenu(
        audioControlsObs.target as HTMLElement
      );
    }
    this.findAndDecorateAudioOutputButton(searchRoot);
    this.findAndDecorateChatHistory(searchRoot);
    return promptObs;
  }

  private startObservingDom(): void {
    if (!this.domObserver) {
      this.domObserver = new MutationObserver(this.domMutationCallback);
    }
    if (!this.isObservingDom) {
      this.domObserver.observe(document.body, { childList: true, subtree: true });
      this.isObservingDom = true;
    }
  }

  private stopObservingDom(): void {
    if (this.domObserver && this.isObservingDom) {
      this.domObserver.disconnect();
      this.isObservingDom = false;
    }
  }

  monitorForSubmitButton(ancestor: HTMLElement, runInitial = true): void {
    const observer = new MutationObserver((mutations) => {
      mutations.forEach((mutation) => {
        [...mutation.addedNodes]
          .filter((node) => node instanceof HTMLElement)
          .forEach((node) => {
            const addedElement = node as HTMLElement;
            this.findAndDecorateSubmitButton(addedElement);
          });
      });
    });

    if (runInitial) {
      this.findAndDecorateSubmitButton(ancestor);
    }

    // Start observing
    observer.observe(ancestor, { childList: true, subtree: true });
  }

  // Function to decorate the prompt input element, and other elements that depend on it
  decoratePrompt(prompt: HTMLElement): void {
    markPrompt(prompt);
    this.decoratePromptControls(prompt);

    // Trigger agent mode notice if needed (async call, no need to await)
    this.agentNoticeModule.showNoticeIfNeeded().catch(error => {
      console.debug('Failed to show agent notice:', error);
    });
  }

  /**
   * Decorates the containers around a marked prompt and inserts the call
   * button. Split out from decoratePrompt so the call button can be restored
   * without marking the prompt again. Every finder would otherwise report
   * "already decorated", so a composer that lost its button had no way back (#593).
   *
   * Idempotent — it re-uses an existing call button and an existing submit-button
   * observer rather than adding a second one.
   */
  private decoratePromptControls(prompt: HTMLElement): void {
    const promptContainer = this.chatbot.getPromptContainer(prompt);
    if (promptContainer) {
      // Ensure ChatGPT does not get the SayPi control panel decorations (Phase 1)
      const isChatGPT = this.chatbot.getID?.() === "chatgpt";
      if (isChatGPT) {
        if (promptContainer.id === 'saypi-control-panel-main') {
          promptContainer.removeAttribute('id');
        }
        promptContainer.classList.remove('saypi-control-panel');
        // Phase 3+: When re‑enabling the control panel for ChatGPT, remove this
        // cleanup block and switch CHATGPT_FEATURES.enableControlPanel to true
        // in src/chatbots/ChatGPT.ts. Also verify the chosen container selector.
      }

      if (this.chatbot.getID?.() === "claude" && prompt.matches('[data-testid="chat-input"]')) {
        this.claudeComposer = { prompt, fieldset: promptContainer };
        // A pre-rendered pair can swap visibility without adding a single
        // node. Observe just this fieldset's class, never the whole page.
        this.domObserver?.observe(promptContainer, { attributes: true, attributeFilter: ["class"] });
        const placeholder = prompt.nextElementSibling;
        if (placeholder?.classList.contains("custom-placeholder")) placeholder.id = "claude-placeholder";
      }
      // Guest ChatGPT binds its controls by their native layout. Keep the
      // host's identifiers and child positions, adding our button last.
      const guest = prompt.matches(guestPromptSelector);
      if (!guest) promptContainer.classList.add("saypi-prompt-container");
      const controlsContainer = this.chatbot.getPromptControlsContainer(promptContainer);
      if (controlsContainer) {
        if (!guest) {
          controlsContainer.id = "saypi-prompt-controls-container";
          const ancestor = this.addIdPromptAncestor(controlsContainer);
          if (ancestor && !this.submitButtonMonitoredAncestors.has(ancestor)) {
            this.submitButtonMonitoredAncestors.add(ancestor);
            this.monitorForSubmitButton(ancestor);
          }
        }
        if (!document.getElementById("saypi-callButton")) {
          // On signed-in ChatGPT the last child is the entire native row.
          // Keep the call button after it even if Send was present on mount.
          const append = guest || (isChatGPT && controlsContainer.matches(trailingControlsSelector));
          const insertionPosition = !append && this.findSubmitButton(controlsContainer).found ? -1 : 0;
          // createButton attaches the element synchronously and only then awaits
          // the nickname for its label (#593), so the guard above is truthful and
          // this promise can only fail AFTER the button is in the DOM. Still, a
          // rejection here must be heard rather than swallowed.
          Promise.resolve(
            buttonModule.createCallButton(controlsContainer, insertionPosition)
          ).catch((error) => {
            logger.error("Call button creation failed", error);
          });
        }
        this.ensureFocusEntry(controlsContainer);
      }
    }
  }

  // Keep the entry available on guest pages and when the sidebar is
  // collapsed. ChatGPT's signed-in Voice/Send stays adjacent to the call.
  private focusEntry?: HTMLButtonElement;

  private ensureFocusEntry(container: HTMLElement): void {
    if (container === document.body || this.focusEntry?.parentElement === container) return;
    const id = this.chatbot.getID?.();
    if (id === "pi" || !this.chatbot.supportsFocusMode?.()) return;
    this.focusEntry?.remove();
    this.focusEntry = buttonModule.createEnterButton(container);
  }

  /**
   * Enforces the invariant that a decorated composer on a chatable page has a call
   * button. A host re-render can discard the injected button while REUSING the
   * prompt element. Every finder then reports
   * "already decorated" and nothing else would ever put the button back (#593).
   * Cheap enough to run once per mutation batch: two getElementById lookups and an
   * early return in the overwhelmingly common case.
   */
  private ensureCallButtonPresent(): void {
    if (!this.shouldDecorateUI()) {
      return;
    }
    const prompt = getDecoratedPrompt();
    const call = document.getElementById("saypi-callButton");
    if (call) {
      // ChatGPT can append or replace its native row without removing
      // our button. Move only the unfocused sibling to preserve focus.
      if (call.parentElement) this.ensureFocusEntry(call.parentElement);
      const row = call.nextElementSibling;
      if (row && this.chatbot.getID?.() === "chatgpt" &&
          call.parentElement?.matches(trailingControlsSelector) && row.matches("div:has(button)")) {
        if (document.activeElement === call) call.before(row);
        else row.after(call);
      }
      // Healthy: clear the budget so a LATER loss gets a full set of attempts.
      if (prompt) this.callButtonRestoreAttempts.delete(prompt);
      return;
    }
    if (!prompt) {
      // No decorated composer: the prompt paths above own this case.
      return;
    }
    // Restoring is only worth retrying while it can still work. If creation is
    // broken outright (no CallButton singleton, say) the button never appears, and
    // without a bound this check would re-run creation on every mutation batch of
    // a busy page forever.
    const attempts = this.callButtonRestoreAttempts.get(prompt) ?? 0;
    if (attempts >= DOMObserver.MAX_CALL_BUTTON_RESTORE_ATTEMPTS) {
      return;
    }
    this.callButtonRestoreAttempts.set(prompt, attempts + 1);
    logger.debug("Call button missing from a decorated composer — restoring it");
    this.decoratePromptControls(prompt);
    if (
      !document.getElementById("saypi-callButton") &&
      attempts + 1 >= DOMObserver.MAX_CALL_BUTTON_RESTORE_ATTEMPTS
    ) {
      logger.error(
        "Could not restore the call button after " +
          `${DOMObserver.MAX_CALL_BUTTON_RESTORE_ATTEMPTS} attempts; giving up on this composer`
      );
    }
  }

  /**
   * Identifies and returns the row containing the discover and threads buttons on pi.ai
   * @returns {element: HTMLElement | null, new: boolean} the container element for the control panel, and whether it was newly created
   */
  findControlPanel(searchRoot: Element): Observation {
    const id = "saypi-control-panel-main";
    var mainControlPanel = document.getElementById(id);
    if (mainControlPanel) {
      return Observation.foundAlreadyDecorated(id, mainControlPanel);
    }
    const selector = this.chatbot.getControlPanelSelector?.();
    if (!selector || !selector.trim()) {
      return Observation.notFound(id);
    }
    mainControlPanel = searchRoot.querySelector(selector);
    if (!mainControlPanel) {
      return Observation.notFound(id);
    }
    return new Observation(mainControlPanel, id, true, true, false);
  }

  decorateMainControlPanel(controlPanel: HTMLElement): void {
    const id = "saypi-control-panel-main";
    controlPanel.id = id;
    controlPanel.classList.add("saypi-control-panel");

    // Only Pi has a toolbar. Focus borrows the exit and theme buttons,
    // so a toolbar remount must not create duplicates behind it.
    if (this.chatbot.getID?.() !== "pi") return;
    if (!document.getElementById("saypi-exit-button")) {
      buttonModule.createExitButton(controlPanel, 1);
    }
    if (!document.getElementById("saypi-themeToggleButton")) {
      ThemeManager.getInstance().createThemeToggleButton(controlPanel, 3);
    }
  }

  findAndDecorateControlPanel(searchRoot: Element): Observation {
    const obs = this.findControlPanel(searchRoot);
    if (obs.found && obs.isNew && !obs.decorated && this.shouldDecorateUI()) {
      this.decorateMainControlPanel(obs.target as HTMLElement);
      return Observation.foundAndDecorated(obs);
    }
    return obs;
  }

  findSidebar(searchRoot: Element): Observation {
    const id = "saypi-sidebar";
    const legacyId = "saypi-side-panel";
    const existingSidebar =
      document.getElementById(id) || document.getElementById(legacyId);
    if (existingSidebar) {
      // Sidebar already exists, no need to search
      return Observation.foundAlreadyDecorated(
        existingSidebar.id || id,
        existingSidebar
      );
    }

    const selector = this.chatbot.getSidebarSelector();
    // Guard against empty selectors to prevent SyntaxError in querySelector
    if (!selector || selector.trim() === "") {
      return Observation.notFound(id);
    }

    const sidebar = searchRoot.querySelector(selector);
    if (sidebar) {
      return Observation.foundUndecorated(id, sidebar);
    }
    return Observation.notFound(id);
  }

  decorateSidebar(sidebar: HTMLElement): void {
    // Get chatbot-specific sidebar configuration
    const config = this.chatbot.getSidebarConfig(sidebar);
    if (!config) {
      console.debug('Sidebar decoration skipped - chatbot returned null config');
      return;
    }

    // Standardize sidebar identification & styling
    sidebar.id = "saypi-sidebar";
    sidebar.classList.add("saypi-sidebar", "saypi-control-panel");
    // Maintain legacy class for backwards-compatible styling during transition
    sidebar.classList.add("saypi-side-panel");

    const { buttonContainer, buttonStyle, insertPosition = 0, createButton } = config;

    // Create buttons using the appropriate style
    const sidebarFocus = this.chatbot.getID?.() === "pi";

    // If chatbot provides custom button creator, use it
    if (createButton) {
      const settingsButton = createButton({
        label: getMessage('voiceSettings'),
        icon: IconModule.bubbleBw,
        onClick: () => openSettings(),
      });
      addChild(buttonContainer, settingsButton, insertPosition);
    } else if (buttonStyle === "menu") {
      // Menu-style buttons for compact sidebars (e.g., Pi.ai)
      if (sidebarFocus) {
        buttonModule.createImmersiveModeMenuButton(
          buttonContainer,
          insertPosition
        );
      }
      buttonModule.createSettingsMenuButton(
        buttonContainer,
        sidebarFocus ? insertPosition + 1 : insertPosition
      );
    } else {
      // Control-style buttons for larger panels
      if (sidebarFocus) {
        buttonModule.createImmersiveModeButton(
          buttonContainer,
          insertPosition
        );
      }
      buttonModule.createSettingsButton(
        buttonContainer,
        sidebarFocus ? insertPosition + 1 : insertPosition
      );
    }
  }

  findAndDecorateSidebar(searchRoot: Element): Observation {
    const obs = this.findSidebar(searchRoot);
    if (obs.found && obs.isNew && !obs.decorated && this.shouldDecorateUI()) {
      this.decorateSidebar(obs.target as HTMLElement);
      return Observation.foundAndDecorated(obs);
    }
    return obs;
  }

  findDiscoveryPanel(searchRoot: Element): Observation {
    const id = "saypi-discovery-panel";
    const existingDiscoveryPanel = document.getElementById(id);
    if (existingDiscoveryPanel) {
      // Discovery panel already exists, no need to search
      return Observation.foundAlreadyDecorated(id, existingDiscoveryPanel);
    }

    const discoverySelector = this.chatbot.getDiscoveryPanelSelector?.();
    if (!discoverySelector || !discoverySelector.trim()) {
      return Observation.notFound(id);
    }

    const discoveryPanel = searchRoot.querySelector(discoverySelector);
    if (discoveryPanel) {
      return Observation.foundUndecorated(id, discoveryPanel);
    }
    return Observation.notFound(id);
  }

  decorateDiscoveryPanel(discoveryPanel: HTMLElement): void {
    discoveryPanel.id = "saypi-discovery-panel";
  }

  findAndDecorateDiscoveryPanel(searchRoot: Element): Observation {
    const obs = this.findDiscoveryPanel(searchRoot);
    if (obs.found && obs.isNew && !obs.decorated) {
      this.decorateDiscoveryPanel(obs.target as HTMLElement);
    }
    return Observation.foundAndDecorated(obs);
  }

  findAndDecorateVoiceSettings(searchRoot: Element): Observation {
    const obs = this.findVoiceSettings(searchRoot);
    if (obs.isUndecorated()) {
      // decorate voice settings
      this.decorateVoiceSettings(obs.target as HTMLElement);
    }
    return Observation.foundAndDecorated(obs);
  }

  findVoiceSettings(searchRoot: Element): Observation {
    const id = "saypi-voice-settings";
    const existingVoiceSettings = document.getElementById(id);
    if (existingVoiceSettings) {
      // Voice settings already exist, no need to search
      return Observation.foundAlreadyDecorated(id, existingVoiceSettings);
    }

    const voiceSettingsSelector = this.chatbot.getVoiceSettingsSelector?.();
    if (!voiceSettingsSelector || !voiceSettingsSelector.trim()) {
      return Observation.notFound(id);
    }

    const voiceSettings = searchRoot.querySelector(voiceSettingsSelector);
    if (voiceSettings) {
      return Observation.foundUndecorated(id, voiceSettings);
    }
    return Observation.notFound(id);
  }

  decorateVoiceSettings(voiceSettingsElement: HTMLElement): void {
    new PiVoiceSettings(
      this.chatbot,
      UserPreferenceModule.getInstance(),
      voiceSettingsElement
    );
  }

  findSubmitButton(searchRoot: Element): Observation {
    const id = "saypi-submitButton";
    const existingSubmitButton = document.getElementById(id);
    if (existingSubmitButton) {
      // Submit button already exists, no need to search
      return Observation.foundAlreadyDecorated(id, existingSubmitButton);
    }

    const submitButton = searchRoot.querySelector(
      this.chatbot.getPromptSubmitButtonSelector()
    );
    if (submitButton) {
      return Observation.foundUndecorated(id, submitButton);
    }
    return Observation.notFound(id);
  }

  decorateSubmitButton(submitButton: HTMLElement): void {
    submitButton.id = "saypi-submitButton";
  }

  findAndDecorateSubmitButton(searchRoot: Element): Observation {
    const obs = this.findSubmitButton(searchRoot);
    if (obs.isUndecorated()) {
      this.decorateSubmitButton(obs.target as HTMLElement);
    }
    return Observation.foundAndDecorated(obs);
  }

  addIdPromptAncestor(container: Element): HTMLElement | null {
    // climb up the DOM tree until we find a div with class 'w-full'
    let parent = container.parentElement;
    while (parent) {
      if (parent.classList.contains("w-full")) {
        parent.id = "saypi-prompt-ancestor";
        return parent as HTMLElement;
      }
      parent = parent.parentElement;
    }
    return null;
  }

  findPrompt(searchRoot: Element): Observation {
    const id = "saypi-prompt";
    const existingPrompt = getDecoratedPrompt();
    if (existingPrompt) {
      // Prompt already exists, no need to search
      return Observation.foundAlreadyDecorated(id, existingPrompt);
    }

    const promptInput = this.chatbot.getPromptInput(searchRoot);
    if (promptInput) {
      return Observation.foundUndecorated(id, promptInput);
    }
    return Observation.notFound(id);
  }

  findAndDecoratePrompt(searchRoot: Element): Observation {
    const obs = this.findPrompt(searchRoot);
    if (obs.found && obs.isNew && !obs.decorated && this.shouldDecorateUI()) {
      this.decoratePrompt(obs.target as HTMLElement);
      return Observation.foundAndDecorated(obs);
    }
    return obs;
  }

  findAudioControls(searchRoot: Element): Observation {
    const className = "saypi-audio-controls";
    const existingAudioControls = searchRoot.querySelector("." + className);
    if (existingAudioControls) {
      // Audio controls already exist, no need to search
      return Observation.foundAlreadyDecorated(className, existingAudioControls);
    }

    const audioControls = this.chatbot.getAudioControls(searchRoot);
    if (audioControls) {
      // Check if the found element already has the class (might have been added dynamically)
      if (audioControls.classList.contains(className)) {
        return Observation.foundAlreadyDecorated(className, audioControls);
      }
      return Observation.foundUndecorated(className, audioControls);
    }
    return Observation.notFound(className);
  }

  decorateAudioControls(audioControls: HTMLElement): void {
    audioControls.classList.add("saypi-audio-controls");
  }

  findAndDecorateAudioControls(searchRoot: Element): Observation {
    const obs = this.findAudioControls(searchRoot);
    if (obs.isUndecorated() && this.shouldDecorateUI()) {
      this.decorateAudioControls(obs.target as HTMLElement);
      return Observation.foundAndDecorated(obs);
    }
    return obs;
  }

  findAudioOutputButton(searchRoot: Element): Observation {
    const id = "saypi-audio-output-button";
    const existingAudioOutputButton = document.getElementById(id);
    if (existingAudioOutputButton) {
      // Audio output button already exists, no need to search
      return Observation.foundAlreadyDecorated(id, existingAudioOutputButton);
    }

    const selector = this.chatbot.getAudioOutputButtonSelector?.();
    if (!selector || !selector.trim()) {
      return Observation.notFound(id);
    }

    const audioOutputButton = searchRoot.querySelector(selector);
    if (audioOutputButton) {
      return Observation.foundUndecorated(id, audioOutputButton);
    }
    return Observation.notFound(id);
  }

  decorateAudioOutputButton(audioOutputButton: HTMLElement): void {
    audioOutputButton.id = "saypi-audio-output-button";
  }

  findAndDecorateAudioOutputButton(searchRoot: Element): Observation {
    const obs = this.findAudioOutputButton(searchRoot);
    if (obs.isUndecorated()) {
      this.decorateAudioOutputButton(obs.target as HTMLElement);
    }
    return Observation.foundAndDecorated(obs);
  }

  findChatHistory(searchRoot: HTMLElement): Observation {
    const id = "saypi-chat-history";
    // Check globally to avoid assigning the same id in different subtrees
    const existingChatHistory = document.getElementById(id);
    if (existingChatHistory) {
      // Chat history already exists, no need to search
      return Observation.foundAlreadyDecorated(id, existingChatHistory);
    }
    const chatHistory = this.chatbot.getChatHistory(searchRoot);
    if (chatHistory) {
      return Observation.foundUndecorated(id, chatHistory);
    }
    return Observation.notFound(id);
  }

  decorateChatHistory(chatHistory: HTMLElement): void {
    if (this.ttsUiMgr) {
      // teardown existing TTS UI manager to release resources
      this.ttsUiMgr.teardown();
    }
    this.ttsUiMgr = new ChatHistorySpeechManager(this.chatbot, chatHistory);
  }

  findAndDecorateChatHistory(searchRoot: HTMLElement): Observation {
    const obs = this.findChatHistory(searchRoot);
    if (obs.found && obs.isNew && !obs.decorated) {
      // decorate chat history
      this.decorateChatHistory(obs.target as HTMLElement);
    } else if (obs.found && obs.decorated) {
      return Observation.foundAlreadyDecorated(
        obs.id,
        obs.target as HTMLElement
      );
    }
    if (!obs.found) {
      return Observation.notFound("saypi-chat-history");
    }
    return Observation.foundAndDecorated(obs);
  }
  
  /**
   * Progressively searches for the chat history with exponential backoff
   * This makes the chat history detection more resilient to timing differences
   * between when UI elements are added to the DOM
   */
  startChatHistoryProgressiveSearch(attempt = 1, maxAttempts = 10): void {
    // Base delay is 100ms, with exponential backoff up to ~3 seconds between attempts
    const delay = Math.min(100 * Math.pow(1.5, attempt - 1), 3000);
    
    setTimeout(() => {
      const chatHistoryObs = this.findAndDecorateChatHistory(document.body);
      
      if (chatHistoryObs.found) {
        logger.debug(`Chat history found on progressive search attempt ${attempt}`);
      } else if (attempt < maxAttempts) {
        logger.debug(`Chat history not found on attempt ${attempt}, retrying in ${delay}ms`);
        this.startChatHistoryProgressiveSearch(attempt + 1, maxAttempts);
      } else {
        logger.debug(`Failed to find chat history after ${maxAttempts} attempts`);
      }
    }, delay);
  }
}
