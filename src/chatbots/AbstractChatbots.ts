import { getDecoratedPrompt } from "./PromptElement";
import { Chatbot, UserPrompt, SidebarConfig } from "./Chatbot";
import { UserPreferenceModule } from "../prefs/PreferenceModule";
import EventBus from "../events/EventBus";
import { shortenTranscript } from "../TextModule";
import { ImmersionStateChecker } from "../ImmersionServiceLite";
import { AssistantResponse, UserMessage } from "../dom/MessageElements";

/** True when the tab is in the background, where animation frames are suspended. */
function isDocumentHidden(): boolean {
  return typeof document !== "undefined" && document.hidden === true;
}

/**
 * Schedules the next step of the prompt-typing animation (issue #101).
 *
 * Browsers do not run `requestAnimationFrame` callbacks in a hidden tab, so a
 * chain of frames stalls the moment the user switches away — and with it the
 * `saypi:autoSubmit` that ends the chain, stranding the transcript unsent in
 * the composer. While a frame is pending we therefore also watch for the tab
 * going hidden and hand over to `onHidden`, which finishes the turn in one step
 * (nobody is watching an animation they cannot see).
 *
 * Whichever path fires first wins and the other becomes a no-op, so exactly one
 * of them runs — including when the browser flushes the parked frame on the
 * user's return. In a visible tab the frame always wins, leaving foreground
 * behaviour unchanged.
 */
function scheduleTypingStep(onFrame: () => void, onHidden: () => void, signal?: AbortSignal): void {
  if (signal?.aborted) return;
  let frame: number;
  let settled = false;
  const abort = () => settle();
  const settle = (step?: () => void) => {
    if (settled) return;
    settled = true;
    document.removeEventListener("visibilitychange", onVisibilityChange);
    signal?.removeEventListener("abort", abort);
    if (step !== onFrame) globalThis.cancelAnimationFrame?.(frame);
    step?.();
  };
  function onVisibilityChange() {
    if (isDocumentHidden()) settle(onHidden);
  }
  document.addEventListener("visibilitychange", onVisibilityChange);
  signal?.addEventListener("abort", abort);
  frame = requestAnimationFrame(() => settle(onFrame));
}

export abstract class AbstractChatbot implements Chatbot {
    protected readonly preferences = UserPreferenceModule.getInstance();
    private assistantResponseCache = new WeakMap<HTMLElement, AssistantResponse>();
  
  
    public getCachedAssistantResponse(element: HTMLElement): AssistantResponse | undefined {
      return this.assistantResponseCache.get(element);
    }

    public clearCachedAssistantResponse(element: HTMLElement): boolean {
      return this.assistantResponseCache.delete(element);
    }

    abstract getChatHistory(searchRoot: HTMLElement): HTMLElement;
    abstract getChatHistorySelector(): string;
    abstract getPastChatHistorySelector(): string;
    abstract getRecentChatHistorySelector(): string;
    abstract getVoiceSettingsSelector(): string;
    abstract getDiscoveryPanelSelector(): string;
    abstract getAudioOutputButtonSelector(): string;
    abstract getAudioControls(searchRoot: Element): HTMLElement;
    abstract getAudioControlsSelector(): string;
    abstract getControlPanelSelector(): string;
    abstract getSidebarSelector(): string;
    abstract getPromptTextInputSelector(): string;
    abstract getPromptSubmitButtonSelector(): string;
    abstract getAssistantResponseSelector(): string;
    abstract getAssistantResponseContentSelector(): string;
    abstract getUserPromptSelector(): string;
    abstract getUserMessageContentSelector(): string;
    abstract getChatPath(): string;
    abstract isChatablePath(path: string): boolean;
    abstract getExtraCallButtonClasses(): string[];
    abstract getContextWindowCapacityCharacters(): number;
    abstract getPrompt(element: HTMLElement): UserPrompt;
    abstract getPromptInput(searchRoot: Element): HTMLElement; // search for the prompt input element
    abstract getPromptContainer(prompt: HTMLElement): HTMLElement;
    abstract getPromptControlsContainer(promptContainer: HTMLElement): HTMLElement;
    
    abstract simulateFormSubmit(): boolean;
    abstract getSidebarConfig(sidebar: HTMLElement): SidebarConfig | null;

