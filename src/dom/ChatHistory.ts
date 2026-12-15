import {
  ElementTextStream,
  getNestedText,
  InputStreamOptions,
  LateChangeEvent,
  TextContent,
  ToolUseEvent,
} from "../tts/InputStream";
import {
  SpeechSynthesisModule,
  TextAddedEvent,
  TextChangedEvent,
  TextCompletedEvent,
} from "../tts/SpeechSynthesisModule";
import { TTSControlsModule } from "../tts/TTSControlsModule";
import { BaseObserver } from "./BaseObserver";
import { Observation } from "./Observation";
import { SpeechHistoryModule } from "../tts/SpeechHistoryModule";
import { logger } from "../LoggingModule";
import {
  AssistantSpeech,
  SpeechUtterance,
  StreamedSpeech,
  audioProviders,
} from "../tts/SpeechModel";
import EventBus from "../events/EventBus";
import { AssistantResponse, UserMessage } from "./MessageElements";
import { AssistantWritingEvent } from "./MessageEvents";
import { Chatbot } from "../chatbots/Chatbot";
import { findRootAncestor } from "./DOMModule";
import { MessageState, MessageHistoryModule } from "../tts/MessageHistoryModule";
import { Subscription } from "rxjs";
interface ResourceReleasable {
  teardown(): void;
}
type EventListener = {
  event: string;
  listener: (...args: any[]) => void;
};
type Observer = {
  disconnect: () => void;
};

/**
 * Monitors the root element of the chat history for past and present sections
 */
class ChatHistoryRootElementObserver extends BaseObserver {
  speechSynthesis: SpeechSynthesisModule;
  oldMessageObserver: ChatHistoryOldMessageObserver | null = null;
  recentMessageObserver: ChatHistoryOldMessageObserver | null = null;
  private decoratedRecentContainer: Element | null = null;
  /* This class adds an id to the 2nd child of the element under observeration, whenever children are added to the element */
  constructor(
    private chatHistoryElement: HTMLElement,
    selector: string,
    speechSynthesis: SpeechSynthesisModule,
    private chatbot: Chatbot,
    initialRun: boolean = true,
    /**
     * Called once the present/most-recent container has been found and labelled,
     * so its OWNER can take over observing it. Only the owner (the speech
     * manager) can attach the additions observer, which is the sole path that
     * SYNTHESISES speech for a new reply — see {@link ensureRecentMessages}.
     * Without it this observer falls back to decoration-only.
     */
    private onRecentContainer?: (container: HTMLElement) => void
  ) {
    super(chatHistoryElement, selector);
    this.speechSynthesis = speechSynthesis;
    if (initialRun) {
      this.runOnce();
    }
  }

  /**
   * Check if the child element is the container for the chat history's past messages
   * @param child - a child of the chat history root element
   */
  private handleChatHistoryChild(child: Element): void {
    // error if the child is not a direct descendant of the chat history element
    if (!this.chatHistoryElement.contains(child)) {
      console.error("Element is not a child of the chat history", child);
      return;
    }

    const pastMessagesSelector = this.chatbot.getPastChatHistorySelector();
    const rootAncestor = findRootAncestor(child);

    // Use querySelector on the root ancestor
    const pastMessagesContainer = rootAncestor.querySelector(
      pastMessagesSelector
    ) as Element | null;

    if (pastMessagesContainer === child) {
      // add classes to the container
      pastMessagesContainer.classList.add("chat-history", "past-messages");
      if (this.oldMessageObserver) {
        this.oldMessageObserver.disconnect();
      }
      this.oldMessageObserver = new ChatHistoryOldMessageObserver(
        this.chatHistoryElement,
        // Identify the container by the stable classes we just added — NOT the
        // host's volatile Tailwind classes, which contain selector-invalid chars
        // (e.g. `lg:pb-8`, `min-h-[calc(100%-60px)]`) that throw from .matches().
        `${pastMessagesContainer.tagName.toLowerCase()}.chat-history.past-messages`,
        this.speechSynthesis,
        this.chatbot
      );
      this.oldMessageObserver
        .runOnce(pastMessagesContainer)
        .then((messages) => {
          if (messages.length > 0) {
            logger.debug(`Found ${messages.length} old assistant messages`);
          }
        });
      this.oldMessageObserver.observe({
        childList: true,
        subtree: false,
      });
    }
  }

