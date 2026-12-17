import { AssistantResponse, MessageControls } from "../../dom/MessageElements";
import EventBus from "../../events/EventBus";
import { UserPreferenceModule } from "../../prefs/PreferenceModule";
import { logger } from "../../LoggingModule";
import { ElementTextStream, InputStreamOptions, AddedText } from "../../tts/InputStream";
import { TTSControlsModule } from "../../tts/TTSControlsModule";
import { isMessageNewSinceCallStart, readAloudTurnId, trackReadAloudTurn, trackSpeechTurn } from "./readAloudGating";
import { answerBody, guestAnswer, getAssistantContentSelector, turnSelector } from "./MessageSelectors";

// These signals arrive independently. A row can already say complete while
// ChatGPT is writing, or the action slot can exist before a single word.
function hasCompletedAnswer(row: Element): boolean {
  const complete = row.matches(guestAnswer)
    ? row.getAttribute("data-message-complete") === ""
    : row.getAttribute("data-talvt-turn-state") === "complete";
  return complete && !!row.querySelector(answerBody(row))?.textContent?.trim();
}

export class ChatGPTResponse extends AssistantResponse {
  private readonly liveTurn = this.element.matches(turnSelector) ? trackSpeechTurn(this.element) : undefined;
  override readonly streamingOnArrival = this.element.matches(turnSelector) ? !!this.liveTurn : undefined;
  override readonly speechSignal = this.liveTurn?.signal;

  constructor(element: HTMLElement, includeInitialText?: boolean, isStreaming?: boolean) {
    super(element, includeInitialText);
    // Mark new replies unread so auto-read-aloud picks them up. A reply is "new"
    // if it streamed in under our chat-history observer (isStreaming) OR it first
    // appeared after the current voice call started. The latter covers the
    // new-chat / route-change race (#200/#408): there the chat-history container
    // is found late, so the reply is decorated via the old-message path and never
    // gets the streaming flag — yet it is the awaited reply and must be read aloud.
    // Messages already present when the call started stay silent (#245).
    const isNew = isMessageNewSinceCallStart(readAloudTurnId(element));
    if (isNew || (isStreaming && this.streamingOnArrival === undefined)) {
      element.setAttribute('data-saypi-unread', 'true');
    }
  }

  protected useMaintenancePill(): boolean { return false; }

  get contentSelector(): string {
    return this.element.matches(turnSelector) ? answerBody(this.element) : getAssistantContentSelector();
  }

  createTextStream(content: HTMLElement, options?: InputStreamOptions): ElementTextStream {
    return new ChatGPTTextBlockCapture(content, options, this.liveTurn);
  }

  decorateControls(): MessageControls {
    return new ChatGPTMessageControls(this, this.ttsControlsModule);
  }

  override get messageId(): string {
    if (this._messageId) {
      return this._messageId;
    }

    const turnId = readAloudTurnId(this.element);
    if (turnId) {
      this._messageId = turnId;
      if (this.element.dataset.saypiMessageId !== turnId) {
        this.element.dataset.saypiMessageId = turnId;
      }
      return this._messageId;
    }

    logger.warn("[ChatGPTResponse] Missing turn identity on assistant message", this.element);
    return super.messageId;
  }
}

// The prompt toolbar is nested in the same turn. Only the answer toolbar
// is a direct child. The base observer also tests newly added nodes with
// matches(), so its selector needs a real parent instead of :scope.
const ANSWER_TOOLBAR = ':scope > .turn-action-controls';
const MENU = '[role="menu"],[data-radix-menu-content],[data-radix-dropdown-menu-content]';
const READ_ALOUD = '[data-testid="voice-play-turn-action-button"]';
const READ_ALOUD_LABEL = 'button[aria-label="Read aloud" i], button[title="Read aloud" i], button[aria-label="Replay" i], button[title="Replay" i]';
const MENU_TRIGGER = 'button[aria-haspopup="menu"]';

