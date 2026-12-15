import { AssistantResponse, UserMessage } from "../dom/MessageElements";
import EventBus from "../events/EventBus";
import { Observation } from "../dom/Observation";
import { UserPreferenceModule } from "../prefs/PreferenceModule";
import { VoiceSelector } from "../tts/VoiceMenu";
import { AbstractChatbot, AbstractUserPrompt } from "./AbstractChatbots";
import { UserPrompt, SidebarConfig } from "./Chatbot";
import { ClaudeVoiceMenu } from "./ClaudeVoiceMenu";
import { ClaudeResponse } from "./claude/ClaudeResponse";
import { dispatchSubmitWhenIdle, isClaudeGenerating } from "./claude/submitGate";

// The prompt writer and the submit listener use different chatbot instances.
// A single pending turn per document keeps a second final transcript from
// reviving an earlier animation, preference lookup or deferred Enter (#751).
let cancelPendingSubmit: (() => void) | undefined;

function guardClaudeSubmit(composer: HTMLElement, preferences: UserPreferenceModule) {
  cancelPendingSubmit?.();
  const path = location.pathname;
  // ProseMirror may wrap the plain transcript in a paragraph before the
  // next frame. Match its text and cancel on input even if an edit is undone.
  let draft = composer.textContent;
  const controller = new AbortController();
  const { signal } = controller;
  const cancel = () => {
    if (signal.aborted) return;
    controller.abort();
    EventBus.off("session:ended", cancel);
    EventBus.off("session:started", cancel);
    EventBus.off("userPreferenceChanged", onPreferenceChange);
    cancelPendingSubmit = undefined;
  };
  const onPreferenceChange = (change: { autoSubmit?: boolean }) => {
    if (change.autoSubmit === false) cancel();
  };
  cancelPendingSubmit = cancel;
  EventBus.on("session:ended", cancel);
  EventBus.on("session:started", cancel);
  EventBus.on("userPreferenceChanged", onPreferenceChange);
  window.addEventListener("pagehide", cancel, { signal });
  window.addEventListener("popstate", cancel, { signal });
  composer.addEventListener("input", cancel, { signal, capture: true });
  composer.addEventListener("keydown", (event) => {
    if (event.key === "Enter") cancel();
  }, { signal, capture: true });

  return {
    signal,
    cancel,
    recordDraft() {
      draft = composer.textContent;
    },
    isCurrent() {
      // A route change or programmatic edit need not emit an input event.
      if (
        location.pathname !== path ||
        document.getElementById("saypi-prompt") !== composer ||
        composer.closest("fieldset.opacity-0") ||
        composer.textContent !== draft ||
        !preferences.getCachedAutoSubmit()
      ) cancel();
      return !signal.aborted;
    },
  };
}

class ClaudeChatbot extends AbstractChatbot {
  private promptCache: Map<HTMLElement, ClaudePrompt> = new Map();
  private composerControls?: HTMLElement;

  getName(): string {
    return "Claude";
  }

  getID(): string {
    return "claude";
  }

  getVoiceMenu(
    preferences: UserPreferenceModule,
    element: HTMLElement
  ): VoiceSelector {
    return new ClaudeVoiceMenu(this, preferences, element);
  }

  getPrompt(element: HTMLElement): UserPrompt {
    if (!this.promptCache.has(element)) {
      this.promptCache.set(element, new ClaudePrompt(element));
    }
    return this.promptCache.get(element) as ClaudePrompt;
  }

  /**
   * Get the prompt input editor element
   * @param searchRoot Search is optimised to start in the search root element, but will fall back to the document if not found
   * @returns The prompt input element, or null if not found
   */
  getPromptInput(searchRoot: Element): HTMLElement {
    const selector = this.getPromptTextInputSelector();
    const localPromptInput = searchRoot.querySelector(selector) as HTMLElement;
    if (localPromptInput?.isConnected) {
      return localPromptInput;
    }
    return document.querySelector(selector) as HTMLElement;
  }

  getPromptContainer(prompt: HTMLElement): HTMLElement {
    return prompt.closest("fieldset:not(.opacity-0)") as HTMLElement;
  }