  /**
   * Ensure the most-recent / present-messages container is decorated and observed.
   *
   * Unlike the past container (which, once it becomes a direct child, keeps its
   * slot), pi.ai mounts/repositions the present container AFTER the chat history
   * is first decorated — and it transiently passes through the 2nd-child slot. The
   * one-shot present setup in ChatHistorySpeechManager.registerPresentChatHistoryListener
   * therefore resolves nothing at construction time and dies silently (its
   * BaseObserver target is null), so the most-recent assistant message never gets
   * its TTS/copy controls on thread load (#309).
   *
   * This re-resolves the recent container on every chat-history mutation and sets
   * it up idempotently when it appears (or is replaced), symmetric with how the
   * past container is handled reactively. No-op for chatbots whose recent selector
   * is the whole chat-history element (Claude/ChatGPT), which decorate through the
   * past path.
   */
  private ensureRecentMessages(): void {
    const recentSelector = this.chatbot.getRecentChatHistorySelector();
    if (!recentSelector) return;

    const rootAncestor = findRootAncestor(this.chatHistoryElement);
    let recentContainer: Element | null = null;
    try {
      recentContainer = rootAncestor.querySelector(recentSelector);
    } catch (e) {
      // Tolerate selector-invalid host classes (same defensiveness as BaseObserver).
      return;
    }
    if (!recentContainer) return;
    // Claude/ChatGPT: the recent selector resolves to the whole chat-history
    // element, which is already handled via the past path — nothing to do here.
    if (recentContainer === this.chatHistoryElement) return;
    // Already set up for this exact element.
    if (recentContainer === this.decoratedRecentContainer) return;

    this.decoratedRecentContainer = recentContainer;
    // The present container can transiently pass through the past slot and pick up
    // a stray `past-messages` class; clear it so the two observers stay distinct.
    recentContainer.classList.remove("past-messages");
    recentContainer.classList.add("chat-history", "present-messages");
    if (this.recentMessageObserver) {
      this.recentMessageObserver.disconnect();
      this.recentMessageObserver = null;
    }

    if (this.onRecentContainer) {
      // Hand the container to its owner, which observes it with the ADDITIONS
      // observer. That distinction is the whole point: an old-message observer
      // only ever replays speech already in the history, so if it owned this
      // container a brand-new reply would be decorated "incomplete" (a Generate
      // Audio button) and the user's chosen voice would never speak — the past
      // container's semantics silently applied to the present one (#597).
      this.onRecentContainer(recentContainer as HTMLElement);
      return;
    }

    // No owner (direct construction): degrade to decoration-only, so the most
    // recent message still gets its controls.
    this.recentMessageObserver = new ChatHistoryOldMessageObserver(
      this.chatHistoryElement,
      `${recentContainer.tagName.toLowerCase()}.chat-history.present-messages`,
      this.speechSynthesis,
      this.chatbot
    );
    this.recentMessageObserver
      .runOnce(recentContainer)
      .then((messages) => {
        if (messages.length > 0) {
          logger.debug(`Found ${messages.length} recent assistant message(s)`);
        }
      });
    // subtree:true is required for SPA thread-switching: pi.ai REUSES the present
    // container element across threads (so the `decoratedRecentContainer` guard
    // above skips a re-`runOnce`) and swaps the new thread's message in nested
    // several levels deep. A direct-children-only (subtree:false) observer misses
    // that deep content swap, leaving the most-recent message undecorated after an
    // in-app navigation (it only worked on a full page load, where the container is
    // a fresh element and `runOnce` fires). Decoration is idempotent, so the extra
    // mutation traffic during streaming is a cheap no-op once a message is decorated.
    this.recentMessageObserver.observe({
      childList: true,
      subtree: true,
    });
  }

  public async runOnce(): Promise<void> {
    // run once on the direct children of the root element
    for (const node of [...this.chatHistoryElement.children]) {
      if (node instanceof Element) {
        const child = node as Element;
        this.handleChatHistoryChild(child);
      }
    }
    this.ensureRecentMessages();
  }

  protected async callback(mutations: MutationRecord[]): Promise<void> {
    for (const mutation of mutations) {
      for (const node of [...mutation.addedNodes]) {
        if (node instanceof Element) {
          const addedElement = node as Element;
          this.handleChatHistoryChild(addedElement);
        }
      }
    }
    this.ensureRecentMessages();
  }

  public disconnect(): void {
    super.disconnect();
    // Also release the per-container child observers this root observer owns.
    this.oldMessageObserver?.disconnect();
    this.recentMessageObserver?.disconnect();
  }
}

abstract class ChatHistoryMessageObserver extends BaseObserver {
  protected speechSynthesis: SpeechSynthesisModule;
  protected ttsControlsModule: TTSControlsModule;
  protected haltOnFirst: boolean = false; // stop searching after the first chat message is found
  protected messageHistory = MessageHistoryModule.getInstance();



  constructor(
    chatHistoryElement: HTMLElement,
    selector: string,
    speechSynthesis: SpeechSynthesisModule,
    protected chatbot: Chatbot
  ) {
    super(chatHistoryElement, selector);
    this.speechSynthesis = speechSynthesis;
    this.ttsControlsModule = TTSControlsModule.getInstance();
  }

