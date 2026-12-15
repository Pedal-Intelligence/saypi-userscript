import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { ChatHistorySpeechManager } from "../../src/tts/ChatHistoryManager";
import {
  SpeechSynthesisModule,
  TextAddedEvent,
} from "../../src/tts/SpeechSynthesisModule";
import EventBus from "../../src/events/EventBus";
import { PiAIChatbot } from "../../src/chatbots/Pi";
import { ClaudeChatbot } from "../../src/chatbots/Claude";
import ChatGPTChatbot from "../../src/chatbots/ChatGPT";
import {
  captureMessagesPresentAtCallStart,
  clearMessagesPresentAtCallStart,
  trackChatGPTSubmit,
} from "../../src/chatbots/chatgpt/readAloudGating";
import {
  audioProviders,
  SayPiSpeech,
  SpeechSynthesisVoiceRemote,
  SpeechUtterance,
} from "../../src/tts/SpeechModel";

vi.mock("../../src/ConfigModule", () => ({
  config: {
    appServerUrl: "https://app.example.com",
    apiServerUrl: "https://api.saypi.ai",
    GA_MEASUREMENT_ID: "GA_MEASUREMENT_ID",
    GA_API_SECRET: "GA_API_SECRET",
    GA_ENDPOINT: "GA_ENDPOINT",
  },
}));

/**
 * Who owns a BRAND-NEW assistant message on pi.ai.
 *
 * Only `ChatHistoryAdditionsObserver` synthesises speech; the "old message"
 * observers replay from the speech history and mark a message
 * `speech-incomplete` when there is nothing to replay. So whichever observer
 * reaches a new message first decides whether the user's chosen SayPi voice
 * ever speaks.
 *
 * pi.ai mounts the chat history's past/present containers AFTER the chat
 * history element itself is found and decorated (#309), which is why the
 * present container is set up reactively. These specs pin the part #309 left
 * open: the reactive setup must hand the present container to the ADDITIONS
 * observer, not only to an old-message observer.
 */
describe("new assistant messages on a deferred present container", () => {
  const mockVoice: SpeechSynthesisVoiceRemote = {
    id: "shimmer",
    name: "Shimmer",
    lang: "en",
    localService: false,
    default: false,
    price: 0.3,
    price_per_thousand_chars_in_usd: 0.3,
    price_per_thousand_chars_in_credits: 300,
    powered_by: "OpenAI",
    voiceURI: "",
  };

  let chatHistory: HTMLElement;
  let manager: ChatHistorySpeechManager;
  let createSpeechStreamOrPlaceholder: ReturnType<typeof vi.fn>;
  /** Every chunk handed to the synthesiser, i.e. what the user would hear. */
  let spokenText: string[];
  let textAddedListener: (event: TextAddedEvent) => void;

  const settle = () => new Promise((r) => setTimeout(r, 50));

  const assistantMessage = (text: string): HTMLElement => {
    const message = document.createElement("div");
    message.classList.add("break-anywhere");
    const flex = document.createElement("div");
    flex.classList.add("flex", "items-center");
    const content = document.createElement("div");
    content.classList.add("w-full");
    const paragraph = document.createElement("div");
    paragraph.classList.add("whitespace-pre-wrap");
    paragraph.appendChild(document.createTextNode(text));
    content.appendChild(paragraph);
    flex.appendChild(content);
    message.appendChild(flex);
    return message;
  };

  beforeEach(() => {
    document.body.innerHTML = "";
    chatHistory = document.createElement("div");
    chatHistory.classList.add("t-body-chat");
    document.body.appendChild(chatHistory);

    const utterance: SpeechUtterance = new SayPiSpeech(
      "utterance-id",
      "en",
      mockVoice,
      "https://api.saypi.ai/speak/utterance-id/stream"
    );
    createSpeechStreamOrPlaceholder = vi.fn(async () => utterance);

    spokenText = [];
    textAddedListener = (event: TextAddedEvent) => spokenText.push(event.text);
    EventBus.on("saypi:tts:text:added", textAddedListener);

    vi.spyOn(SpeechSynthesisModule, "getInstance").mockReturnValue({
      // A SayPi voice is selected for Pi — the state this bug is about.
      getActiveAudioProvider: vi.fn(async () => audioProviders.SayPi),
      createSpeechStreamOrPlaceholder,
      createSpeech: vi.fn(),
      speak: vi.fn(),
    } as unknown as SpeechSynthesisModule);
  });

  afterEach(() => {
    EventBus.off("saypi:tts:text:added", textAddedListener);
    manager?.teardown();
    vi.restoreAllMocks();
  });

  /** Mount pi.ai's containers the way pi.ai does: after the manager exists. */
  const mountContainersLate = (): HTMLElement => {
    const spacer = document.createElement("div");
    spacer.className = "relative shrink-0 h-1 z-30";
    chatHistory.appendChild(spacer);

    const past = document.createElement("div");
    past.className = "space-y-6";
    past.appendChild(assistantMessage("an older message"));
    chatHistory.appendChild(past);

    const present = document.createElement("div");
    present.className = "pb-6 lg:pb-8";
    chatHistory.appendChild(present);
    return present;
  };

  it("streams speech for a message that arrives in a late-mounted present container", async () => {
    manager = new ChatHistorySpeechManager(new PiAIChatbot(), chatHistory);
    const present = mountContainersLate();
    await settle();

    // A reply arrives empty and is written into, the way a host streams one.
    const reply = assistantMessage("");
    present.appendChild(reply);
    await settle();
    reply.querySelector(".whitespace-pre-wrap")!.textContent = "Apple.";
    await settle();

    expect(createSpeechStreamOrPlaceholder).toHaveBeenCalledWith(
      audioProviders.SayPi,
      expect.anything(),
      expect.anything()
    );
    expect(reply.dataset.utteranceId).toBe("utterance-id");
    expect(reply.classList.contains("speech-incomplete")).toBe(false);
    // The point of all of it: the words reach the synthesiser, so the voice the
    // user chose is what says them.
    expect(spokenText.join("")).toContain("Apple.");
  });

  it("decorates, without re-reading, a thread swapped into the REUSED present container", async () => {
    // pi.ai keeps the same present container across in-app thread switches and
    // swaps the new thread's messages in several levels deep (#324). Those
    // messages are already written, so they must get their controls but must
    // not be read aloud as if they had just arrived.
    manager = new ChatHistorySpeechManager(new PiAIChatbot(), chatHistory);
    const present = mountContainersLate();
    await settle();

    const thread = document.createElement("div");
    present.appendChild(thread);
    const swappedIn = assistantMessage("a message from the other thread");
    thread.appendChild(swappedIn);
    await settle();

    expect(swappedIn.classList.contains("assistant-message")).toBe(true);
    // Its text is already written, so nothing is fed to the synthesiser: the
    // message reads as an arrival, but there is no speech to make from it.
    expect(spokenText).toEqual([]);
  });

  it("still replays (never synthesises) for messages added to the past container", async () => {
    manager = new ChatHistorySpeechManager(new PiAIChatbot(), chatHistory);
    mountContainersLate();
    await settle();

    const past = chatHistory.querySelector(".past-messages") as HTMLElement;
    past.appendChild(assistantMessage("an even older message"));
    await settle();

    expect(createSpeechStreamOrPlaceholder).not.toHaveBeenCalled();
  });
});