  getPromptControlsContainer(promptContainer: HTMLElement): HTMLElement {
    const editor = promptContainer.querySelector('[data-testid="chat-input"]');
    if (!editor) {
      // The earlier composer has a dedicated controls row.
      return promptContainer.querySelector("div.flex.gap-2.w-full.items-center") as HTMLElement;
    }

    // In a thread Claude floats Attach, Dictate and Send over the textbox,
    // reserving just their own widths. Add our pair to the separate model row
    // instead. A composer with no model row gets a group below the editor.
    const existing = promptContainer.querySelector<HTMLElement>(".saypi-claude-controls");
    if (existing) return existing;
    const footer = promptContainer.querySelector('[data-testid="model-selector-dropdown"]')
      ?.closest("fieldset > div");
    // Retain the same button and voice picker when the host replaces its
    // footer so the active state and subscription stay on the same nodes.
    const controls = this.composerControls ??= document.createElement("div");
    controls.classList.add("saypi-claude-controls");
    const host = footer && !footer.contains(editor) ? footer : promptContainer;
    host.append(controls);
    return controls;
  }

  getPromptTextInputSelector(): string {
    // Claude sometimes pre-renders a second, hidden fieldset.
    return "div[enterkeyhint]:not(fieldset.opacity-0 *)";
  }

  getPromptSubmitButtonSelector(): string {
    return "fieldset div[data-state] button[type=\"button\"].font-medium";
  }

  getAudioControls(searchRoot: Element): HTMLElement {
    return searchRoot.ownerDocument!.querySelector(this.getAudioControlsSelector()) as HTMLElement;
  }

  getAudioControlsSelector(): string {
    // Bootstrap marks the call button's container in both Claude layouts.
    return "#saypi-prompt-controls-container";
  }

  getAudioOutputButtonSelector(): string {
    // audio button is the last button element in the audio controls container
    return ".saypi-audio-controls > div > div.relative.flex.items-center.justify-end.self-end.p-2 > button";
  }

  getControlPanelSelector(): string {
    return ".flex.items-center.grow";
  }

  getSidebarSelector(): string {
    // Match Claude's primary navigation sidebar. Prefer the nav element, but allow for non-English labels.
    return [
      'nav[aria-label="Sidebar"]',
      '.z-sidebar nav[aria-label]'
    ].join(", ");
  }

  getChatPath(): string {
    return "/chat";
  }

  isChatablePath(path: string): boolean {
    if (path.startsWith("/code")) return false; // chat not supported for Claude Code coding agents
    return (
      path.includes("/new") ||
      path.includes("/chat") ||
      path.includes("/project")
    );
  }

  getVoiceMenuSelector(): string {
    return ".voice-menu"; // we define our own voice menu for Claude
  }

  getVoiceSettingsSelector(): string {
    return "div.mx-auto.w-full.px-6.py-10 > div.grid.grid-cols-2.gap-4";
  }

  getChatHistory(searchRoot: HTMLElement): HTMLElement {
    const selector = this.getChatHistorySelector();
    const localChatHistory = searchRoot.querySelector(selector) as HTMLElement;
    if (localChatHistory) {
      return localChatHistory;
    }
    //return searchRoot.ownerDocument.querySelector(selector) as HTMLElement;
    return null as unknown as HTMLElement;
  }

  getChatHistorySelector(): string {
    // Claude.ai removed gap-3 class from chat history container (Dec 2025)
    return ".flex-1.flex.flex-col.px-4.max-w-3xl.mx-auto.w-full.pt-1";
  }

  getPastChatHistorySelector(): string {
    return "#saypi-chat-history"; // identical to chat history
  }

  getRecentChatHistorySelector(): string {
    return "#saypi-chat-history"; // identical to chat history
  }

  getDiscoveryPanelSelector(): string {
    // note: depends on the sidebar having already been identified
    return "#saypi-sidebar + div, #saypi-side-panel + div";
  }

  getAssistantResponseSelector(): string {
    return 'div[data-is-streaming]:has(> div[class*="font-claude-response"])';
  }

  getUserPromptSelector(): string {
    return 'div.mb-1.mt-1';
  }

  getUserMessageContentSelector(): string {
    return "div[class*='font-user-message']";
  }

  getAssistantResponseContentSelector(): string {
    return "div[class*='font-claude-response']";
  }

  getAssistantResponse(
    element: HTMLElement,
    includeInitialText?: boolean
  ): AssistantResponse {
    return super.getAssistantResponse(element, includeInitialText);
  }

  protected createAssistantResponse(
    element: HTMLElement,
    includeInitialText?: boolean,
    isStreaming?: boolean
  ): AssistantResponse {
    return new ClaudeResponse(element, includeInitialText);
  }