  /**
   * Given a chat message, return a streamable speech utterance
   * @param message: AssistantResponse - a HTML element representing a chatbot's message
   * @returns SpeechUtterance | null - a speakable representation of the chat message
   */
  protected abstract streamSpeech(
    message: AssistantResponse
  ): Promise<StreamedSpeech | null>;

  protected abstract streamState(
    message: AssistantResponse
  ): Promise<MessageState | null>;

  protected async callback(mutations: MutationRecord[]): Promise<void> {
    for (const mutation of mutations) {
      // Iterate over added nodes
      for (const node of [...mutation.addedNodes]) {
        if (node instanceof Element) {
          const addedElement = node as Element;
          const responseObservations =
            await this.findAndDecorateAssistantResponses(addedElement);
          await this.findAndDecorateUserPrompts(addedElement);
          if (this.haltOnFirst && responseObservations[0]?.isReady()) {
            // only expecting one new chat message at a time, so
            // skip this mutation if the chat message is already decorated
            return; // break early
          }
        }
      }

      // Iterate over removed nodes
      for (const node of [...mutation.removedNodes]) {
        if (node instanceof HTMLElement) { // Ensure it's an HTMLElement
          const removedElement = node as HTMLElement;
          // Check if the removed node itself is an assistant message we might have cached
          const cachedResponse = this.chatbot.getCachedAssistantResponse(removedElement);
          if (cachedResponse) {
            cachedResponse.teardown();
            this.chatbot.clearCachedAssistantResponse(removedElement);
          } else {
            // If the removed node itself wasn't cached, check its descendants.
            // This is important if a container of assistant messages is removed.
            const descendantAssistantMessages = removedElement.querySelectorAll(".assistant-message");
            descendantAssistantMessages.forEach(descendantNode => {
              if (descendantNode instanceof HTMLElement) {
                const cachedDescendantResponse = this.chatbot.getCachedAssistantResponse(descendantNode);
                if (cachedDescendantResponse) {
                  cachedDescendantResponse.teardown();
                  this.chatbot.clearCachedAssistantResponse(descendantNode);
                }
              }
            });
          }
        }
      }

      // Iterate over nodes with changed attributes
      // e.g. when a message element becomes matchable during streaming
      if (
        mutation.type === "attributes" &&
        mutation.target instanceof Element
      ) {
        const mutatedElement = mutation.target as Element;

        // Fire-and-forget: these run outside an awaited path, so a rejection
        // here would be uncaught. Decoration (incl. TTS) must never crash the
        // observer — log and move on.
        this.findAndDecorateAssistantResponses(mutatedElement).catch((error) => {
          logger.debug(
            `Assistant response decoration failed on attribute change: ${error}`
          );
        });
        this.findAndDecorateUserPrompts(mutatedElement).catch((error) => {
          logger.debug(
            `User prompt decoration failed on attribute change: ${error}`
          );
        });
      }
    }
  }

  static findAssistantResponse(
    searchRoot: Element,
    match: Element
  ): Observation {
    if (match) {
      const found = Observation.foundUndecorated(match.id, match);
      if (match.classList.contains("assistant-message")) {
        return Observation.foundAndDecorated(found);
      }
      return found;
    }
    /* I have no idea why the query selector doesn't cover the case below too, but it sometimes doesn't */
    if (
      searchRoot.classList.contains("break-anywhere") &&
      !searchRoot.classList.contains("justify-end")
    ) {
      const found = Observation.foundUndecorated(searchRoot.id, searchRoot);
      if (searchRoot.classList.contains("assistant-message")) {
        return Observation.foundAndDecorated(found);
      }
      return found;
    }
    return Observation.notFound("");
  }

  static findAssistantResponses(
    searchRoot: Element | null | undefined,
    querySelector: string
  ): Observation[] {
    if (!searchRoot) return [];
    if (!querySelector || !querySelector.trim()) return [];
    const observations: Observation[] = [];
    // Include the root element itself if it matches the selector (important
    // for mutation callbacks where the added node is the message element)
    try {
      if ((searchRoot as Element).matches?.(querySelector)) {
        const observation = ChatHistoryMessageObserver.findAssistantResponse(
          searchRoot,
          searchRoot
        );
        observations.push(observation);
      }
    } catch (_) {
      // Some selectors may not be supported by matches(); ignore and continue
    }
    const deepMatches = searchRoot.querySelectorAll(querySelector);
    for (const match of deepMatches) {
      const observation = ChatHistoryMessageObserver.findAssistantResponse(
        searchRoot,
        match
      );
      observations.push(observation);
    }
    return observations;
  }

  static findUserPrompt(
    searchRoot: Element,
    match: Element
  ): Observation {
    if (match) {
      const found = Observation.foundUndecorated(match.id, match);
      if (match.classList.contains("user-prompt")) {
        return Observation.foundAndDecorated(found);
      }
      return found;
    }
    return Observation.notFound("");
  }