    supportsFocusMode(): boolean {
      return false;
    }

    /** See {@link Chatbot.mountsChatHistoryMidTurn}. Only pi.ai overrides this. */
    mountsChatHistoryMidTurn(): boolean {
      return false;
    }

    protected abstract createAssistantResponse(element: HTMLElement, includeInitialText?: boolean, isStreaming?: boolean): AssistantResponse;

    getAssistantResponse(element: HTMLElement, includeInitialText?: boolean, isStreaming?: boolean): AssistantResponse {
      if (this.assistantResponseCache.has(element)) {
        // TODO: Consider if includeInitialText should affect a cached instance.
        // For now, returning cached instance directly as per user agreement.
        // console.debug(`Cache hit for element (xpathHash: ${this.simpleHash(this.getElementXPath(element))}, utteranceId: ${element.dataset.utteranceId || "N/A"})`);
        return this.assistantResponseCache.get(element)!;
      }
      const newResponse = this.createAssistantResponse(element, includeInitialText, isStreaming);
      this.assistantResponseCache.set(element, newResponse);
      // console.debug(`Cache miss for element (xpathHash: ${this.simpleHash(this.getElementXPath(element))}, utteranceId: ${element.dataset.utteranceId || "N/A"})`);
      return newResponse;
    }
    abstract getUserMessage(element: HTMLElement): UserMessage;
    abstract getName(): string;
    // getVoiceMenu / getVoiceMenuSelector are OPTIONAL on Chatbot and so are
    // deliberately not declared abstract here: a host with no in-chat voice
    // surface (Pi) simply omits both. Claude and ChatGPT still implement them.

    getID(): string {
      return this.getName().toLowerCase();
    }
  
    async getNickname(): Promise<string> {
      const nickname = await this.preferences.getNickname();
      return nickname || this.getName();
    }
  