/**
 * The FIRST turn of a BRAND-NEW pi.ai conversation (#365).
 *
 * pi.ai has no `div.t-body-chat` at all until a conversation exists, so on a new
 * chat the chat-history element is born *during* the first turn — and bootstrap's
 * progressive search can take several seconds to find it. By the time the speech
 * manager attaches, Pi's answer is already part-written on screen.
 *
 * The manager's "what is already here" pass then reads that half-written reply as
 * settled history. Nothing streams it, so `saypi:piWriting` never fires — the
 * prompt sits on "Pi is thinking…" until the 15s safety net — and the reply is
 * never spoken in the user's chosen voice.
 */
describe("the first turn of a new conversation, joined mid-reply", () => {
  const mockVoice: SpeechSynthesisVoiceRemote = {
    id: "shimmer",
    name: "Shimmer",
    lang: "en",
    localService: false,
    default: false,
    price: 0.3,
    price_per_thousand_chars_in_usd: 0.3,
    price_per_thousand_chars_in_credits: 300,
    powered_by: "OpenAI",
    voiceURI: "",
  };

  let chatHistory: HTMLElement;
  let manager: ChatHistorySpeechManager;
  let createSpeechStreamOrPlaceholder: ReturnType<typeof vi.fn>;
  let spokenText: string[];
  let writingEvents: number;
  let textAddedListener: (event: TextAddedEvent) => void;
  let writingListener: () => void;

  const settle = () => new Promise((r) => setTimeout(r, 50));

  const assistantMessage = (text: string): HTMLElement => {
    const message = document.createElement("div");
    message.classList.add("break-anywhere");
    const flex = document.createElement("div");
    flex.classList.add("flex", "items-center");
    const content = document.createElement("div");
    content.classList.add("w-full");
    const paragraph = document.createElement("div");
    paragraph.classList.add("whitespace-pre-wrap");
    paragraph.appendChild(document.createTextNode(text));
    content.appendChild(paragraph);
    flex.appendChild(content);
    message.appendChild(flex);
    return message;
  };

  /**
   * The chat history as pi.ai renders it a beat after the first prompt is sent:
   * containers mounted, and the reply already part-written inside the present one.
   */
  const chatHistoryMidReply = (partialReply: string): HTMLElement => {
    const spacer = document.createElement("div");
    spacer.className = "relative shrink-0 h-1 z-30";
    chatHistory.appendChild(spacer);

    const past = document.createElement("div");
    past.className = "space-y-6";
    chatHistory.appendChild(past);

    const present = document.createElement("div");
    present.className = "pb-6 lg:pb-8";
    present.appendChild(assistantMessage(partialReply));
    chatHistory.appendChild(present);
    return present;
  };

  beforeEach(() => {
    document.body.innerHTML = "";
    chatHistory = document.createElement("div");
    chatHistory.classList.add("t-body-chat");
    document.body.appendChild(chatHistory);

    const utterance: SpeechUtterance = new SayPiSpeech(
      "utterance-id",
      "en",
      mockVoice,
      "https://api.saypi.ai/speak/utterance-id/stream"
    );
    createSpeechStreamOrPlaceholder = vi.fn(async () => utterance);

    spokenText = [];
    writingEvents = 0;
    textAddedListener = (event: TextAddedEvent) => spokenText.push(event.text);
    writingListener = () => (writingEvents += 1);
    EventBus.on("saypi:tts:text:added", textAddedListener);
    EventBus.on("saypi:piWriting", writingListener);

    vi.spyOn(SpeechSynthesisModule, "getInstance").mockReturnValue({
      getActiveAudioProvider: vi.fn(async () => audioProviders.SayPi),
      createSpeechStreamOrPlaceholder,
      createSpeech: vi.fn(),
      speak: vi.fn(),
    } as unknown as SpeechSynthesisModule);
  });

  afterEach(() => {
    EventBus.off("saypi:tts:text:added", textAddedListener);
    EventBus.off("saypi:piWriting", writingListener);
    manager?.teardown();
    vi.restoreAllMocks();
  });

  it("announces Pi is writing, and speaks the reply, when it keeps writing after we attach", async () => {
    const present = chatHistoryMidReply("Apples are");
    manager = new ChatHistorySpeechManager(new PiAIChatbot(), chatHistory);
    await settle();

    // Pi carries on writing the same reply.
    const reply = present.querySelector(".break-anywhere") as HTMLElement;
    reply.querySelector(".whitespace-pre-wrap")!.textContent =
      "Apples are a pome fruit.";
    await settle();

    // The conversation must leave "thinking…" on Pi's own signal, not on the
    // 15-second safety net.
    expect(writingEvents).toBeGreaterThan(0);
    // And the reply is read aloud, the same as every later turn in the thread.
    expect(createSpeechStreamOrPlaceholder).toHaveBeenCalled();
    expect(spokenText.join("")).toContain("Apples are a pome fruit.");
    expect(reply.classList.contains("speech-incomplete")).toBe(false);
  });

  it("leaves a settled thread alone — no writing signal, no re-reading", async () => {
    // The same shape, but the user has merely opened a finished conversation:
    // nothing more is written. Adopting this message would re-read, aloud, a
    // message the user has already seen.
    chatHistoryMidReply("A finished answer from an earlier session.");
    manager = new ChatHistorySpeechManager(new PiAIChatbot(), chatHistory);
    await settle();
    await settle();

    expect(writingEvents).toBe(0);
    expect(createSpeechStreamOrPlaceholder).not.toHaveBeenCalled();
    expect(spokenText).toEqual([]);
  });

  it("ignores a re-render of a settled reply that adds no new text", async () => {
    // The same settled thread, but this time the host TOUCHES the message
    // without adding to it: a paragraph node is replaced and refilled with the
    // identical text, which is what a re-render (or a lazily-attached citation,
    // or a highlighting pass) looks like from a MutationObserver.
    //
    // "Still writing" means the reply GREW. A mutation on its own means only
    // that the host redrew something — adopting on that would re-read, aloud
    // and at a fresh synthesis charge, a message the user has already seen.
    const present = chatHistoryMidReply(
      "A finished answer from an earlier session."
    );
    manager = new ChatHistorySpeechManager(new PiAIChatbot(), chatHistory);
    await settle();

    const reply = present.querySelector(".break-anywhere") as HTMLElement;
    const paragraph = reply.querySelector(
      ".whitespace-pre-wrap"
    ) as HTMLElement;
    const rerendered = paragraph.cloneNode(true) as HTMLElement;
    paragraph.replaceWith(rerendered);
    rerendered.setAttribute("data-rendered", "true");
    await settle();
    await settle();

    expect(writingEvents).toBe(0);
    expect(createSpeechStreamOrPlaceholder).not.toHaveBeenCalled();
    expect(spokenText).toEqual([]);
  });
});

