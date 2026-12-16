// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import ChatGPTChatbot from "../../src/chatbots/ChatGPT";
import { TextInsertionManager } from "../../src/text-insertion/TextInsertionManager";
import EventBus from "../../src/events/EventBus";
import { UserPreferenceModule } from "../../src/prefs/PreferenceModule";

// Keep the real ChatGPT prompt and auto-submit listener. Model the synchronous
// input callbacks of a successful ProseMirror insertion.
vi.mock("../../src/dom/MessageElements", () => ({
  AssistantResponse: class {}, MessageControls: class {}, UserMessage: class {},
}));
vi.mock("../../src/tts/VoiceMenu", () => ({ VoiceSelector: class {} }));
vi.mock("../../src/ImmersionService.js", () => ({ ImmersionService: class {} }));
vi.mock("../../src/StateMachineService.js", () => ({ default: {} }));
vi.mock("../../src/audio/AudioControlsModule", () => ({
  default: class { activateAudioInput() {} activateAudioOutput() {} },
}));
vi.mock("../../src/buttons/CallButton", () => ({ initializeCallButton: vi.fn() }));
vi.mock("../../src/chatbots/ChatbotService", () => ({
  ChatbotService: { getChatbotSync: () => new ChatGPTChatbot() },
}));

beforeAll(async () => { await import("../../src/ButtonModule"); });