  getUserMessage(element: HTMLElement): UserMessage {
    return new UserMessage(element, this);
  }

  getExtraCallButtonClasses(): string[] {
    return ["claude-call-button", "rounded-full", "claude-mobile-call-button"];
  }

  getContextWindowCapacityCharacters(): number {
    return 200000; // Claude has a 200k token limit
  }

  simulateFormSubmit(): boolean {
    cancelPendingSubmit?.();
    const composer = document.getElementById("saypi-prompt");
    if (!composer || composer.closest("fieldset.opacity-0")) {
      console.error("Cannot submit prompt for Claude: No prompt composer found.");
      return false;
    }

    const submit = () => {
      const enterEvent = new KeyboardEvent("keydown", {
        bubbles: true,
        key: "Enter",
        keyCode: 13,
        which: 13,
      });
      composer.dispatchEvent(enterEvent);
      console.debug("Dispatched Enter keydown event to Claude at", Date.now());
    };
    if (!isClaudeGenerating()) {
      submit();
      return true;
    }

    // Claude ignores Enter during generation (#488). The original turn's
    // typing and preference checks have finished. Keep guarding the draft
    // through every delayed poll, including the 30s best-effort attempt.
    const pending = guardClaudeSubmit(composer, this.preferences);
    let timer: number;
    pending.signal.addEventListener("abort", () => window.clearTimeout(timer));
    dispatchSubmitWhenIdle({
      isGenerating: isClaudeGenerating,
      schedule: (poll, ms) => {
        timer = window.setTimeout(() => {
          if (pending.isCurrent()) poll();
        }, ms);
      },
      submit: () => {
        pending.cancel();
        submit();
      },
    });
    return true;
  }

  getSidebarConfig(sidebar: HTMLElement): SidebarConfig | null {
    // Claude's sidebar groups "New chat" in its own container above the scrollable
    // area, with the primary navigation (Chats, Projects, Artifacts, Customize, …)
    // in a separate flex column. We append our voice-settings button after the last
    // item in that navigation column.
    //
    // Claude restructures and *localizes* these labels frequently, so we identify the
    // column structurally (a flex column of short-labelled link/button rows) rather
    // than by hard-coded English label text. Known English labels are used only as a
    // preference signal to disambiguate when more than one column looks menu-like
    // (e.g. a recent-chats list); they are never required.
    const NAV_LABEL_MAX_LEN = 30;
    // Representative current labels (verified on the live Claude sidebar
    // 2026-06-13: Chats / Projects / Artifacts / Customize). Only a soft
    // preference hint to disambiguate when several columns look menu-like;
    // never required, so localized/relabelled sidebars still work.
    const KNOWN_LABELS = ["chats", "projects", "artifacts", "customize", "code"];

    // The visible label of a row's link/button control, whitespace-collapsed.
    // Measured on the control (not the whole row, which may carry icons/badges
    // whose text would otherwise inflate the length or defeat label matching).
    const controlLabel = (child: Element): string | null => {
      const control = child.matches("a, button")
        ? child
        : child.querySelector("a, button");
      if (!control) return null;
      return (control.textContent ?? "").replace(/\s+/g, " ").trim();
    };

    // A nav item is a row whose control has a short, non-empty label.
    // Recent-chats rows carry long free-text titles and are excluded by the cap.
    const isNavItem = (child: Element): boolean => {
      const label = controlLabel(child);
      return !!label && label.length <= NAV_LABEL_MAX_LEN;
    };

    const knownLabelCount = (container: Element): number =>
      Array.from(container.children).filter((child) => {
        const label = controlLabel(child);
        return label != null && KNOWN_LABELS.includes(label.toLowerCase());
      }).length;

    const navColumns = (
      Array.from(sidebar.querySelectorAll("div.flex.flex-col")) as HTMLElement[]
    ).filter((column) => Array.from(column.children).filter(isNavItem).length >= 3);

    // Claude nests the nav column inside outer flex columns that can themselves look
    // menu-like; keep only the innermost qualifying columns so the button lands among
    // the nav items rather than as a sibling of the whole column.
    const candidates = navColumns.filter(
      (column) => !navColumns.some((other) => other !== column && column.contains(other))
    );

    if (candidates.length === 0) {
      console.warn(
        "[Claude] sidebar: Could not find menu container with navigation items"
      );
      return null;
    }

    // Prefer the column with the most recognised labels; otherwise keep document
    // order (the primary nav sits above any recent-chats list). Sort is stable, so
    // ties preserve the first-in-document candidate.
    const menuContainer = candidates
      .slice()
      .sort((a, b) => knownLabelCount(b) - knownLabelCount(a))[0];

    return {
      buttonContainer: menuContainer,
      buttonStyle: "menu",
      // Append after the last existing nav item (#272: "after Code").
      insertPosition: menuContainer.children.length,
    };
  }
}