  static findUserPrompts(
    searchRoot: Element | null | undefined,
    querySelector: string
  ): Observation[] {
    if (!searchRoot) return [];
    if (!querySelector || !querySelector.trim()) return [];
    const observations: Observation[] = [];
    try {
      if ((searchRoot as Element).matches?.(querySelector)) {
        const observation = ChatHistoryMessageObserver.findUserPrompt(
          searchRoot,
          searchRoot
        );
        observations.push(observation);
      }
    } catch (_) {}
    const deepMatches = searchRoot.querySelectorAll(querySelector);
    for (const match of deepMatches) {
      const observation = ChatHistoryMessageObserver.findUserPrompt(
        searchRoot,
        match
      );
      observations.push(observation);
    }
    return observations;
  }

  static findFirstAssistantResponse(
    searchRoot: Element | null | undefined,
    querySelector: string
  ): Observation {
    if (!searchRoot) return Observation.notFound("");
    if (!querySelector || !querySelector.trim()) return Observation.notFound("");
    const allResponses = ChatHistoryMessageObserver.findAssistantResponses(
      searchRoot,
      querySelector
    );
    if (allResponses.length > 0) {
      return allResponses[0];
    }
    return Observation.notFound("");
  }

  findAssistantResponses(searchRoot: Element | null | undefined): Observation[] {
    if (!searchRoot) return [];
    const query = this.chatbot.getAssistantResponseSelector();
    const root = this.chatbot.getAssistantResponseSearchRoot?.(searchRoot) ?? searchRoot;
    return ChatHistoryMessageObserver.findAssistantResponses(root, query);
  }

  findUserPrompts(searchRoot: Element | null | undefined): Observation[] {
    if (!searchRoot) return [];
    const query = this.chatbot.getUserPromptSelector();
    return ChatHistoryMessageObserver.findUserPrompts(searchRoot, query);
  }

  /**
   * Decorates the assistant response with the necessary classes and attributes,
   * but does not add any additional functionality, i.e. speech
   * @param messageElement - the chat message to decorate
   * @returns AssistantResponse - the decorated chat message
   */
  public decorateAssistantResponse(
    messageElement: HTMLElement
  ): AssistantResponse {
    const message = this.chatbot.getAssistantResponse(messageElement);
    return message;
  }

  /**
   * Decorates the user prompt message with the necessary classes and attributes
   * @param messageElement - the chat message to decorate
   * @returns UserMessage - the decorated user message
   */
  public decorateUserPrompt(
    messageElement: HTMLElement
  ): UserMessage {
    const message = this.chatbot.getUserMessage(messageElement);
    
    // Process any maintenance instructions
    if (message.hasInstructions()) {
      message.processInstructions();
    }
    
    return message;
  }

  async findAndDecorateAssistantResponses(
    searchRoot: Element | null | undefined
  ): Promise<Observation[]> {
    if (!searchRoot) return [];
    const initialObservations: Observation[] =
      this.findAssistantResponses(searchRoot);
    const decoratedObservations: Observation[] = [];
    for (const initialObservation of initialObservations) {
      if (
        initialObservation.found &&
        initialObservation.isNew &&
        !initialObservation.decorated
      ) {
        const message = this.decorateAssistantResponse(
          initialObservation.target as HTMLElement
        );
        const decoratedObservation = Observation.foundAndDecorated(
          initialObservation,
          message
        );
        decoratedObservations.push(decoratedObservation);

        const state = await this.streamState(message);
        if (state) {
          await message.decorateState(state);
        }

        let speech: StreamedSpeech | null = null;
        try {
          speech = await this.streamSpeech(message);
        } catch (error) {
          // A TTS failure (synthesis error for unauthenticated/over-quota users,
          // or a voice-off race) must never abort message decoration or the
          // surrounding observer cycle — fall through to the incomplete-speech
          // state instead of rejecting (which would surface as an uncaught
          // rejection and could derail prompt submission). See #268 / #241.
          logger.debug(
            `Speech unavailable for this message; continuing without it: ${error}`
          );
        }
        if (speech) {
          if (speech.utterance) {
            await message.decorateSpeech(speech.utterance);
          }
          if (speech.charge) {
            await message.decorateCost(speech.charge);
          }
        } else {
          const provider = await this.speechSynthesis.getActiveAudioProvider(
            this.chatbot
          );
          if (provider === audioProviders.SayPi) {
            message.decorateIncompleteSpeech();
          }
        }
      }
    }
    return decoratedObservations;
  }

  async findAndDecorateUserPrompts(searchRoot: Element | null | undefined): Promise<Observation[]> {
    if (!searchRoot) return [];
    const initialObservations: Observation[] = this.findUserPrompts(searchRoot);
    const decoratedObservations: Observation[] = [];
    
    for (const initialObservation of initialObservations) {
      if (
        initialObservation.found &&
        initialObservation.isNew &&
        !initialObservation.decorated
      ) {
        const message = this.decorateUserPrompt(
          initialObservation.target as HTMLElement
        );
        const decoratedObservation = Observation.foundAndDecorated(
          initialObservation,
          message
        );
        decoratedObservations.push(decoratedObservation);
      }
    }
    
    return decoratedObservations;
  }

