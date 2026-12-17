// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import EventBus from "../../src/events/EventBus";
import { ClaudeChatbot } from "../../src/chatbots/Claude";

// Avoid booting audio and message UI for a composer-only test.
vi.mock("../../src/dom/MessageElements", () => ({
  AssistantResponse: class {},
  MessageControls: class {},
  UserMessage: class {},
}));
vi.mock("../../src/tts/VoiceMenu", () => ({ VoiceSelector: class {} }));


// Exercise the real submission listener and async preferences lookup. Only
// unrelated ButtonModule startup dependencies are replaced.
vi.mock("../../src/ImmersionService.js", () => ({ ImmersionService: class {} }));
vi.mock("../../src/StateMachineService.js", () => ({ default: {} }));
vi.mock("../../src/SubmitErrorHandler", () => ({ submitErrorHandler: {} }));
vi.mock("../../src/buttons/CallButton", () => ({ initializeCallButton: vi.fn() }));
vi.mock("../../src/chatbots/ChatbotService", () => ({
  ChatbotService: { getChatbotSync: () => new ClaudeChatbot() },
}));

beforeAll(async () => { await import("../../src/ButtonModule"); });

describe("Claude's deferred voice submit (#751)", () => {
  let bot: ClaudeChatbot;
  let prompt: HTMLElement;
  let reply: HTMLElement;
  let sent: string[];
  let initialListeners: number;

  beforeEach(() => {
    bot = new ClaudeChatbot();
    vi.useFakeTimers();
    history.replaceState(null, "", "/chat/current");
    document.body.innerHTML = `
      <div id="reply" data-is-streaming="true"></div>
      <div id="saypi-prompt" class="ProseMirror" contenteditable="true"><p>Saturday</p></div>`;
    reply = document.getElementById("reply")!;
    prompt = document.getElementById("saypi-prompt")!;
    sent = [];
    // Observe the Enter on the original node even if the host detached it.
    prompt.addEventListener("keydown", (event) => {
      if (event.key === "Enter") sent.push(prompt.textContent ?? "");
    });
    initialListeners = EventBus.listenerCount("session:ended");
  });

  afterEach(() => {
    EventBus.emit("session:ended");
    vi.useRealTimers();
    history.replaceState(null, "", "/");
    document.body.replaceChildren();
  });

  function settle() {
    reply.dataset.isStreaming = "false";
    vi.advanceTimersByTime(31_000);
    expect(EventBus.listenerCount("session:ended")).toBe(initialListeners);
  }

  it("still sends synchronously when Claude is idle", () => {
    reply.dataset.isStreaming = "false";
    bot.simulateFormSubmit();
    expect(sent).toEqual(["Saturday"]);
    settle();
    expect(sent).toEqual(["Saturday"]);
  });

  it("declines an immediate Enter on a disabled composer", () => {
    reply.dataset.isStreaming = "false";
    const fieldset = document.createElement("fieldset");
    fieldset.disabled = true;
    document.body.append(fieldset);
    fieldset.append(prompt);
    expect(bot.simulateFormSubmit()).toBe(false);
    expect(sent).toEqual([]);
  });

  it("sends an unchanged turn once after a long reply", () => {
    bot.simulateFormSubmit();
    vi.advanceTimersByTime(13_000);
    expect(sent).toEqual([]);
    settle();
    expect(sent).toEqual(["Saturday"]);
  });

  it("allows ProseMirror to wrap a plain transcript in a paragraph", () => {
    prompt.textContent = "Saturday ";
    bot.simulateFormSubmit();
    prompt.innerHTML = "<p>Saturday </p>";
    settle();
    expect(sent).toEqual(["Saturday "]);
  });

  it.each([
    '<p>Saturday<img alt="new attachment"></p>',
    '<p><strong>Saturday</strong></p>',
    '<p>Saturday</p><p><br></p>',
    '<p>Saturday<span contenteditable="false"></span></p>',
  ])("keeps a rich edit with the same text while waiting for Claude (%s)", (html) => {
    bot.simulateFormSubmit();
    prompt.innerHTML = html;
    settle();
    expect(sent).toEqual([]);
    expect(prompt.innerHTML).toBe(html);
  });

  it.each([
    ["contenteditable", "false"],
    ["aria-readonly", "true"],
    ["aria-disabled", "true"],
    ["hidden", ""],
    ["inert", ""],
  ])("cancels the queued Enter if the editor becomes unavailable (%s)", (attribute, value) => {
    bot.simulateFormSubmit();
    prompt.setAttribute(attribute, value);
    settle();
    expect(sent).toEqual([]);
    expect(prompt.textContent).toBe("Saturday");
  });

  it.each(["queued", "manual send", "submitted", "new call", "different page"])(
    "ends only the call waiting on a locked unsent message (%s)", (step) => {
      const hangup = vi.fn();
      EventBus.on("saypi:hangup", hangup);
      try {
        const form = document.createElement("form");
        document.body.append(form);
        form.append(prompt);
        const send = document.createElement("button");
        send.type = "button";
        send.dataset.testid = "chat-input-send";
        form.append(send);
        bot.simulateFormSubmit();
        if (step === "manual send") send.click();
        if (step === "submitted") {
          reply.dataset.isStreaming = "false";
          vi.advanceTimersByTime(300);
          reply.dataset.isStreaming = "true";
        }
        if (step === "new call") EventBus.emit("session:started");
        if (step === "different page") history.pushState(null, "", "/chat/newer");
        prompt.setAttribute("contenteditable", "false");
        settle();
        expect(sent).toEqual(step === "submitted" ? ["Saturday"] : []);
        expect(hangup).toHaveBeenCalledTimes(step === "queued" ? 1 : 0);
      } finally {
        EventBus.off("saypi:hangup", hangup);
      }
    },
  );

  it("leaves the turn to a manual Send even if Claude retains the same text", () => {
    const form = document.createElement("form");
    document.body.append(form);
    form.append(prompt);
    bot.simulateFormSubmit();
    form.insertAdjacentHTML("beforeend", '<button type="button" data-testid="chat-input-send"><span>Send</span></button>');
    form.querySelector("span")!.click();
    settle();
    expect(sent).toEqual([]);
    expect(prompt.textContent).toBe("Saturday");
  });

  it("accepts a plain paragraph with ProseMirror's trailing non-breaking space", () => {
    prompt.textContent = "Saturday ";
    bot.simulateFormSubmit();
    prompt.innerHTML = "<p>Saturday&nbsp;</p>";
    settle();
    expect(sent).toEqual(["Saturday\u00a0"]);
  });

  it("leaves a replacement draft alone after hangup", () => {
    bot.simulateFormSubmit();
    EventBus.emit("session:ended");
    prompt.textContent = "Newer private draft.";
    settle();
    expect(sent).toEqual([]);
    expect(prompt.textContent).toBe("Newer private draft.");
  });

  it("does not revive a cancelled turn when a new call starts", () => {
    bot.simulateFormSubmit();
    EventBus.emit("session:ended");
    EventBus.emit("session:started");
    settle();
    expect(sent).toEqual([]);
  });

  it("does not send an edit while the call is still active", () => {
    bot.simulateFormSubmit();
    prompt.textContent = "New private note";
    settle();
    expect(sent).toEqual([]);
  });

  it("cancels even if the user restores the same words after editing", () => {
    bot.simulateFormSubmit();
    prompt.textContent = "";
    prompt.dispatchEvent(new InputEvent("input", { bubbles: true }));
    prompt.textContent = "Saturday";
    settle();
    expect(sent).toEqual([]);
  });

  it("does not submit again if the user pressed Enter", () => {
    bot.simulateFormSubmit();
    prompt.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    settle();
    expect(sent).toEqual(["Saturday"]);
  });

  it("respects turning off automatic send during the wait", () => {
    bot.simulateFormSubmit();
    EventBus.emit("userPreferenceChanged", { autoSubmit: false });
    settle();
    expect(sent).toEqual([]);
  });

  it("leaves a replacement composer alone", () => {
    bot.simulateFormSubmit();
    prompt.replaceWith(prompt.cloneNode(true));
    settle();
    expect(sent).toEqual([]);
  });

  it("cancels on a thread change even if Claude reuses the editor", () => {
    bot.simulateFormSubmit();
    history.pushState(null, "", "/chat/different");
    settle();
    expect(sent).toEqual([]);
  });

  it("retires the first wait if a second turn is queued", () => {
    bot.simulateFormSubmit();
    bot.simulateFormSubmit();
    settle();
    expect(sent).toEqual(["Saturday"]);
  });

  it("does not send at the timeout after the page is left", () => {
    bot.simulateFormSubmit();
    window.dispatchEvent(new Event("pagehide"));
    vi.advanceTimersByTime(31_000);
    expect(sent).toEqual([]);
  });

  describe("from final speech to the host Enter", () => {
    beforeEach(() => {
      prompt.textContent = "";
      // JSDOM's innerText setter doesn't update textContent like a browser.
      Object.defineProperty(prompt, "innerText", {
        get: () => prompt.textContent,
        set: (value) => { prompt.textContent = value; },
      });
    });

    function replaceDraft() {
      prompt.textContent = "Unsent private replacement";
      prompt.dispatchEvent(new InputEvent("input", { bubbles: true }));
    }

    it("allows a complete, unchanged transcript through all stages", async () => {
      await bot.getPrompt(prompt).setFinal("Please send this.");
      await vi.advanceTimersByTimeAsync(100);
      expect(sent).toEqual([]);
      settle();
      expect(sent).toEqual(["Please send this. "]);
    });

    it("does not submit a later edit if the call ended before the final frame", async () => {
      await bot.getPrompt(prompt).setFinal("Please send this.");
      vi.advanceTimersToNextFrame();
      expect(prompt.textContent).toBe("Please send this. ");
      EventBus.emit("session:ended");
      replaceDraft();
      await vi.advanceTimersByTimeAsync(100);
      settle();
      expect(sent).toEqual([]);
      expect(prompt.textContent).toBe("Unsent private replacement");
    });

    it("retains a new attachment added between sentences without an input event", async () => {
      await bot.getPrompt(prompt).setFinal("Please send this. Tomorrow.");
      expect(prompt.textContent).toBe("Please send this.");
      const image = document.createElement("img");
      prompt.append(image);
      await vi.advanceTimersByTimeAsync(100);
      settle();
      expect(prompt.contains(image)).toBe(true);
      expect(prompt.textContent).toBe("Please send this.");
      expect(sent).toEqual([]);
    });

    it("does not overwrite user input between sentences", async () => {
      await bot.getPrompt(prompt).setFinal("Please send this. Tomorrow.");
      expect(prompt.textContent).toBe("Please send this.");
      replaceDraft();
      await vi.advanceTimersByTimeAsync(100);
      settle();
      expect(prompt.textContent).toBe("Unsent private replacement");
      expect(sent).toEqual([]);
    });

    it("discards a submission if the call restarted during the preference lookup", async () => {
      let resolve!: (value: boolean) => void;
      const waiting = new Promise<boolean>((done) => { resolve = done; });
      const { buttonModule } = await import("../../src/ButtonModule");
      const preference = vi.spyOn(buttonModule.userPreferences, "getAutoSubmit")
        .mockReturnValueOnce(waiting);
      await bot.getPrompt(prompt).setFinal("Please send this.");
      await vi.advanceTimersByTimeAsync(100);
      expect(preference).toHaveBeenCalled();
      EventBus.emit("session:ended");
      EventBus.emit("session:started");
      replaceDraft();
      resolve(true);
      await vi.advanceTimersByTimeAsync(100);
      settle();
      expect(sent).toEqual([]);
      preference.mockRestore();
    });
  });
});