    async hasNickname(): Promise<boolean> {
      const nickname = await this.getNickname();
      return nickname !== this.getName();
    }
  }
  
  interface PendingSubmission {
    readonly signal: AbortSignal;
    isCurrent(): boolean;
    recordDraft(value: string): void;
    cancel(): void;
  }

  export abstract class AbstractUserPrompt implements UserPrompt {
    // Opt in before any async work, including nickname lookup and typing.
    protected beginSubmission?(): PendingSubmission;
    protected readonly lockUnfocusedPrompt: boolean = true;

    protected readonly element: HTMLElement;
    protected readonly preferences = UserPreferenceModule.getInstance();

    constructor(element: HTMLElement) {
      this.element = element;
    }

    /**
     * Get the prompt textarea's current placeholder text
     */
    getDraft(): string {
      return this.getPlaceholderText() || "";
    }

    /**
     * Set the prompt textarea to the given transcript, but do not submit it
     * @param transcript The prompt to be displayed in the prompt textarea
     */
    setDraft(transcript: string): string | void {
      // Use the same preference snapshot as the conversation machine. Manual
      // mode must commit the entire draft before returning, so no later
      // preference callback or typing frame can overwrite a correction.
      if (this.preferences.getCachedAutoSubmit()) {
        this.setPlaceholderText(transcript);
        return;
      }
      this.setPlaceholderText("");
      // A host can restore different text in its synchronous input handler.
      // Only claim the words we wrote, never a readback of that replacement.
      const intended = `${transcript} `;
      this.setText(intended);
      return intended;
    }

    /**
     * Clear the prompt textarea
     */
    clear(): void {
      this.setText("");
      this.setPlaceholderText("");
    }

    abstract setText(text: string): void;
    abstract getText(): string;
    abstract setPlaceholderText(text: string): void;
    abstract getPlaceholderText(): string;
    abstract getDefaultPlaceholderText(): string;
    abstract PROMPT_CHARACTER_LIMIT: number;

    /**
     * Set a descriptive message for the user in the prompt textarea
     * Used to inform the user of the current state of the application
     * @param label The placeholder text to be displayed in the prompt textarea
     */
    setMessage(label: string): void {
      this.setPlaceholderText(label);
    }

    /**
     * Enter the given transcript into the prompt field and submit it if so configured
     * @param transcript The completed transcript. If autoSubmit is enabled, the transcript will be submitted
     * @param isMaintainanceMessage Whether this is a maintainance message that should include custom instructions
     */
    async setFinal(
      transcript: string,
      isMaintainanceMessage?: boolean
    ): Promise<void> {
      const textarea = getDecoratedPrompt() as HTMLTextAreaElement;

      const pending = this.beginSubmission?.();
      const isFocused = document.activeElement === textarea;
      const lock = !isFocused && this.lockUnfocusedPrompt;
      if (lock) textarea.readOnly = true;

      // Add custom instruction for maintainance messages
      if (isMaintainanceMessage) {
        const { ChatbotService } = await import("./ChatbotService"); // lazy import ChatbotService to avoid circular dependency
        const chatbot = await ChatbotService.getChatbot();
        let preamble = "";
        const hasNickname = await chatbot.hasNickname();
        if (hasNickname) {
          const nickname = await chatbot.getNickname();
          const groupSuppressionInstruction = `Your nickname is ${nickname}. Respond only when addressed by your nickname. Stay in character. State your name when responding so that others know who is speaking. Do not respond to messages addressed to other people.`;
          preamble = groupSuppressionInstruction + "\n\n";
        }
        const internalMonologueInstruction =
          "This is a maintenance message to help you stay aware of the conversation. Your response will not be shown or heard by users. Process this information as internal thoughts, referring to speakers in the third person and maintaining empathy. Feel free to reflect on their situation and consider ways you might help, but keep these thoughts to yourself for now. Focus on understanding both the facts and emotions being shared.";
        const instruction = `<instruction>
${preamble}
${internalMonologueInstruction}
</instruction>`;

        // Only include instruction if it won't overflow the prompt
        const combinedLength = instruction.length + transcript.length;
        if (combinedLength <= this.PROMPT_CHARACTER_LIMIT - 10) {
          // 10 char buffer
          transcript = `${instruction}\n\n${transcript}`;
        }
      }

      if (this.preferences.getCachedAutoSubmit()) {
        // overflowing the prompt textarea will cause the auto submit to fail
        const PROMPT_LIMIT_BUFFER = 10; // margin of error
        transcript = shortenTranscript(
          transcript,
          this.PROMPT_CHARACTER_LIMIT - PROMPT_LIMIT_BUFFER
        );
      }
      const immersive = ImmersionStateChecker.isViewImmersive();
      this.typeText(immersive ? transcript : `${transcript} `, true, pending, !immersive);
      if (!isFocused) {
        textarea.blur();
        if (lock) textarea.readOnly = false;
      }
    }

    private typeText(text: string, submit = false, pending?: PendingSubmission, animate = true) {
      if (pending && !pending.isCurrent()) return;
      if (animate) this.element.focus();

      const finish = () => {
        if (!submit || pending?.signal.aborted) return;
        if (pending) EventBus.emit("saypi:autoSubmit", pending);
        else EventBus.emit("saypi:autoSubmit");
      };
      const write = (value: string) => {
        this.setText(value);
        pending?.recordDraft(value);
      };
      if (!animate || !text || isDocumentHidden()) {
        write(text);
        finish();
        return;
      }

      const sentenceRegex = /([.!?。？！]+)/g;
      const tokens = text.split(sentenceRegex).filter(Boolean);
      const sentences: string[] = [];
      for (let i = 0; i < tokens.length; i += 2) {
        const sentence = tokens[i] + (tokens[i + 1] || "");
        sentences.push(sentence);
      }
      let typedSoFar = "";
      // If the tab is hidden mid-animation, finish in one step (#101).
      const finishWithoutAnimation = () => {
        if (pending && !pending.isCurrent()) return;
        if (sentences.length > 0) write(text);
        finish();
      };
      const typeNextSentenceOrSubmit = () => {
        if (pending && !pending.isCurrent()) return;
        if (sentences.length === 0) {
          finish();
          return;
        }
        typedSoFar += sentences.shift();
        write(typedSoFar);
        scheduleTypingStep(typeNextSentenceOrSubmit, finishWithoutAnimation, pending?.signal);
      };
      typeNextSentenceOrSubmit();
    }
  }