// A native Read Aloud request can outlive both its menu and the call.
// Match synchronous playback to the click, even when ChatGPT has several
// players. For delayed replies, only consider the tracked host player.
function watchAutomaticReply(call: AbortSignal) {
  const reply = new window.AbortController();
  const { signal } = reply;
  const release = () => reply.abort();
  const source = (audio: HTMLAudioElement) => audio.src || audio.currentSrc;
  const alreadyPlaying = new Map(Array.from(document.querySelectorAll("audio"))
    .filter(audio => !audio.paused).map(audio => [audio, source(audio)]));
  const timeout = setTimeout(release, 10_000);
  signal.addEventListener("abort", () => clearTimeout(timeout), { once: true });
  const hostPlayer = () => document.querySelector<HTMLAudioElement>("audio#saypi-audio-main");
  let owned: { audio: HTMLAudioElement; src: string } | undefined;
  let playingBeforeClick: typeof owned;
  document.addEventListener("click", event => {
    if (!event.isTrusted || !(event.target instanceof Element)) return;
    if (event.target.closest(`audio, ${READ_ALOUD}, ${READ_ALOUD_LABEL}`)) return release();
    // Portals can expose only a label. Copy and the other menu actions
    // must not detach the automatic reply from its call.
    const item = event.target.closest('[role="menuitem"]');
    if (item) {
      const label = item.getAttribute("aria-label") || item.getAttribute("title") || item.textContent;
      if (/^(read aloud|replay)$/i.test(label?.trim() ?? "")) return release();
    }
    if (owned) return;
    const audio = hostPlayer();
    playingBeforeClick = audio && !audio.paused ? { audio, src: source(audio) } : undefined;
  }, { capture: true, signal });
  // A different control can start the host player while a reply is pending.
  // Compare before and after the trusted click: play() changes paused
  // synchronously, even if its play event is still queued.
  document.addEventListener("click", event => {
    if (!event.isTrusted || owned) return;
    const audio = hostPlayer();
    if (audio && started(audio) &&
        (playingBeforeClick?.audio !== audio || playingBeforeClick.src !== source(audio))) release();
  }, { signal });

  function stop() {
    if (!owned) return;
    const { audio, src } = owned;
    release();
    if (!audio.paused && source(audio) === src) audio.pause();
  }
  function started(audio: HTMLAudioElement) {
    return !audio.paused && source(audio) && source(audio) !== alreadyPlaying.get(audio);
  }
  function claim(audio: HTMLAudioElement) {
    if (signal.aborted || owned || !started(audio)) return;
    clearTimeout(timeout);
    document.removeEventListener("play", onPlay, true);
    owned = { audio, src: source(audio) };
    if (call.aborted) return stop();
    for (const type of ["ended", "error"]) audio.addEventListener(type, release, { signal });
    audio.addEventListener("emptied", () => {
      if (audio.paused || source(audio) !== owned?.src) release();
    }, { signal });
  }
  function onPlay(event: Event) {
    const audio = event.target;
    if (audio instanceof window.HTMLAudioElement && audio.id === "saypi-audio-main") claim(audio);
  }
  document.addEventListener("play", onPlay, { capture: true, signal });
  call.addEventListener("abort", () => {
    if (owned) return stop();
    // play() changes paused before its queued play event. Otherwise
    // keep the bounded listener until the request resolves or is superseded.
    const host = hostPlayer();
    if (host) claim(host);
  }, { signal });

  return {
    release,
    captureStart() {
      const players = Array.from(document.querySelectorAll("audio")).filter(started);
      if (players.length === 1) claim(players[0]);
    },
  };
}

export class ChatGPTMessageControls extends MessageControls {
  private readonly turn = trackReadAloudTurn(this.message.element);
  private readonly observer = new MutationObserver(() => this.scheduleReadAloud());
  private timer?: ReturnType<typeof setTimeout>;
  private disposed = false;
  private static releaseMenu?: () => void;
  private releaseOwnMenu?: () => void;

  constructor(message: AssistantResponse, ttsControls: TTSControlsModule) {
    super(message, ttsControls);
    if (message.isLastMessage()) ChatGPTMessageControls.releaseMenu?.();
    EventBus.on('saypi:tts:skipCurrent', this.skipCurrent);
    this.observer.observe(message.element, {
      childList: true,
      subtree: true,
      characterData: message.element.matches(turnSelector),
      attributeFilter: [
        'disabled', 'aria-disabled', 'data-disabled', 'aria-label', 'title',
        'data-talvt-turn-state', 'data-message-complete', 'hidden', 'aria-hidden',
      ],
    });
  }