  async streamSpeechFromHistory(
    history: SpeechHistoryModule,
    message: AssistantResponse
  ): Promise<StreamedSpeech | null> {
    return await history.getSpeechFromHistory(message.hash);
  }
}

class ChatHistoryOldMessageObserver extends ChatHistoryMessageObserver {
  private speechHistory: SpeechHistoryModule =
    SpeechHistoryModule.getInstance();

  /**
   * Run the observer once on the direct children of the root element
   * Used for initial decoration of the chat history, before additional chat messages are loaded
   * @param root: Element - the root of a tree of possible chat messages
   */
  async runOnce(root: Element): Promise<AssistantResponse[]> {
    let messagesFound: AssistantResponse[] = [];

    const observations = await this.findAndDecorateAssistantResponses(root);
    for (const observation of observations) {
      if (observation.isReady() && observation.decorations.length > 0) {
        messagesFound.push(observation.decorations[0]);
      }
    }

    // Also decorate user prompts during initial load
    await this.findAndDecorateUserPrompts(root);

    return messagesFound;
  }

  async streamSpeech(
    message: AssistantResponse
  ): Promise<StreamedSpeech | null> {
    // query the speech history module for the utterance
    return await this.streamSpeechFromHistory(this.speechHistory, message);
  }

  async streamState(message: AssistantResponse): Promise<MessageState | null> {
    const hash = message.hash;
    return this.messageHistory.getMessageState(hash);
  }
}