// Claude response parsing moved to ./claude/ClaudeResponse.ts

// Exported for contract testing (#351): tests assert the clone is inserted as the
// next sibling of #saypi-prompt — the adjacency claude.scss keys its native-placeholder
// suppression off.
export function findAndDecorateCustomPlaceholderElement(
  prompt: HTMLElement
): Observation {
  const existing = prompt.parentElement?.querySelector("#claude-placeholder");
  if (existing) {
    return Observation.foundAlreadyDecorated("claude-placeholder", existing);
  } else {
    // find and copy the existing placeholder element
    const originalPlaceholder = prompt.querySelector("p[data-placeholder]");
    const placeholder = originalPlaceholder
      ? (originalPlaceholder.cloneNode(true) as HTMLElement)
      : document.createElement("p");
    placeholder.classList.add("custom-placeholder");
    placeholder.id = "claude-placeholder";
    // ensure attribute exists for ::before content rendering
    if (!placeholder.hasAttribute("data-placeholder")) {
      placeholder.setAttribute("data-placeholder", "");
    }
    // add custom placeholder element as a sibling to the prompt element (sic)
    prompt.insertAdjacentElement("afterend", placeholder);
    return new Observation(placeholder, placeholder.id, true, true, true);
  }
}

class ClaudePrompt extends AbstractUserPrompt {
  protected beginSubmission() {
    return guardClaudeSubmit(this.element, this.preferences);
  }

  private placeholderInitialized = false;
  private promptElement: HTMLDivElement;
  private placeholderManager!: PlaceholderManager;
  readonly PROMPT_CHARACTER_LIMIT = 200000;

  constructor(element: HTMLElement) {
    super(element);
    this.promptElement = element as HTMLDivElement;
    this.initializePlaceholderManager(this.promptElement);
  }

  /**
   * Initialize the placeholder manager for the prompt element
   * This method is self-healing, in that it will reinitialize the placeholder manager
   * if the custom placeholder element is removed from the DOM for any reason.
   */
  initializePlaceholderManager(promptElement: HTMLElement): void {
    if (this.placeholderInitialized) {
      console.debug("Placeholder manager already initialized; skipping");
      return;
    }
    this.placeholderInitialized = true;
    const observation = findAndDecorateCustomPlaceholderElement(promptElement);
    if (!observation.found) {
      console.error(
        "Failed to find or decorate the custom placeholder element for Claude's prompt."
      );
      return;
    }

    // Create new placeholder manager
    this.placeholderManager = new PlaceholderManager(
      promptElement,
      observation.target as HTMLElement,
      this.getDefaultPlaceholderText()
    );
    console.debug("Placeholder manager initialized");

    // Add mutation observer to detect when target is removed
    const observer = new MutationObserver((mutations) => {
      mutations.forEach((mutation) => {
        if (mutation.type === "childList") {
          const removedNodes = Array.from(mutation.removedNodes);
          if (removedNodes.includes(observation.target as Node)) {
            console.debug(
              "Custom placeholder element removed. Skipping reinitialize due to guard."
            );
            observer.disconnect();
          }
        }
      });
    });
  }

  setText(text: string): void {
    this.promptElement.innerText = text;
    this.placeholderManager.updatePlaceholderVisibility();
  }
  getText(): string {
    return this.promptElement.innerText;
  }

  /**
   * Set the placeholder text for the prompt element, which is displayed when the prompt is empty
   * @param text
   */
  setPlaceholderText(text: string): void {
    this.placeholderManager.setPlaceholder(text);
  }

  /**
   * Get the placeholder text for the prompt element, which is displayed when the prompt is empty
   * @returns placeholder text or empty string if the prompt is not empty
   */
  getPlaceholderText(): string {
    const placeholder = this.promptElement.querySelector(
      "p[data-placeholder]"
    ) as HTMLParagraphElement;
    // If placeholderManager not yet initialized, fall back to standard placeholder attribute
    const managerText = this.placeholderManager
      ? this.placeholderManager.getPlaceholder()
      : undefined;
    return (
      managerText ||
      placeholder?.getAttribute("data-placeholder") ||
      ""
    );
  }