  private readonly skipCurrent = () => {
    if (this.message.isLastMessage()) this.message.element.dataset.skipTts = 'true';
  };

  private canReadAloud(): boolean {
    const element = this.message.element;
    return !this.disposed && element.isConnected &&
      element.dataset.saypiUnread === 'true' &&
      element.dataset.skipTts !== 'true' &&
      element.dataset.saypiReadAloudClicked !== 'true' &&
      !element.classList.contains('maintenance-message') &&
      (!element.matches(turnSelector) || hasCompletedAnswer(element)) &&
      this.turn.isCurrent() && this.message.isLastMessage() &&
      UserPreferenceModule.getInstance().getCachedAutoReadAloudChatGPT() &&
      this.isCallActive();
  }

  protected getExtraControlClasses(): string[] { return ["chatgpt-controls"]; }

  getActionBarSelector(): string {
    // On the virtualized layout, the transcript can contain unrelated actions
    // (e.g. Replay). Wait for the response's own row below the transcript.
    if (this.message.element.matches(guestAnswer)) return '[data-assistant-message-actions]';
    if (this.message.element.hasAttribute('data-talvt-turn-state')) {
      return '[data-talvt-turn-state] > .turn-action-controls';
    }
    return [
      '.turn-action-controls',
      'div:has(> [data-testid="voice-play-turn-action-button"])',
      'div:has(> button[data-testid="copy-turn-action-button"])',
      'div:has(> button[aria-label*="Copy" i])',
      'div:has(> button[title*="Copy" i])',
      'div:has(> button[aria-haspopup="menu"]):not(.ms-4)',
    ].join(', ');
  }

  override findActionBar(): HTMLElement | null {
    if (this.message.element.hasAttribute('data-talvt-turn-state')) {
      return this.message.element.querySelector(ANSWER_TOOLBAR + '.message-action-bar');
    }
    return super.findActionBar();
  }

  private getActionScope(): HTMLElement | null {
    const element = this.message.element;
    if (element.matches(guestAnswer)) return element.querySelector('[data-assistant-message-actions]');
    if (element.hasAttribute('data-talvt-turn-state')) return element.querySelector(ANSWER_TOOLBAR);
    return element.querySelector<HTMLElement>('.turn-action-controls') ?? element;
  }

  getReadAloudButton(): HTMLElement | null {
    const scope = this.getActionScope();
    if (!scope) return null;
    const direct = (selector: string) => Array.from(scope.querySelectorAll<HTMLElement>(selector))
      .find(item => this.isToolbarControl(item));
    // The December layout has no test id. Match the label exactly so e.g.
    // "Replay animation" and "Stop reading aloud" cannot start playback.
    return direct(READ_ALOUD) ?? direct(READ_ALOUD_LABEL) ?? null;
  }

  private getActionMenuTriggers(): HTMLButtonElement[] {
    // A guest answer with citations has a sources menu, never Read aloud.
    if (this.message.element.matches(guestAnswer)) return [];
    const scope = this.findActionBar() ?? this.getActionScope();
    if (!scope) return [];
    const all = Array.from(scope.querySelectorAll<HTMLButtonElement>(MENU_TRIGGER))
      .filter(button => this.isCurrentMenuTrigger(button));
    const ordered = all.filter(btn => this.isOverflowMenuTrigger(btn));
    const secondary = all.filter(btn => !this.isOverflowMenuTrigger(btn));
    return [...ordered, ...secondary];
  }

  private isToolbarControl(item: HTMLElement, openMenu?: HTMLElement | null): boolean {
    // A dismissed menu can linger inside the toolbar. Its item shares the
    // direct control's test ID but must pass the menu ownership checks.
    if (item.closest(`${MENU}, [role="menuitem"], [hidden]`)) return false;
    const background = item.closest('[aria-hidden="true" i]');
    if (!background) return true;

    // Radix can hide the app behind an open portal. Accept only the
    // linked menu outside that background, never a hidden turn or toolbar.
    return !!openMenu?.id && item.getAttribute('aria-controls') === openMenu.id &&
      background !== this.message.element && background.contains(this.message.element) &&
      !background.contains(openMenu);
  }