class ChatHistoryNewMessageObserver
  extends ChatHistoryMessageObserver
  implements ResourceReleasable
{
  private ignoreMessages: AssistantResponse[];
  private speechHistory: SpeechHistoryModule =
    SpeechHistoryModule.getInstance();

  private EventListeners: EventListener[] = [];

  constructor(
    chatHistoryElement: HTMLElement,
    selector: string,
    speechSynthesis: SpeechSynthesisModule,
    chatbot: Chatbot,
    ignoreMessages: AssistantResponse[] = []
  ) {
    super(chatHistoryElement, selector, speechSynthesis, chatbot);
    this.haltOnFirst = !chatbot.reportsStreamingState;
    this.ignoreMessages = ignoreMessages;
  }

  /**
   * Override the default decoration method to account for the behaviour of new messages
   */
  public decorateAssistantResponse(
    messageElement: HTMLElement
  ): AssistantResponse {
    const message = this.chatbot.getAssistantResponse(messageElement, false, true); // streaming assistant messages should not include initial text, and are marked as new/streaming
    return message;
  }

  // Chat history and automatic speech functionality
  async streamSpeech(
    message: AssistantResponse
  ): Promise<StreamedSpeech | null> {
    // check if the message is already in the ignore list
    const snippet = message.text.substring(0, 10);
    logger.debug(`Checking if \"${snippet}...\" is in ignore list`);
    if (message.streamingOnArrival === false ||
        (message.streamingOnArrival === undefined && this.ignoreMessages.some(m => m.hash === message.hash))) {
      logger.debug(`${snippet}... is in ignore list, stream from history instead`);
      return await this.streamSpeechFromHistory(this.speechHistory, message);
    }
    // only start streaming speech for the last message
    if (!message.isLastMessage()) {
      logger.debug(`${snippet}... is not the last message, streaming from history instead`);
      return await this.streamSpeechFromHistory(this.speechHistory, message);
    }

    return await this.beginStreamingSpeech(message);
  }

  /**
   * Take ownership of a message that is being written RIGHT NOW: create its
   * utterance, announce the writing to the conversation, and feed the arriving
   * text to the synthesiser.
   *
   * Split out of {@link streamSpeech} so a reply that was already part-written
   * when we attached can reach the same path without having to pass the
   * new-arrival checks it would fail — see {@link adoptIfStillWriting}.
   */
  private async beginStreamingSpeech(
    message: AssistantResponse,
    streamOptions?: InputStreamOptions
  ): Promise<StreamedSpeech | null> {
    const signal = message.speechSignal;
    if (this.disconnected || signal?.aborted) return null;
    const turn = ++this.turn;
    const stale = () => turn !== this.turn || signal?.aborted ||
      (this.target && !this.target.contains(message.element)) ||
      (message.streamingOnArrival && !message.element.isConnected);
    this.cancelActiveReply();
    const snippet = message.text.substring(0, 10);
    const provider = await this.speechSynthesis.getActiveAudioProvider(
      this.chatbot
    );

    if (stale()) return null;
    if (provider === audioProviders.Pi) {
      // speech will be generated by Pi.ai, stream details not available yet
      const streamStartedListener = (utterance: SpeechUtterance) => {
        message.decorateSpeech(utterance);
        return new AssistantSpeech(utterance);
      };
      //EventBus.on("saypi:tts:speechStreamStarted", streamStartedListener); // redunandant with ChatHistoryManager?
      logger.debug(`${snippet}... is being streamed by ${provider.name}`);
      this.EventListeners.push({
        event: "saypi:tts:speechStreamStarted",
        listener: streamStartedListener,
      });
    }

    // A row can exist before its content. Don't open a speech stream until
    // there's a node to watch, or a discarded row could leave it open forever.
    let messageContent = await message.decoratedContent();
    if (stale()) return null;
    const utterance = await this.speechSynthesis.createSpeechStreamOrPlaceholder(
      provider,
      this.chatbot,
      message.messageId
    );
    const ownsStream = message.streamingOnArrival && utterance.provider === audioProviders.SayPi;
    // The host can redraw the column while the voice service opens. Never
    // attach a stream to a detached copy, even if the row itself survived.
    if (message.streamingOnArrival && !message.element.contains(messageContent)) {
      const current = message.element.querySelector<HTMLElement>(message.contentSelector);
      if (!current) {
        if (ownsStream) this.speechSynthesis.cancelSpeechStream(utterance);
        return null;
      }
      current.classList.add("content");
      messageContent = current;
    }
    if (stale()) {
      if (ownsStream) this.speechSynthesis.cancelSpeechStream(utterance);
      return null;
    }
    if (ownsStream || signal) {
      this.watchActiveReply(message.element, ownsStream ? utterance : undefined, signal);
    }
    message.decorateSpeech(utterance);

    const chatbotName = this.chatbot.getName();

    let startTime = 0;
    this.observeChatMessageElement(
      message,
      messageContent,
      utterance,
      () => {
        const writingEvent: AssistantWritingEvent = {
          utterance: utterance,
        };
        EventBus.emit("saypi:piWriting", writingEvent);
        startTime = Date.now();
        logger.debug(`${chatbotName} started writing at`, startTime);
      },
      (text) => {
        this.releaseActiveReply();
        EventBus.emit("saypi:piStoppedWriting", {
          utterance: utterance,
          text,
        });
        const endTime = Date.now();
        logger.debug(`${chatbotName} stopped writing at`, endTime, "after", endTime - startTime, "ms");
      },
      (lateChange) => {
        message.decorateIncompleteSpeech(true);
      },
      streamOptions
    );
    return new AssistantSpeech(utterance);
  }

  /**
   * Adopt a reply that was ALREADY on screen when this observer attached — but
   * only if the host is in fact still writing it.
   *
   * pi.ai has no chat-history element at all until a conversation exists, so on
   * the FIRST turn of a NEW conversation the whole history — containers and all
   * — is born mid-turn, and the speech manager attaches to a reply that is
   * already part-written. The one-shot "what is already here" pass reads it as
   * settled history: the message gets its controls, but nothing streams it. No
   * `saypi:piWriting` is emitted, so the prompt sits on "thinking…" until the
   * 15s safety net, and the reply is never spoken in the user's chosen voice
   * (#365).
   *
   * Nothing in the host's markup reliably says "still writing", so we let the
   * message answer for itself: watch it, and take it over the moment more text
   * is added. "More" is the whole safety property here — a finished message
   * never grows — so it is measured against the text that was on screen when we
   * started watching, and measured on the ELEMENT rather than on the emitted
   * chunk. The chunk cannot answer the question: a host stream with no
   * per-token deltas re-emits the entire finished message as its first (and
   * only) chunk, and a stream that has not been told about the initial text
   * reports its first mutation as an addition of everything it can see. Both
   * look exactly like growth, and neither is.
   *
   * Only offered for a host whose chat history can be born mid-turn, and only
   * for the first such container — see
   * {@link ChatHistorySpeechManager.registerPresentChatHistoryListener}.
   */
  async adoptIfStillWriting(message: AssistantResponse): Promise<void> {
    const content = await message.decoratedContent();
    if (this.disconnected) return;
    // The baseline: everything already written when we joined. Read it BEFORE
    // the probe exists, so no mutation can slip in between.
    const textOnArrival = getNestedText(content);
    const probe = message.createTextStream(content, {
      includeInitialText: false,
    });
    this.continuationProbe?.disconnect();
    this.continuationProbe = probe;

    let subscription: Subscription | null = null;
    let released = false;
    const release = () => {
      released = true;
      subscription?.unsubscribe();
      subscription = null;
      probe.disconnect();
      if (this.continuationProbe === probe) {
        this.continuationProbe = null;
      }
    };

    const onProbeActivity = () => {
      if (released) return;
      const textNow = getNestedText(content);
      const grew =
        textNow.length > textOnArrival.length &&
        textNow.startsWith(textOnArrival) &&
        textNow.slice(textOnArrival.length).trim().length > 0;
      // Not growth: a re-render, a rewrite, a lazily-attached citation, or a
      // whole-message re-emission. The reply is settled; leave it alone.
      if (!grew) return;
      release();
      // The message is live after all, so the offer to generate its audio is
      // stale. includeInitialText:true so the user hears the whole answer,
      // not only the part written after we joined — which also keeps the
      // completed text's hash matching the message's, so the speech is cached
      // (and charged) once.
      message.clearIncompleteSpeech();
      void this.beginStreamingSpeech(message, { includeInitialText: true });
    };

    subscription = probe.getStream().subscribe({
      next: onProbeActivity,
      error: release,
      complete: release,
    });
    // A block-capture stream emits and completes from inside subscribe(), i.e.
    // before the line above has assigned `subscription`. Tidy up here instead
    // of from a handler that could not yet see it.
    if (released) {
      subscription?.unsubscribe();
      subscription = null;
    }
  }

  teardown(): void {
    for (const listener of this.EventListeners) {
      EventBus.off(listener.event, listener.listener);
    }
  }

  // A removed live row won't send a final token. Close its transport without
  // a text:completed event: an incomplete answer must not enter speech history.
  private activeReply: { release: () => void; utterance?: SpeechUtterance } | null = null;

  private watchActiveReply(row: HTMLElement, utterance?: SpeechUtterance, signal?: AbortSignal): void {
    // Removing a whole thread produces no mutation inside the feed. Observe
    // only direct child changes along the ancestry, never the document subtree.
    const removal = new MutationObserver(() => {
      if (!row.isConnected || !this.target?.contains(row)) this.cancelActiveReply();
    });
    for (let parent = row.parentNode; parent; parent = parent.parentNode) {
      removal.observe(parent, { childList: true });
    }
    const cancel = () => this.cancelActiveReply();
    signal?.addEventListener("abort", cancel);
    this.activeReply = {
      utterance,
      release() {
        signal?.removeEventListener("abort", cancel);
        removal.disconnect();
      },
    };
  }

  private releaseActiveReply(): void {
    this.activeReply?.release();
    this.activeReply = null;
  }

  private cancelActiveReply(): void {
    if (!this.activeReply) return;
    if (this.activeReply.utterance) this.speechSynthesis.cancelSpeechStream(this.activeReply.utterance);
    this.releaseActiveReply();
    this.textStream?.disconnect();
  }

  // Provider lookup and utterance creation may still be pending on navigation.
  private disconnected = false;
  private turn = 0;

  public disconnect(): void {
    this.disconnected = true;
    ++this.turn;
    this.cancelActiveReply();
    super.disconnect();
    this.textStream?.disconnect();
    this.textStream = null;
    this.toolUseSubscription?.unsubscribe();
    this.toolUseSubscription = null;
    this.continuationProbe?.disconnect();
    this.continuationProbe = null;
    this.clearToolUseIndicator();
    this.teardown();
  }

  private textStream: ElementTextStream | null = null;
  /** The "is this reply still being written?" watch — see adoptIfStillWriting. */
  private continuationProbe: ElementTextStream | null = null;
  private toolUseSubscription: Subscription | null = null;
  private activeToolIndicatorElement: HTMLElement | null = null;

  observeChatMessageElement(
    message: AssistantResponse,
    messageContent: HTMLElement,
    utterance: SpeechUtterance,
    onStart: () => void,
    onEnd: (fullText: string) => void,
    onError?: (lateChange: LateChangeEvent) => void,
    streamOptions?: InputStreamOptions
  ): void {
    // If we're already observing an element, disconnect from it
    if (this.textStream) {
      this.textStream.disconnect();
    }
    this.toolUseSubscription?.unsubscribe();
    this.toolUseSubscription = null;
    this.clearToolUseIndicator();

    // Start observing the new element
    this.textStream = message.createTextStream(messageContent, streamOptions);
    let streamStartTime: number = Date.now();
    let firstChunkTime: number | null = null;
    let lastChunkTime: number | null = null;
    let fullText = ""; // Variable to accumulate the text

    this.toolUseSubscription = this.textStream
      .getToolUseStream()
      .subscribe((toolEvent: ToolUseEvent) => {
        const payload = {
          utterance,
          toolName: toolEvent.label,
          element: toolEvent.element,
        };

        if (toolEvent.state === "start") {
          this.showToolUseIndicator(toolEvent.element ?? null);
          EventBus.emit("saypi:tts:tool-use:start", payload);
        } else {
          EventBus.emit("saypi:tts:tool-use:end", payload);
          this.clearToolUseIndicator();
        }
      });

    this.textStream.getStream().subscribe(
      (text: TextContent) => {
        let start = false;
        if (text.changed) {
          logger.debug(
            `Text changed from "${text.changedFrom}" to "${text.text}"`
          );
          fullText = fullText.replace(text.changedFrom!, text.text);
          const textChangedEvent: TextChangedEvent = {
            text: text.text,
            changedFrom: text.changedFrom!,
            utterance: utterance,
          };
          EventBus.emit("saypi:tts:text:changed", textChangedEvent);
          lastChunkTime = Date.now();
        } else {
          const txt = text.text;
          fullText += txt; // Add the text chunk to the full text
          const currentTime = Date.now();
          if (firstChunkTime === null) {
            firstChunkTime = currentTime;
            start = true;
          }
          lastChunkTime = currentTime;
          const textAddedEvent: TextAddedEvent = {
            text: txt,
            utterance: utterance,
          };
          EventBus.emit("saypi:tts:text:added", textAddedEvent);
          if (start) {
            onStart();
          }
        }
      },
      (error) => {
        console.error(`Error occurred streaming text from element: ${error}`);
      },
      () => {
        logger.debug(`Stream info (${utterance.id}):`);

        logger.debug(`- Streamed ${fullText.length} characters`);
        if (firstChunkTime) {
          logger.debug(
            `- Time to first token: ${firstChunkTime - streamStartTime}ms`
          );
          const chunkingElapsedTime =
            lastChunkTime! - (firstChunkTime as number);
          logger.debug(
            `- Time from first to last token: ${chunkingElapsedTime}ms`
          );
        }
        logger.debug(
          `- Time to completion: ${Date.now() - streamStartTime}ms`
        );
        const textCompletedEvent: TextCompletedEvent = {
          text: fullText,
          utterance: utterance,
        };
        EventBus.emit("saypi:tts:text:completed", textCompletedEvent);
        EventBus.emit("saypi:tts:tool-use:end", { utterance });
        this.clearToolUseIndicator();
        if (onEnd) {
          onEnd(fullText); // Pass the full text to the onEnd callback
        }
      }
    );

    // watch for changes to the text content of the element after the stream has closed
    // these changes mean the audio stream will be incomplete
    this.textStream.getLateChangeStream().subscribe((lateChange) => {
      logger.warn("Late change detected:", lateChange);
      EventBus.emit("saypi:tts:text:error", {
        error: lateChange,
        utterance: utterance,
      });
      if (onError) {
        onError(lateChange);
      }
    });
  }

  private showToolUseIndicator(element: Element | null): void {
    if (!(element instanceof HTMLElement)) {
      this.clearToolUseIndicator();
      return;
    }

    if (typeof logger.isDebugEnabled === "function" && !logger.isDebugEnabled()) {
      this.clearToolUseIndicator();
      return;
    }

    if (
      this.activeToolIndicatorElement &&
      this.activeToolIndicatorElement !== element
    ) {
      this.clearToolUseIndicator();
    }

    this.activeToolIndicatorElement = element;
    element.classList.add("saypi-tool-in-use");
    element.setAttribute("data-saypi-tool-active", "true");
  }

  private clearToolUseIndicator(): void {
    if (!this.activeToolIndicatorElement) {
      return;
    }
    this.activeToolIndicatorElement.classList.remove("saypi-tool-in-use");
    this.activeToolIndicatorElement.removeAttribute("data-saypi-tool-active");
    this.activeToolIndicatorElement = null;
  }

  async streamState(message: AssistantResponse): Promise<MessageState | null> {
    const hash = message.hash;
    return this.messageHistory.getMessageState(hash);
  }
}