  getDefaultPlaceholderText(): string {
    const placeholder = this.promptElement.querySelector(
      "p[data-placeholder]"
    ) as HTMLParagraphElement;
    return placeholder?.getAttribute("data-placeholder") || "Talk to Claude...";
  }

  /**
   * Clear the prompt element
   */
  clear(): void {
    this.setText(""); // clear the text
    this.placeholderManager.setPlaceholder(this.getDefaultPlaceholderText()); // restore default placeholder
    const promptParagraphs = this.promptElement.querySelectorAll("p:not([data-placeholder])");
    promptParagraphs.forEach((p) => p.remove()); // remove any other paragraphs
  }
}

class PlaceholderManager {
  private input: HTMLElement;
  private customPlaceholder: HTMLElement | null;
  private placeholderText: string;

  constructor(
    inputElement: HTMLElement,
    placeholderElement: HTMLElement,
    initialPlaceholder: string
  ) {
    this.input = inputElement;
    this.customPlaceholder = placeholderElement;
    this.placeholderText = initialPlaceholder;
    this.initializePlaceholder();
  }

  initializePlaceholder() {
    // set initial placeholder text and bind event listeners for all edit operations
    this.setPlaceholder(this.placeholderText);

    // any keyboard input
    this.input.addEventListener("input", this.handleInput.bind(this));
    // paste from clipboard
    this.input.addEventListener("paste", () => setTimeout(() => this.handleInput(), 0));
    // cut to clipboard
    this.input.addEventListener("cut", () => setTimeout(() => this.handleInput(), 0));
    // note: undo/redo is not covered

    // set initial visibility
    this.updatePlaceholderVisibility();
  }

  handleInput() {
    // Defer evaluation to after DOM updates (handles select-all + cut/undo cases)
    setTimeout(() => this.updatePlaceholderVisibility(), 0);
  }

  isPromptEmpty() {
    return this.input.textContent === "";
  }

  promptEmptied() {
    this.showCustomPlaceholder();
    this.hideStandardPlaceholder();
  }

  promptFilled() {
    this.hideCustomPlaceholder();
  }

  updatePlaceholderVisibility() {
    if (this.isPromptEmpty()) {
      this.promptEmptied();
    } else {
      this.promptFilled();
    }
  }

  setPlaceholder(newPlaceholder: string) {
    this.placeholderText = newPlaceholder;
    // only set the placeholder text if the prompt is empty
    if (this.isPromptEmpty()) {
      const el = this.getOrCreateCustomPlaceholder();
      el.setAttribute("data-placeholder", this.placeholderText);
      this.updatePlaceholderVisibility();
    }
  }

  getPlaceholder() {
    return this.placeholderText;
  }

  /**
   * Get Claude's own placeholder element, which is hidden when the prompt is not empty
   */
  protected getStandardPlaceholder(): HTMLParagraphElement | null {
    return this.input.querySelector("p[data-placeholder]");
  }
  private hideStandardPlaceholder() {
    const placeholder = this.getStandardPlaceholder();
    if (placeholder) {
      placeholder.style.visibility = "hidden";
    }
  }

  private getOrCreateCustomPlaceholder(): HTMLElement {
    if (this.customPlaceholder) {
      return this.customPlaceholder;
    }
    const placeholder = findAndDecorateCustomPlaceholderElement(this.input);
    if (placeholder.found) {
      this.customPlaceholder = placeholder.target as HTMLElement;
      return this.customPlaceholder;
    }
    throw new Error(
      "Failed to find or create the custom placeholder element. Ensure the prompt is empty."
    );
  }

  private showCustomPlaceholder() {
    this.customPlaceholder = this.getOrCreateCustomPlaceholder();
    this.customPlaceholder.setAttribute("data-placeholder", this.placeholderText);
  }

  private hideCustomPlaceholder() {
    if (this.customPlaceholder) {
      // remove the custom placeholder element from the DOM
      this.customPlaceholder.parentNode?.removeChild(this.customPlaceholder);
      this.customPlaceholder = null;
    }
  }
}

export { ClaudeChatbot, ClaudePrompt };