  // Focus handlers and host redraws can retire a trigger while the
  // portal is opening, even when the button is still in the document.
  private isCurrentMenuTrigger(trigger: HTMLButtonElement, openMenu?: HTMLElement | null): boolean {
    return !!this.getActionScope()?.contains(trigger) && trigger.matches(MENU_TRIGGER) &&
      this.isToolbarControl(trigger, openMenu) && !this.isContextualRetryTrigger(trigger);
  }

  private getTriggerAccessibleName(trigger: HTMLElement): string {
    const aria = trigger.getAttribute('aria-label');
    if (aria) {
      return aria.toLowerCase();
    }
    const labelledBy = trigger.getAttribute('aria-labelledby');
    if (labelledBy) {
      const labelEl = document.getElementById(labelledBy);
      const labelText = labelEl?.textContent?.trim();
      if (labelText) {
        return labelText.toLowerCase();
      }
    }
    const title = trigger.getAttribute('title');
    if (title) {
      return title.toLowerCase();
    }
    const text = (trigger.textContent || '').trim();
    return text.toLowerCase();
  }

  private isOverflowMenuTrigger(trigger: HTMLButtonElement): boolean {
    if (trigger.dataset?.testid === 'turn-more-menu' || trigger.dataset?.testid === 'more-actions-trigger') {
      return true;
    }
    const name = this.getTriggerAccessibleName(trigger);
    if (!name) return false;
    if (name.includes('more actions') || name.includes('more options') || name.includes('more menu')) {
      return true;
    }
    if (name === 'more' || name === 'menu' || name.includes('overflow')) {
      return true;
    }
    return false;
  }

  private isContextualRetryTrigger(trigger: HTMLButtonElement): boolean {
    const name = this.getTriggerAccessibleName(trigger);
    if (!name) return false;
    const banned = [
      'try again',
      'regenerate',
      'retry response',
      'modify response',
      'edit response',
      'ask to change response',
    ];
    if (name.includes('switch') && name.includes('model')) {
      return true;
    }
    return banned.some(term => name.includes(term));
  }

  protected override async decorateControls(message: AssistantResponse): Promise<void> {
    await super.decorateControls(message);
    if (this.disposed) return;
    this.findActionBar()?.addEventListener('mouseenter', this.scheduleReadAloud);
    this.scheduleReadAloud();
  }