/**
 * Get the most recent assistant message from the chat history
 */
function getMostRecentAssistantMessage(
  chatbot: Chatbot
): AssistantResponse | null {
  const assistantMessages = document.querySelectorAll(".assistant-message");
  if (assistantMessages.length > 0) {
    const messageElement = assistantMessages[
      assistantMessages.length - 1
    ] as HTMLElement;
    return chatbot.getAssistantResponse(messageElement);
  }
  return null;
}

function getAssistantMessageByUtterance(
  chatbot: Chatbot,
  utteranceId: string
): AssistantResponse {
  const chatHistory = document.getElementById("saypi-chat-history");
  if (chatHistory) {
    const assistantMessageElements =
      chatHistory.querySelectorAll(".assistant-message");
    for (const messageElement of assistantMessageElements) {
      const assistantMessage = chatbot.getAssistantResponse(
        messageElement as HTMLElement
      );
      if (assistantMessage.utteranceId === utteranceId) {
        return assistantMessage;
      }
    }
  }
  throw new Error(`Assistant message not found for utterance ${utteranceId}`);
}

export {
  AssistantSpeech,
  ChatHistoryMessageObserver,
  ChatHistoryOldMessageObserver,
  ChatHistoryNewMessageObserver as ChatHistoryAdditionsObserver,
  ChatHistoryRootElementObserver as RootChatHistoryObserver,
  getMostRecentAssistantMessage,
  getAssistantMessageByUtterance,
  ResourceReleasable,
  EventListener,
  Observer,
};