/**
 * Opening an ALREADY-SETTLED conversation on Claude and ChatGPT.
 *
 * The mid-reply adoption above lives in `ChatHistorySpeechManager`, which every
 * host shares — and on Claude and ChatGPT the "recent" container IS the whole
 * chat history (`getRecentChatHistorySelector()` returns the same selector as
 * `getPastChatHistorySelector()`). So the last message offered to the adoption
 * path is not a reply caught mid-write: it is the last message of whatever
 * finished thread the user just opened, already read and already paid for.
 *
 * ChatGPT makes the danger concrete. Its block capture emits the finished text
 * synchronously from the stream's constructor as soon as the turn's action bar
 * exists, and the stream is a ReplaySubject, so a subscriber attaching
 * afterwards still receives it. An adoption path that treats any emission as
 * growth therefore re-synthesises and re-reads the last assistant message on
 * every resumed conversation — the #245 regression.
 *
 * Neither host may synthesise anything, or announce writing, when nothing is
 * being written.
 */
describe("conversation lifecycle on Claude and ChatGPT", () => {
  const mockVoice: SpeechSynthesisVoiceRemote = {
    id: "shimmer",
    name: "Shimmer",
    lang: "en",
    localService: false,
    default: false,
    price: 0.3,
    price_per_thousand_chars_in_usd: 0.3,
    price_per_thousand_chars_in_credits: 300,
    powered_by: "OpenAI",
    voiceURI: "",
  };

  let manager: ChatHistorySpeechManager;
  let createSpeechStreamOrPlaceholder: ReturnType<typeof vi.fn>;
  let spokenText: string[];
  let writingEvents: number;
  let textAddedListener: (event: TextAddedEvent) => void;
  let writingListener: () => void;
  /**
   * Anything thrown inside an rxjs `next` handler is reported as an uncaught
   * exception rather than surfacing at the call site, so the probe's own
   * mishaps would otherwise be invisible to these assertions.
   */
  let uncaught: unknown[];
  const captureUncaught = (error: unknown) => uncaught.push(error);

  const settle = () => new Promise((r) => setTimeout(r, 50));

  /** claude.ai: a finished reply — `data-is-streaming` is false, controls are up. */
  const settledClaudeThread = (text: string): HTMLElement => {
    const chatHistory = document.createElement("div");
    const message = document.createElement("div");
    message.setAttribute("data-is-streaming", "false");
    const content = document.createElement("div");
    content.className = "font-claude-response";
    content.textContent = text;
    message.appendChild(content);
    const actionBar = document.createElement("div");
    actionBar.className = "flex items-stretch";
    message.appendChild(actionBar);
    chatHistory.appendChild(message);
    document.body.appendChild(chatHistory);
    return chatHistory;
  };

  /** chatgpt.com: a finished turn — the copy button in its action bar says so. */
  const settledChatGPTThread = (text: string): HTMLElement => {
    const thread = document.createElement("div");
    thread.id = "thread";
    const turnList = document.createElement("div");
    const turn = document.createElement("div");
    turn.setAttribute("data-testid", "conversation-turn-2");
    const assistant = document.createElement("div");
    assistant.setAttribute("data-turn", "assistant");
    assistant.setAttribute("data-turn-id", "turn-2");
    const markdown = document.createElement("div");
    markdown.className = "markdown";
    markdown.textContent = text;
    assistant.appendChild(markdown);
    const actionBar = document.createElement("div");
    const copy = document.createElement("button");
    copy.setAttribute("data-testid", "copy-turn-action-button");
    actionBar.appendChild(copy);
    assistant.appendChild(actionBar);
    turn.appendChild(assistant);
    turnList.appendChild(turn);
    thread.appendChild(turnList);
    document.body.appendChild(thread);
    return turnList;
  };

  beforeEach(() => {
    document.body.innerHTML = "";

    const utterance: SpeechUtterance = new SayPiSpeech(
      "utterance-id",
      "en",
      mockVoice,
      "https://api.saypi.ai/speak/utterance-id/stream"
    );
    createSpeechStreamOrPlaceholder = vi.fn(async () => utterance);

    spokenText = [];
    writingEvents = 0;
    textAddedListener = (event: TextAddedEvent) => spokenText.push(event.text);
    writingListener = () => (writingEvents += 1);
    EventBus.on("saypi:tts:text:added", textAddedListener);
    EventBus.on("saypi:piWriting", writingListener);
    uncaught = [];
    process.on("uncaughtException", captureUncaught);

    vi.spyOn(SpeechSynthesisModule, "getInstance").mockReturnValue({
      getActiveAudioProvider: vi.fn(async () => audioProviders.SayPi),
      createSpeechStreamOrPlaceholder,
      cancelSpeechStream: vi.fn(),
      createSpeech: vi.fn(),
      speak: vi.fn(),
    } as unknown as SpeechSynthesisModule);
  });

  afterEach(() => {
    EventBus.off("saypi:tts:text:added", textAddedListener);
    EventBus.off("saypi:piWriting", writingListener);
    process.off("uncaughtException", captureUncaught);
    manager?.teardown();
    vi.restoreAllMocks();
  });

  const claudeFeed = () => {
    document.body.innerHTML = '<div role="feed" data-testid="transcript-list"></div>';
    return document.body.firstElementChild as HTMLElement;
  };

  const claudeRow = (text: string, live = true) => {
    const row = document.createElement("div");
    row.dataset.testid = "assistant-message";
    row.dataset.isStreaming = String(live);
    row.innerHTML = `
      <div class="flex flex-col">
        <div>Thinking...</div><div data-reply-words="true"><p></p></div>
      </div>
      <div data-testid="message-actions" role="toolbar"></div>`;
    row.querySelector("p")!.textContent = text;
    return row;
  };

  it.each(["after setup", "during setup", "already on screen"])(
    "speaks a live answer matching an earlier one (%s)", async phase => {
      const feed = claudeFeed();
      feed.append(claudeRow("Yes.", false));
      const row = claudeRow("Yes.");
      if (phase === "already on screen") feed.append(row);
      manager = new ChatHistorySpeechManager(new ClaudeChatbot(), feed);
      if (phase === "after setup") await settle();
      if (phase !== "already on screen") feed.append(row);
      if (phase === "after setup") await settle();
      else await Promise.resolve();
      row.querySelector("p")!.textContent = "Yes. I would.";
      row.dataset.isStreaming = "false";
      await settle();
      expect(spokenText.join("")).toBe("Yes. I would.");
      expect(createSpeechStreamOrPlaceholder).toHaveBeenCalledTimes(1);
    }
  );

  it("adds controls without synthesising settled replies appended on scroll", async () => {
    const feed = claudeFeed();
    manager = new ChatHistorySpeechManager(new ClaudeChatbot(), feed);
    await settle();
    const row = claudeRow("Old answer.", false);
    feed.append(row);
    await settle();
    expect(row.querySelector(".message-action-bar")).toBeTruthy();
    expect(createSpeechStreamOrPlaceholder).not.toHaveBeenCalled();
  });

  it("filters tool status even when Claude replaces its layout classes", async () => {
    const feed = claudeFeed();
    manager = new ChatHistorySpeechManager(new ClaudeChatbot(), feed);
    await settle();
    const row = claudeRow("Before.");
    feed.append(row);
    await settle();
    row.querySelector(".flex")!.className = "new-layout";
    row.querySelector("p")!.textContent = "Before. After.";
    row.dataset.isStreaming = "false";
    await settle();
    expect(spokenText.join("")).toBe("Before. After.");
    expect(row.querySelector(".content")).toBeTruthy();
  });

  it("reads a column replaced during speech setup", async () => {
    const feed = claudeFeed();
    manager = new ChatHistorySpeechManager(new ClaudeChatbot(), feed);
    const row = claudeRow("");
    const create = createSpeechStreamOrPlaceholder.getMockImplementation()!;
    createSpeechStreamOrPlaceholder.mockImplementationOnce(async () => {
      row.querySelector(".flex")!.replaceWith(claudeRow("Bring the flask.").querySelector(".flex")!);
      row.dataset.isStreaming = "false";
      return create();
    });
    feed.append(row);
    await settle();
    expect(spokenText).toEqual(["Bring the flask."]);
    expect(SpeechSynthesisModule.getInstance().cancelSpeechStream).not.toHaveBeenCalled();
  });

  it("releases a live stream if a whole thread disappears without another token", async () => {
    const feed = claudeFeed();
    manager = new ChatHistorySpeechManager(new ClaudeChatbot(), feed);
    feed.append(claudeRow("A partial answer"));
    await settle();
    expect(spokenText).toEqual(["A partial answer"]);
    feed.remove();
    await settle();
    expect(SpeechSynthesisModule.getInstance().cancelSpeechStream).toHaveBeenCalledTimes(1);
  });

  it.each(["row", "feed during setup"])("abandons speech when Claude removes the %s", async phase => {
    const feed = claudeFeed();
    manager = new ChatHistorySpeechManager(new ClaudeChatbot(), feed);
    await settle();
    let resume!: () => void;
    const pending = new Promise<void>(resolve => { resume = resolve; });
    const create = createSpeechStreamOrPlaceholder.getMockImplementation()!;
    if (phase === "feed during setup") {
      createSpeechStreamOrPlaceholder.mockImplementationOnce(async () => {
        await pending;
        return create();
      });
    }
    const row = claudeRow("");
    feed.append(row);
    await settle();
    expect(createSpeechStreamOrPlaceholder).toHaveBeenCalledTimes(1);
    if (phase === "row") row.remove();
    else feed.remove();
    row.querySelector("p")!.textContent = "From a different chat.";
    row.dataset.isStreaming = "false";
    resume();
    await settle();
    expect(spokenText).toEqual([]);
    expect(SpeechSynthesisModule.getInstance().cancelSpeechStream).toHaveBeenCalledTimes(1);
  });

  it.each(["active", "starting"])("silences a Claude reply on teardown while %s", async (phase) => {
    const history = document.createElement("div");
    document.body.appendChild(history);
    manager = new ChatHistorySpeechManager(new ClaudeChatbot(), history);
    await settle();

    let resume!: () => void;
    const pending = new Promise<void>(resolve => { resume = resolve; });
    const create = createSpeechStreamOrPlaceholder.getMockImplementation()!;
    if (phase === "starting") {
      createSpeechStreamOrPlaceholder.mockImplementationOnce(async () => {
        await pending;
        return create();
      });
    }
    const message = settledClaudeThread("").firstElementChild as HTMLElement;
    message.dataset.isStreaming = "true";
    history.appendChild(message);
    await settle();
    expect(createSpeechStreamOrPlaceholder).toHaveBeenCalledTimes(1);
    manager.teardown();
    history.remove();
    resume();
    await settle();
    message.firstElementChild!.textContent = "Late words from the previous chat.";
    message.dataset.isStreaming = "false";
    await settle();
    expect(spokenText).toEqual([]);
    expect(writingEvents).toBe(0);
    expect(uncaught).toEqual([]);
    expect(SpeechSynthesisModule.getInstance().cancelSpeechStream).toHaveBeenCalledTimes(1);
  });

  // Claude, December 2026. Reply words and actions arrive after the streaming
  // row. The heading and tool labels are outside the visible reply.
  it.each(["new row", "feed mounted mid-turn"])("reads only Claude's current reply (%s)", async phase => {
    const claude = new ClaudeChatbot();
    document.body.innerHTML = '<div role="feed" data-testid="transcript-list"></div>';
    const history = document.body.firstElementChild as HTMLElement;
    const message = document.createElement("div");
    message.dataset.testid = "assistant-message";
    message.dataset.isStreaming = "true";
    message.innerHTML = `
      <h3 class="sr-only">Claude responded</h3>
      <div class="flex flex-col"><div>Thinking...</div></div>
      <div class="actions"></div>`;
    if (phase === "feed mounted mid-turn") history.append(message);
    manager = new ChatHistorySpeechManager(claude, history);
    await settle();
    if (phase === "new row") history.append(message);
    await settle();
    expect(spokenText).toEqual([]);

    const answer = document.createElement("div");
    answer.dataset.replyWords = "true";
    answer.innerHTML = '<div class="standard-markdown"><ol><li>Walk.</li><li>Bring <b>tea.</b></li></ol></div>';
    message.querySelector(".flex")!.append(answer);
    await settle();
    expect(spokenText.join("")).toBe("Walk. Bring tea.");
    expect(writingEvents).toBe(1);

    answer.querySelector(".standard-markdown")!.insertAdjacentHTML("beforeend", "<p>And boots.</p>");
    message.dataset.isStreaming = "false";
    message.querySelector(".actions")!.innerHTML = '<div data-testid="message-actions" role="toolbar">Copy</div>';
    await settle();
    expect(message.querySelector(".message-action-bar")).toBeTruthy();
    expect(spokenText.join("")).toBe("Walk. Bring tea. And boots.");
    expect(claude.getAssistantResponse(message).text).toBe(spokenText.join(""));
    expect(createSpeechStreamOrPlaceholder).toHaveBeenCalledTimes(1);
    expect(uncaught).toEqual([]);
  });

  it("keeps a short answer that finishes in the same update as its first words", async () => {
    const history = settledClaudeThread("");
    const row = history.firstElementChild as HTMLElement;
    row.dataset.isStreaming = "true";
    manager = new ChatHistorySpeechManager(new ClaudeChatbot(), history);
    await settle();
    row.firstElementChild!.textContent = "Yes, bring the flask.";
    row.dataset.isStreaming = "false";
    await settle();
    expect(spokenText).toEqual(["Yes, bring the flask."]);
    expect(writingEvents).toBe(1);
  });

  it("keeps a short answer that finishes while the voice provider is starting", async () => {
    const history = document.createElement("div");
    document.body.appendChild(history);
    manager = new ChatHistorySpeechManager(new ClaudeChatbot(), history);
    await settle();
    let resume!: () => void;
    const pending = new Promise<void>(resolve => { resume = resolve; });
    const create = createSpeechStreamOrPlaceholder.getMockImplementation()!;
    createSpeechStreamOrPlaceholder.mockImplementationOnce(async () => {
      await pending;
      return create();
    });
    const row = settledClaudeThread("").firstElementChild as HTMLElement;
    row.dataset.isStreaming = "true";
    history.append(row);
    await settle();
    row.firstElementChild!.textContent = "Bring a flask.";
    row.dataset.isStreaming = "false";
    resume();
    await settle();
    expect(spokenText).toEqual(["Bring a flask."]);
    expect(writingEvents).toBe(1);
  });

  it("finds Claude's current feed and keeps settled history silent", async () => {
    const claude = new ClaudeChatbot();
    document.body.innerHTML = `
      <main data-testid="chat-column"><div data-testid="transcript-list" role="feed">
        <div data-testid="assistant-message" data-is-streaming="false">
          <div class="flex flex-col"><div data-reply-words="true"><p>Old answer</p></div></div>
          <div data-testid="message-actions" role="toolbar"></div>
        </div>
      </div></main>`;
    const feed = document.querySelector<HTMLElement>('[role="feed"]')!;
    expect(claude.getChatHistory(document.body)).toBe(feed);
    expect(claude.getChatHistory(feed)).toBe(feed);
    manager = new ChatHistorySpeechManager(claude, feed);
    await settle();
    expect(feed.querySelector(".assistant-message .content")).toBeTruthy();
    expect(createSpeechStreamOrPlaceholder).not.toHaveBeenCalled();
    expect(spokenText).toEqual([]);
  });

  it("does not re-read the last message when a Claude thread is opened", async () => {
    const chatHistory = settledClaudeThread("An answer from yesterday.");
    manager = new ChatHistorySpeechManager(new ClaudeChatbot(), chatHistory);
    await settle();
    await settle();

    expect(writingEvents).toBe(0);
    expect(createSpeechStreamOrPlaceholder).not.toHaveBeenCalled();
    expect(spokenText).toEqual([]);
    expect(uncaught).toEqual([]);
  });

  // The signed-out guest layout groups answers and prompts as separate rows.
  describe("ChatGPT guest replies", () => {
    function conversation() {
      document.body.innerHTML = `<main><section data-web-mobile-conversation>
        <ol data-conversation-transcript><li data-message-role="user">
        <p data-user-message-copy>What should I pack?</p></li></ol></section></main>`;
      return document.querySelector<HTMLElement>("[data-conversation-transcript]")!;
    }

    function answer(id: string, text: string) {
      const row = document.createElement("li");
      row.id = id;
      row.setAttribute("data-message-role", "assistant");
      row.setAttribute("data-assistant-content-started", "");
      row.innerHTML = `<h4>ChatGPT said</h4><div><div data-assistant-markdown-root data-assistant-markdown>${text}</div></div>
        <div data-assistant-message-actions><button aria-haspopup="menu" aria-label="More actions">Sources</button></div>
        <section data-conversation-ads-supplement>Nearby events.</section>`;
      return row;
    }

    afterEach(() => {
      clearMessagesPresentAtCallStart();
      window.history.replaceState(null, "", "/");
    });

    it("recognises only new guest answers, even on first attachment and remount", async () => {
      const gpt = new ChatGPTChatbot();
      const feed = conversation();
      expect(gpt.getChatHistory(document.body)).toBe(feed);
      expect(document.querySelector(gpt.getChatHistorySelector())).toBe(feed);
      const old = answer("old", "Yesterday.");
      old.setAttribute("data-message-complete", "");
      feed.append(old);
      captureMessagesPresentAtCallStart();
      const fresh = answer("fresh", "A raincoat.");
      fresh.setAttribute("data-message-complete", "");
      feed.append(fresh);
      const sources = vi.spyOn(fresh.querySelector("button")!, "click");
      manager = new ChatHistorySpeechManager(gpt, feed);
      await settle();
      expect(spokenText.join("")).toBe("A raincoat.");
      expect(writingEvents).toBe(1);
      expect(sources).not.toHaveBeenCalled();
      const replacement = answer("fresh", "A raincoat.");
      replacement.setAttribute("data-message-complete", "");
      fresh.replaceWith(replacement);
      await settle();
      expect(createSpeechStreamOrPlaceholder).toHaveBeenCalledTimes(1);
    });

    it("follows a guest answer through streaming and completes once without waiting for a safety timer", async () => {
      const feed = conversation();
      captureMessagesPresentAtCallStart();
      manager = new ChatHistorySpeechManager(new ChatGPTChatbot(), feed);
      await settle();
      const row = answer("live", "");
      feed.append(row);
      await settle();
      expect(writingEvents).toBe(0);
      row.querySelector("[data-assistant-markdown-root]")!.textContent = "Take";
      await settle();
      expect(writingEvents).toBe(1);
      expect(spokenText.join("")).toBe("");
      row.querySelector("[data-assistant-markdown-root]")!.textContent = "Take a jacket.";
      row.setAttribute("data-message-complete", "");
      await settle();
      expect(spokenText.join("")).toBe("Take a jacket.");
      expect(uncaught).toEqual([]);
    });

    it("waits for the host to replace its pending guest identity and markdown", async () => {
      const feed = conversation();
      captureMessagesPresentAtCallStart();
      manager = new ChatHistorySpeechManager(new ChatGPTChatbot(), feed);
      await settle();
      const row = answer("pending-abc", "");
      row.removeAttribute("data-assistant-content-started");
      feed.append(row);
      await settle();
      expect(createSpeechStreamOrPlaceholder).not.toHaveBeenCalled();
      trackChatGPTSubmit(document.createElement("textarea"))?.();
      window.history.replaceState(null, "", "/uc/new");
      row.id = "published";
      row.className = "";
      row.setAttribute("data-assistant-content-started", "");
      row.querySelector("[data-assistant-markdown-root]")!.outerHTML =
        "<div data-assistant-markdown-root data-assistant-markdown>First answer.</div>";
      await settle();
      expect(writingEvents).toBe(1);
      row.setAttribute("data-message-complete", "");
      await settle();
      expect(spokenText.join("")).toBe("First answer.");
      expect(createSpeechStreamOrPlaceholder).toHaveBeenCalledTimes(1);
    });

    it("notices a short follow-up marked complete before text, with no content-started flag", async () => {
      const feed = conversation();
      captureMessagesPresentAtCallStart();
      manager = new ChatHistorySpeechManager(new ChatGPTChatbot(), feed);
      await settle();
      const row = answer("second", "");
      row.removeAttribute("data-assistant-content-started");
      row.setAttribute("data-message-complete", "");
      feed.append(row);
      await settle();
      expect(writingEvents).toBe(0);
      row.querySelector("[data-assistant-markdown-root]")!.textContent = "The cat swallowed the teaspoon.";
      await settle();
      expect(spokenText.join("")).toBe("The cat swallowed the teaspoon.");
      expect(writingEvents).toBe(1);
    });

    it("keeps a guest thread eligible for decoration as its URL changes", () => {
      const gpt = new ChatGPTChatbot();
      expect(gpt.isChatablePath("/uc/new-id", "chatgpt.com")).toBe(true);
      expect(gpt.isChatablePath("/account/uc/new-id", "chatgpt.com")).toBe(false);
    });

    it("does not speak a pending answer that belongs to a previous call, even on remount", async () => {
      const feed = conversation();
      captureMessagesPresentAtCallStart();
      const pending = answer("pending-abc", "");
      pending.removeAttribute("data-assistant-content-started");
      feed.append(pending);
      clearMessagesPresentAtCallStart();
      captureMessagesPresentAtCallStart();
      manager = new ChatHistorySpeechManager(new ChatGPTChatbot(), feed);
      await settle();
      pending.id = "published";
      pending.setAttribute("data-assistant-content-started", "");
      pending.querySelector("[data-assistant-markdown-root]")!.textContent = "Earlier answer.";
      pending.setAttribute("data-message-complete", "");
      await settle();
      const replacement = answer("published", "Earlier answer.");
      replacement.setAttribute("data-message-complete", "");
      pending.replaceWith(replacement);
      await settle();
      expect(createSpeechStreamOrPlaceholder).not.toHaveBeenCalled();
      expect(spokenText).toEqual([]);
      expect(writingEvents).toBe(0);
    });

    it.each(["/uc/first", "/uc/second"])("binds a new guest conversation during streaming before completion on %s", async route => {
      const feed = conversation();
      captureMessagesPresentAtCallStart();
      manager = new ChatHistorySpeechManager(new ChatGPTChatbot(), feed);
      await settle();
      const row = answer("live", "One");
      feed.append(row);
      await settle();
      expect(writingEvents).toBe(1);
      trackChatGPTSubmit(document.createElement("textarea"))?.();
      window.history.replaceState(null, "", "/uc/first");
      row.querySelector("[data-assistant-markdown-root]")!.textContent = "One more.";
      await settle();
      window.history.replaceState(null, "", route);
      row.setAttribute("data-message-complete", "");
      await settle();
      expect(spokenText.join("")).toBe(route === "/uc/first" ? "One more." : "");
    });

    it("drops a pending guest answer when the user changes chats", async () => {
      const feed = conversation();
      window.history.replaceState(null, "", "/uc/one");
      captureMessagesPresentAtCallStart();
      manager = new ChatHistorySpeechManager(new ChatGPTChatbot(), feed);
      await settle();
      const row = answer("live", "One");
      feed.append(row);
      await settle();
      expect(writingEvents).toBe(1);
      window.history.replaceState(null, "", "/uc/two");
      row.setAttribute("data-message-complete", "");
      await settle();
      expect(spokenText.join("")).toBe("");
    });
  });

  // Sanitised Temporary Chat markup, 2026-12-15 (#773). Unlike the legacy
  // article/section layout a single key now contains both speakers.
  describe("ChatGPT virtualised turns", () => {
    const prompt = `
      <div data-open><div data-transcript-key="user-message-0"><div>
        <h4 data-conversation-role="user">You said</h4>
        <div data-accepted-prompt-id="question"><div data-user-message-bubble data-user-message-has-prompt>
          <div class="whitespace-pre-wrap">Where next?</div>
          <button aria-label="Copy">Copy prompt</button>
        </div></div>
      </div></div></div>`;
    const answer = `
      <div data-turn-response="answer" data-local-conversation-final-assistant="true"><div>
        <div data-chatgpt-assistant-response data-final-response>
          <h4 data-conversation-role="assistant">ChatGPT said</h4>
          <div data-response-body><div data-markdown-text-style>Galway.</div></div>
        </div>
      </div></div>`;
    const actions = `<div class="turn-action-controls" data-markdown-copy="exclude">
      <div><button aria-label="Read aloud">Read aloud</button></div></div>`;
    function row(key: string, finished = true) {
      const row = document.createElement("div");
      row.setAttribute("data-virtualized-turn", "");
      row.innerHTML = `<div data-turn-key="${key}"><div data-content-search-turn-key><div>
        <div data-talvt-turn-state="${finished ? "complete" : "streaming"}">
          <div data-turn-transcript="live"><div>${prompt}
            <div data-turn-response="tool"><div data-response-body>Tool status</div></div>
            ${finished ? answer : ""}
          </div></div>
          ${finished ? actions : ""}
        </div>
      </div></div></div>`;
      return row;
    }
    function conversation() {
      document.body.innerHTML = `<main><div data-thread-find-target="conversation"><div></div></div>
        <div><div><form data-type="unified-composer"></form></div></div></main>`;
      return document.querySelector<HTMLElement>('[data-thread-find-target="conversation"]')!;
    }
    afterEach(() => {
      clearMessagesPresentAtCallStart();
      window.history.replaceState(null, "", "/");
    });

    it("anchors history to the shared list and separates speaker content and controls", () => {
      const gpt = new ChatGPTChatbot();
      const feed = conversation();
      expect(gpt.getChatHistory(document.body)).toBe(feed);
      expect(document.querySelector(gpt.getChatHistorySelector())).toBe(feed);
      feed.firstElementChild!.append(row("first"), row("second"));
      expect(gpt.getChatHistory(feed)).toBe(feed);
      const prompts = feed.querySelectorAll<HTMLElement>(gpt.getUserPromptSelector());
      expect(prompts).toHaveLength(2);
      expect(gpt.getUserMessage(prompts[1]).text).toBe("Where next?");
      const replies = feed.querySelectorAll<HTMLElement>(gpt.getAssistantResponseSelector());
      expect(replies).toHaveLength(2);
      expect(replies[1].querySelector(gpt.getAssistantResponseContentSelector())?.textContent).toBe("Galway.");
      const message = gpt.getAssistantResponse(replies[1]);
      expect(message.messageId).toBe("second");
      expect(message.text).toBe("Galway.");
      expect(message.element.querySelector(".turn-action-controls")).toBeTruthy();
      message.teardown();
    });

    it("captures only the first new answer on late attachment and never replays remounted rows", async () => {
      const feed = conversation();
      feed.append(row("existing"));
      captureMessagesPresentAtCallStart(document, "/");
      const fresh = row("new");
      feed.append(fresh);
      manager = new ChatHistorySpeechManager(new ChatGPTChatbot(), feed);
      await settle();
      expect(createSpeechStreamOrPlaceholder).toHaveBeenCalledTimes(1);
      expect(spokenText.join("")).toBe("Galway.");
      expect(writingEvents).toBe(1);
      expect(fresh.querySelector(".assistant-message")?.getAttribute("data-saypi-unread")).toBe("true");
      feed.replaceChildren(row("existing"), row("new"));
      await settle();
      expect(createSpeechStreamOrPlaceholder).toHaveBeenCalledTimes(1);
      expect(uncaught).toEqual([]);
    });

    it("waits for actual words when controls arrive before the first token", async () => {
      const feed = conversation();
      captureMessagesPresentAtCallStart();
      const turn = row("late");
      const content = turn.querySelector('[data-turn-response="answer"] [data-response-body]')!;
      content.textContent = "";
      feed.append(turn);
      manager = new ChatHistorySpeechManager(new ChatGPTChatbot(), feed);
      await settle();
      expect(spokenText).toEqual([]);
      content.textContent = "Cork.";
      await settle();
      expect(spokenText.join("")).toBe("Cork.");
      expect(writingEvents).toBe(1);
    });

    it("cancels the pending answer on hangup before another call starts", async () => {
      const feed = conversation();
      const gpt = new ChatGPTChatbot();
      EventBus.emit("session:started");
      manager = new ChatHistorySpeechManager(gpt, feed);
      const turn = row("cancel", false);
      turn.querySelector("[data-turn-transcript] > div")!.insertAdjacentHTML("beforeend", answer);
      feed.append(turn);
      await settle();
      expect(writingEvents).toBe(1);
      EventBus.emit("session:ended");
      EventBus.emit("session:started");
      turn.querySelector("[data-talvt-turn-state]")!.insertAdjacentHTML("beforeend", actions);
      await settle();
      expect(spokenText.join("")).toBe("");
      expect(SpeechSynthesisModule.getInstance().cancelSpeechStream).toHaveBeenCalledOnce();
      feed.append(row("next"));
      await settle();
      expect(spokenText.join("")).toBe("Galway.");
    });

    it.each(["thread", "turn key"])("cancels custom playback if React retains the row but changes the %s", async change => {
      window.history.replaceState(null, "", "/c/first");
      const feed = conversation();
      captureMessagesPresentAtCallStart();
      manager = new ChatHistorySpeechManager(new ChatGPTChatbot(), feed);
      const turn = row("one", false);
      turn.querySelector("[data-turn-transcript] > div")!.insertAdjacentHTML("beforeend", answer);
      feed.append(turn);
      await settle();
      expect(writingEvents).toBe(1);

      if (change === "thread") window.history.replaceState(null, "", "/c/second");
      else turn.querySelector("[data-turn-key]")!.setAttribute("data-turn-key", "two");
      turn.querySelector('[data-turn-response="answer"] [data-response-body]')!.outerHTML =
        '<div data-response-body>Different conversation.</div>';
      turn.querySelector("[data-talvt-turn-state]")!.insertAdjacentHTML("beforeend", actions);
      await settle();
      expect(spokenText.join("")).toBe("");
      expect(SpeechSynthesisModule.getInstance().cancelSpeechStream).toHaveBeenCalledOnce();
      window.history.replaceState(null, "", "/c/first");
      feed.replaceChildren(row("two"));
      await settle();
      expect(spokenText.join("")).toBe("Galway.");
    });

    it("does not truncate a streaming answer when the toolbar appears early", async () => {
      const feed = conversation();
      captureMessagesPresentAtCallStart();
      const turn = row("early");
      const state = turn.querySelector("[data-talvt-turn-state]")!;
      state.setAttribute("data-talvt-turn-state", "streaming");
      feed.append(turn);
      manager = new ChatHistorySpeechManager(new ChatGPTChatbot(), feed);
      await settle();
      expect(spokenText.join("")).toBe("");
      turn.querySelector('[data-turn-response="answer"] [data-response-body]')!.textContent = "Galway, then Dublin.";
      state.setAttribute("data-talvt-turn-state", "complete");
      await settle();
      expect(spokenText.join("")).toBe("Galway, then Dublin.");
    });

    it("notices the answer added inside an existing prompt and finishes on its own completion signal", async () => {
      const feed = conversation();
      captureMessagesPresentAtCallStart();
      manager = new ChatHistorySpeechManager(new ChatGPTChatbot(), feed);
      await settle();
      const turn = row("one", false);
      feed.append(turn);
      await settle();
      expect(turn.querySelector(".assistant-message")).toBeNull();
      expect(createSpeechStreamOrPlaceholder).not.toHaveBeenCalled();
      turn.querySelector("[data-turn-transcript] > div")!.insertAdjacentHTML("beforeend", answer);
      await settle();
      expect(writingEvents).toBe(1);
      expect(spokenText.join("")).toBe("");
      // Even "complete" may appear before ChatGPT has finished streaming.
      const state = turn.querySelector("[data-talvt-turn-state]")!;
      state.setAttribute("data-talvt-turn-state", "complete");
      await settle();
      expect(spokenText.join("")).toBe("");
      turn.querySelector('[data-turn-response="answer"] [data-response-body]')!.outerHTML =
        '<div data-response-body>Galway, then Dublin.</div>';
      state.insertAdjacentHTML("beforeend", actions);
      await settle();
      expect(spokenText.join("")).toBe("Galway, then Dublin.");
      feed.append(row("two"));
      await settle();
      expect(spokenText.join("")).toBe("Galway, then Dublin.Galway.");
      expect(writingEvents).toBe(2);
      expect(uncaught).toEqual([]);
    });
  });

  it("does not re-read the last message when a ChatGPT thread is opened", async () => {
    // ChatGPT's block capture hands its subscriber the whole finished message
    // the moment it is constructed — synchronously, from inside subscribe(),
    // with no mutation involved at all. Nothing here is being written, so
    // nothing may be synthesised, announced, or thrown.
    const chatHistory = settledChatGPTThread("An answer from yesterday.");
    manager = new ChatHistorySpeechManager(new ChatGPTChatbot(), chatHistory);
    await settle();
    await settle();

    expect(writingEvents).toBe(0);
    expect(createSpeechStreamOrPlaceholder).not.toHaveBeenCalled();
    expect(spokenText).toEqual([]);
    expect(uncaught).toEqual([]);
  });
});