  // A mutation, initial decoration and hover can all see the same action.
  // Coalesce those paths and check the call again at the actual click.
  private readonly scheduleReadAloud = () => {
    if (this.timer !== undefined || !this.canReadAloud()) return;
    if (!this.getReadAloudButton() && !this.getActionMenuTriggers().length) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      if (!this.canReadAloud()) return;
      const direct = this.getReadAloudButton();
      if (direct) this.activateReadAloud(direct);
      else this.openReadAloudMenu(this.getActionMenuTriggers());
    }, 0);
  };

  public override teardown(): void {
    this.disposed = true;
    clearTimeout(this.timer);
    this.observer.disconnect();
    this.findActionBar()?.removeEventListener('mouseenter', this.scheduleReadAloud);
    EventBus.off('saypi:tts:skipCurrent', this.skipCurrent);
    this.releaseOwnMenu?.();
    super.teardown();
  }

  /** Check if voice call is active by reading Conversation state */
  private isCallActive(): boolean {
    try {
      const svc = (globalThis as any).StateMachineService || (window as any).StateMachineService;
      const actor = svc?.conversationActor;
      const state = actor?.getSnapshot?.() || actor?.state;
      if (!state) return false;
      // A standalone audio player can also enter responding.piSpeaking.
      return state.matches?.('listening') ||
        (state.matches?.('responding') && state.context?.lastState === 'listening');
    } catch (_) {
      return false;
    }
  }

  private openReadAloudMenu([trigger, ...rest]: HTMLButtonElement[]): void {
    if (!trigger || !this.canReadAloud()) return;
    if (!this.isCurrentMenuTrigger(trigger)) {
      this.openReadAloudMenu(rest);
      return;
    }
    const existing = new Set(document.querySelectorAll(MENU));
    if (!this.isMenuOpen(trigger)) this.synthesizeUserClick(trigger);

    let attempts = 0;
    const tick = () => {
      this.timer = undefined;
      if (!this.canReadAloud()) return;
      // The pending menu timer coalesces toolbar mutations. ChatGPT may
      // have added Read aloud alongside More actions or replaced it entirely.
      const direct = this.getReadAloudButton();
      if (direct) return this.activateReadAloud(direct);
      if (!this.isMenuOpen(trigger)) return;
      const menu = this.findReadAloudMenu(trigger, existing);
      if (!this.isCurrentMenuTrigger(trigger, menu)) return;
      const item = menu?.querySelector<HTMLElement>(READ_ALOUD);
      if (menu && item) {
        item.focus();
        // A focus handler can immediately dismiss or replace a portal.
        if (this.isCurrentMenuTrigger(trigger, menu) && this.isMenuOpen(trigger) &&
            menu.contains(item) && this.findReadAloudMenu(trigger, existing) === menu) {
          this.activateReadAloud(item, menu);
        }
      } else if (++attempts < 10) {
        this.timer = setTimeout(tick, 25);
      } else {
        this.openReadAloudMenu(rest);
      }
    };
    this.timer = setTimeout(tick, 75);
  }

  // Radix portals sit outside the message. An old popup can be closer to
  // this turn than its own. Prefer the trigger's explicit relationship.
  // In older layouts accept only a single newly opened, unlabelled menu.
  private findReadAloudMenu(trigger: HTMLElement, existing: Set<Element>): HTMLElement | null {
    const controls = trigger.getAttribute('aria-controls');
    const fresh: HTMLElement[] = [];
    for (const menu of document.querySelectorAll<HTMLElement>(MENU)) {
      if (menu.closest('[data-state="closed"], [hidden], [aria-hidden="true" i]')) continue;
      const label = menu.getAttribute('aria-labelledby');
      if (label && !label.split(/\s+/).includes(trigger.id)) continue;
      if (controls && controls !== menu.id) continue;
      if (controls || label) return menu;
      if (!existing.has(menu) && menu.querySelector(READ_ALOUD)) fresh.push(menu);
    }
    return fresh.length === 1 ? fresh[0] : null;
  }

  private activateReadAloud(item: HTMLElement, menu?: HTMLElement): void {
    if (item.matches(':disabled, [aria-disabled="true"], [data-disabled]') ||
        item.dataset.saypiReadAloudClicked === 'true' ||
        /loading|stop/i.test(item.getAttribute('aria-label') ?? '')) return;
    if (!item.isConnected || !this.canReadAloud()) return;
    if (menu) this.shieldMenu(menu);
    const reply = this.turn.signal && watchAutomaticReply(this.turn.signal);
    this.turn.markRead(reply?.release);
    item.dataset.saypiReadAloudClicked = 'true';
    this.message.element.dataset.saypiReadAloudClicked = 'true';
    delete this.message.element.dataset.saypiUnread;
    this.observer.disconnect();
    item.click();
    reply?.captureStart();
  }

  private isMenuOpen(trigger: HTMLElement): boolean {
    const expanded = trigger.getAttribute('aria-expanded');
    const state = trigger.getAttribute('data-state');
    return expanded === 'true' || state === 'open';
  }

  private synthesizeUserClick(target: HTMLButtonElement): void {
    try {
      target.focus();
      if (!this.canReadAloud() || !this.isCurrentMenuTrigger(target)) return;
      try { target.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })); } catch {}
      try { target.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })); } catch {}
      if (!this.canReadAloud() || !this.isCurrentMenuTrigger(target)) return;
      try { target.click(); } catch {}
      try { target.dispatchEvent(new MouseEvent('mouseup', { bubbles: true })); } catch {}
      try { target.dispatchEvent(new PointerEvent('pointerup', { bubbles: true })); } catch {}
      try { target.dispatchEvent(new KeyboardEvent('keyup', { bubbles: true, key: ' ' })); } catch {}
    } catch (e) {
      console.debug('Say, Pi: synthetic click failed on menu trigger:', e);
    }
  }

  private shieldMenu(menu: HTMLElement): void {
    ChatGPTMessageControls.releaseMenu?.();
    const wrapper = menu.closest<HTMLElement>('[data-radix-popper-content-wrapper]') ?? menu;
    const previous = wrapper.style.transform;
    const rect = menu.getBoundingClientRect();
    const margin = 24;
    const x = Math.max(margin, window.innerWidth - rect.width - margin);
    const y = Math.max(margin, window.innerHeight - rect.height - margin);
    menu.dataset.saypiShielded = wrapper.dataset.saypiShielded = 'true';
    wrapper.style.transform = `translate(${x}px, ${y}px) scale(0.965)`;
    const applied = wrapper.style.transform;
    const release = () => {
      delete menu.dataset.saypiShielded;
      delete wrapper.dataset.saypiShielded;
      if (wrapper.style.transform === applied) wrapper.style.transform = previous;
      EventBus.off('session:ended', release);
      ChatGPTMessageControls.releaseMenu = this.releaseOwnMenu = undefined;
    };
    ChatGPTMessageControls.releaseMenu = this.releaseOwnMenu = release;
    EventBus.on('session:ended', release);
  }
}