describe("ChatGPT's pending voice submit (#770)", () => {
  const bot = new ChatGPTChatbot();
  let field: HTMLElement;
  let submit: HTMLButtonElement;
  let sent: string[];
  let listeners: number;

  beforeEach(() => {
    vi.useFakeTimers();
    window.history.replaceState(null, "", "/c/current");
    document.body.innerHTML = `<form data-type="unified-composer">
      <div class="ProseMirror" id="saypi-prompt" contenteditable="true"><p><br></p></div>
      <button type="button" id="saypi-submitButton" data-testid="send-button">Send</button>
    </form>`;
    field = document.getElementById("saypi-prompt")!;
    vi.spyOn(TextInsertionManager.getInstance(), "insertText").mockImplementation((element, text) => {
      const p = document.createElement("p");
      p.textContent = text.replace(/ $/, "\u00a0");
      element.replaceChildren(p);
      element.dispatchEvent(new Event("input", { bubbles: true }));
      return true;
    });
    submit = document.querySelector("button")!;
    sent = [];
    submit.addEventListener("click", () => sent.push(field.textContent!));
    listeners = EventBus.listenerCount("session:ended");
  });

  afterEach(() => {
    EventBus.emit("session:ended");
    vi.useRealTimers();
    vi.restoreAllMocks();
    window.history.replaceState(null, "", "/");
    document.documentElement.classList.remove("immersive-view");
    document.body.replaceChildren();
  });

  async function settle() {
    await vi.advanceTimersByTimeAsync(100);
    expect(EventBus.listenerCount("session:ended")).toBe(listeners);
  }

  function focusHangUp() {
    const button = document.createElement("button");
    button.id = "saypi-callButton";
    button.type = "button";
    submit.after(button);
    button.focus();
    return button;
  }

  it("keeps Space on Hang Up for every phrase unless the user moves focus (#823)", () => {
    const call = focusHangUp();
    const prompt = bot.getPrompt(field);
    prompt.setDraft("Saturday.");
    expect(document.activeElement).toBe(call);
    prompt.setDraft("Saturday. At noon.");
    expect(document.activeElement).toBe(call);
    expect(field.textContent?.trim()).toBe("Saturday. At noon.");
    submit.focus();
    prompt.setDraft("Saturday. At noon. Outside.");
    expect(document.activeElement).toBe(submit);
    field.focus();
    prompt.setDraft("Saturday. At noon. Outside. Please.");
    expect(document.activeElement).toBe(field);
  });

  it("keeps the active control during automatic sending, including later sentences", async () => {
    const call = focusHangUp();
    await bot.getPrompt(field).setFinal("Saturday. At noon.");
    expect(document.activeElement).toBe(call);
    submit.focus();
    await settle();
    expect(document.activeElement).toBe(submit);
    expect(sent).toEqual(["Saturday. At noon.\u00a0"]);
  });

  it("leaves a dialog opened by a focus handler in control", () => {
    focusHangUp();
    const dialogButton = document.createElement("button");
    document.body.append(dialogButton);
    field.addEventListener("focus", () => dialogButton.focus());
    bot.getPrompt(field).setDraft("Saturday.");
    expect(document.activeElement).toBe(dialogButton);
    expect(TextInsertionManager.getInstance().insertText).not.toHaveBeenCalled();
  });

  it.each(["dialog", "route change", "editor swap", "button swap"])(
    "does not reclaim Hang Up after a synchronous %s", action => {
      const call = focusHangUp();
      const other = document.createElement("button");
      document.body.append(other);
      field.addEventListener("input", () => {
        if (action === "dialog") other.focus();
        if (action === "route change") window.history.replaceState(null, "", "/c/elsewhere");
        if (action === "editor swap") field.replaceWith(field.cloneNode(true));
        if (action === "button swap") call.replaceWith(call.cloneNode(true));
      });
      bot.getPrompt(field).setDraft("Saturday.");
      expect(document.activeElement).not.toBe(call);
      expect(document.activeElement?.id).not.toBe("saypi-callButton");
      if (action === "dialog") expect(document.activeElement).toBe(other);
    }
  );

  it("does not turn manual review into automatic Send in Focus", async () => {
    document.documentElement.classList.add("immersive-view");
    const prefs = UserPreferenceModule.getInstance();
    vi.spyOn(prefs, "getCachedAutoSubmit").mockReturnValue(false);
    vi.spyOn(prefs, "getAutoSubmit").mockResolvedValue(false);
    // The conversation writes a draft before offering a final transcript.
    bot.getPrompt(field).setDraft("Saturday.");
    await bot.getPrompt(field).setFinal("Saturday.");
    await settle();
    expect(field.textContent?.trim()).toBe("Saturday.");
    expect(sent).toEqual([]);
  });

  it("recognizes its own draft and sends a multi-sentence turn once", async () => {
    const prompt = bot.getPrompt(field);
    expect(prompt.setDraft("Saturday.")).toBe("Saturday. ");
    await prompt.setFinal("Saturday. At noon.");
    await settle();
    expect(sent).toEqual(["Saturday. At noon.\u00a0"]);
  });

  it("does not overwrite a correction between sentences", async () => {
    await bot.getPrompt(field).setFinal("Saturday. At noon.");
    field.textContent = "My correction";
    field.dispatchEvent(new Event("input", { bubbles: true }));
    await settle();
    expect(field.textContent).toBe("My correction");
    expect(sent).toEqual([]);
  });

  it("preserves a draft restored by focusing the composer", () => {
    field.addEventListener("focus", () => { field.textContent = "Restored draft"; });
    bot.getPrompt(field).setDraft("Saturday");
    expect(field.textContent).toBe("Restored draft");
  });

  it("rejects a host draft restored during its own insert", async () => {
    field.addEventListener("input", () => { field.textContent = "Restored draft"; });
    await bot.getPrompt(field).setFinal("Saturday");
    await settle();
    expect(sent).toEqual([]);
  });

  it.each(["edit", "hangup", "route change", "editor swap", "read-only", "manual send", "Send in modern form", "temporary chat"])(
    "stops after %s while reading preferences", async (action) => {
      let resolve!: (value: boolean) => void;
      const waiting = new Promise<boolean>((done) => { resolve = done; });
      const read = vi.spyOn(UserPreferenceModule.getInstance(), "getAutoSubmit").mockReturnValueOnce(waiting);
      await bot.getPrompt(field).setFinal("Saturday");
      await vi.advanceTimersByTimeAsync(100);
      expect(read).toHaveBeenCalled();
      if (action === "edit") field.textContent = "My draft";
      if (action === "hangup") EventBus.emit("session:ended");
      if (action === "route change") window.history.replaceState(null, "", "/c/elsewhere");
      if (action === "editor swap") field.replaceWith(field.cloneNode(true));
      if (action === "read-only") field.setAttribute("contenteditable", "false");
      if (action === "temporary chat") window.history.replaceState(null, "", "/c/current?temporary-chat=true");
      if (action === "Send in modern form") {
        submit.removeAttribute("id");
        submit.removeAttribute("data-testid");
        submit.setAttribute("aria-label", "Send");
        submit.type = "submit";
        submit.addEventListener("click", event => event.preventDefault());
        submit.click();
      }
      if (action === "manual send") submit.click();
      resolve(true);
      await settle();
      expect(sent).toEqual(action === "manual send" || action === "Send in modern form" ? ["Saturday\u00a0"] : []);
    }
  );
});