export class ChatGPTTextBlockCapture extends ElementTextStream {
  private turnContainer: HTMLElement | null = null;
  private barObserver: MutationObserver | null = null;
  private firstTokenEmitted = false;

  // Block-capture extracts the authoritative final text once, when the action
  // bar appears (emitFinalAndClose). It does NOT accumulate per-token deltas the
  // way Pi/Claude do — ChatGPT re-renders its streaming DOM, which made delta
  // accumulation unreliable. But the conversation machine derives
  // saypi:piWriting from the stream's FIRST chunk (ChatHistory.observeChatMessageElement),
  // so with no early chunk it sits in `piThinking` for the entire multi-second
  // write — and any reply that takes >15s to finish trips the piThinking timeout
  // and bails the call back to `listening` mid-write, re-opening the mic (#399).
  //
  // So on the first non-empty content mutation we emit a one-shot, EMPTY
  // "writing started" marker. It triggers onStart -> saypi:piWriting at the true
  // start of writing, but contributes no text to the captured block ("" + final
  // text === final text), so emitFinalAndClose and billing are unchanged. The
  // empty chunk never reaches the TTS input stream: SpeechSynthesisModule drops
  // an empty saypi:tts:text:added so it can't be mistaken for end-of-speech (#399).
  handleMutationEvent(_mutation: MutationRecord): void {
    this.signalWriting();
  }

  private signalWriting(): void {
    if (this.firstTokenEmitted || this.closed() || this.liveTurn?.isCurrent() === false) return;
    const hasContent = (this.element.textContent || "").trim().length > 0;
    if (!hasContent) return;
    this.firstTokenEmitted = true;
    this.next(new AddedText(""));
  }

  constructor(
    element: HTMLElement,
    options?: InputStreamOptions,
    private readonly liveTurn?: ReturnType<typeof trackSpeechTurn>,
  ) {
    super(element, options);
    this.turnContainer = this.findTurnContainer(element);

    if (!this.turnContainer?.matches(turnSelector) &&
      this.turnContainer?.getAttribute('data-saypi-text-captured') === 'true') {
      const text = (this.turnContainer.textContent || "").trimEnd();
      if (text) { this.next(new AddedText(text)); }
      this.complete({ type: "eod", time: Date.now() });
      return;
    }

    // The first token can predate our observer, even on a row marked
    // "complete". Wait for the assistant's controls to capture the block.
    if (this.turnContainer?.matches(turnSelector)) this.signalWriting();
    this.registerActionBarObserver();
  }

  private actionBarPresent(): boolean {
    const scope = this.turnContainer || this.element.parentElement || this.element;
    if (!scope) return false;
    if (scope.matches(guestAnswer)) return hasCompletedAnswer(scope);
    if (scope.matches(turnSelector)) {
      // Ignore Copy or menu controls in the user prompt and in code blocks.
      return !!scope.querySelector(ANSWER_TOOLBAR + ' button') && hasCompletedAnswer(scope);
    }
    const sel = [
      '.message-action-bar',
      'button[data-testid="copy-turn-action-button"]',
      // Tag-agnostic: read-aloud is a <div role="menuitem"> on current chatgpt.com.
      '[data-testid="voice-play-turn-action-button"]',
      'button[aria-haspopup="menu"]',
      'button[aria-label*="Copy" i]',
      'button[title*="Copy" i]'
    ].join(', ');
    return !!scope.querySelector(sel);
  }

  private findTurnContainer(start: HTMLElement): HTMLElement | null {
    return (
      start.closest<HTMLElement>(turnSelector) ||
      start.closest('[data-turn="assistant"]') as HTMLElement | null ||
      start.closest('[data-message-author-role="assistant"]') as HTMLElement | null ||
      start.closest('.assistant-message') as HTMLElement | null ||
      start.parentElement
    );
  }

  private emitFinalAndClose(): void {
    if (this.closed() || this.liveTurn?.isCurrent() === false) return;

    if (this.turnContainer?.matches(turnSelector)) {
      // React may have replaced the body. Never use textContent of a whole
      // shared row: that would also speak the prompt and tool output.
      const content = this.turnContainer.querySelector(answerBody(this.turnContainer));
      const text = content?.textContent?.trimEnd();
      if (!text || !this.turnContainer.isConnected) return;
      content?.classList.add("content");
      this.liveTurn?.markCaptured();
      this.next(new AddedText(text));
      this.complete({ type: "eod", time: Date.now() });
      this.disconnectBarObserver();
      return;
    }

    let text = "";
    if (this.element.isConnected && document.contains(this.element)) {
      text = (this.element.textContent || "").trimEnd();
    }
    if (!text && this.turnContainer && document.contains(this.turnContainer)) {
      text = (this.turnContainer.textContent || "").trimEnd();
    }
    if (!text && this.turnContainer) {
      const testId = this.turnContainer.getAttribute('data-testid');
      const turnAttr = this.turnContainer.getAttribute('data-turn');
      let replacement: Element | null = null;
      if (testId) {
        replacement = document.querySelector(`[data-testid="${testId}"]`);
      }
      if (!replacement && turnAttr) {
        replacement = document.querySelector(`[data-turn="${turnAttr}"]`);
      }
      if (replacement && replacement !== this.turnContainer) {
        text = (replacement.textContent || "").trimEnd();
      }
    }

    if (text) {
      this.next(new AddedText(text));
    }
    this.complete({ type: "eod", time: Date.now() });
    this.disconnectBarObserver();

    if (this.turnContainer) {
      this.turnContainer.setAttribute('data-saypi-text-captured', 'true');
    }
  }

  private registerActionBarObserver(): void {
    if (!this.turnContainer || this.liveTurn?.isCurrent() === false) return;
    if (this.actionBarPresent()) { this.emitFinalAndClose(); return; }
    this.barObserver = new MutationObserver(() => {
      if (this.closed() || this.liveTurn?.isCurrent() === false) {
        this.disconnectBarObserver();
        return;
      }
      if (this.actionBarPresent()) { this.emitFinalAndClose(); }
    });
    const owner = this.turnContainer.closest("[data-turn-key]");
    if (owner && this.liveTurn) this.barObserver.observe(owner, { attributeFilter: ["data-turn-key"] });
    this.barObserver.observe(this.turnContainer, {
      childList: true, subtree: true, attributes: true,
      characterData: this.turnContainer.matches(turnSelector),
    });
  }

  override disconnect(): void {
    this.liveTurn?.release();
    this.disconnectBarObserver();
    super.disconnect();
  }

  private disconnectBarObserver(): void {
    try { this.barObserver?.disconnect(); } catch {}
    this.barObserver = null;
  }
}
