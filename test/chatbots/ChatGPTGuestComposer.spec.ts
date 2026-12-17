// @vitest-environment jsdom
import composer from "../fixtures/chatgpt-guest-composer.html?raw";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import ChatGPTChatbot from "../../src/chatbots/ChatGPT";
import { readChatGPTDraft } from "../../src/chatbots/chatgpt/VoiceDraft";
import { callLeftChatGPTThread, captureMessagesPresentAtCallStart, clearMessagesPresentAtCallStart } from "../../src/chatbots/chatgpt/readAloudGating";
import { markPrompt } from "../../src/chatbots/PromptElement";
import EventBus from "../../src/events/EventBus";

// Keep real textarea insertion, prompt and auto-submit logic.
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

// Reduced from the logged-out chatgpt.com landing page on 2026-12-15.
// This layout also appears at desktop widths. The host keeps
// data-visually-disabled even after enabling the submit button.
describe("ChatGPT signed-out composer (#791)", () => {
  const bot = new ChatGPTChatbot();
  let field: HTMLTextAreaElement;
  let submit: HTMLButtonElement;
  let sent: string[];

  beforeEach(() => {
    vi.useFakeTimers();
    document.body.innerHTML = `
      <form><textarea name="prompt"></textarea><button type="submit">Send</button></form>
      ${composer}`;
    field = document.querySelector("[data-mobile-composer-prompt]")!;
    submit = document.querySelector("[data-composer-submit]")!;
    sent = [];
    field.form!.oninput = () => {
      submit.hidden = !field.value;
      submit.removeAttribute("aria-disabled");
    };
    document.body.onclick = e => {
      e.preventDefault();
      sent.push(e.target === submit ? field.value : "wrong control");
    };
  });

  afterEach(() => {
    EventBus.emit("session:ended");
    vi.useRealTimers();
    document.body.onclick = null;
    document.body.replaceChildren();
  });

  it("finds the visible guest prompt and the common action row even before Send appears", () => {
    expect(bot.getPromptInput(document.body)).toBe(field);
    markPrompt(field);
    expect(field.id).toBe("mobile-composer-prompt");
    expect(bot.getPromptInput(field)).toBe(field);
    expect(bot.getPromptControlsContainer(bot.getPromptContainer(field))).toBe(document.querySelector(".actions"));
    expect(document.querySelector(bot.getPromptSubmitButtonSelector())).toBe(submit);
  });

  it("waits for the guest action row before decorating a hydrating composer", () => {
    const row = field.form!.querySelector(".actions")!;
    row.remove();
    expect(bot.getPromptInput(document.body)).toBeFalsy();
    field.form!.append(row);
    expect(bot.getPromptInput(row)).toBe(field);
  });

  it("leaves ordinary and fallback textareas alone", () => {
    field.form!.removeAttribute("data-logged-out");
    expect(bot.getPromptInput(document.body)).toBeFalsy();
    expect(readChatGPTDraft(field)).toBeNull();
  });

  it("ignores an earlier hidden guest composer", () => {
    const hidden = field.form!.cloneNode(true) as HTMLFormElement;
    hidden.hidden = true;
    document.body.prepend(hidden);
    expect(bot.getPromptInput(document.body)).toBe(field);
  });

  it("uses the current value for voice drafts and sends a completed turn once", async () => {
    markPrompt(field);
    const prompt = bot.getPrompt(field);
    prompt.setDraft("Saturday.");
    expect(prompt.getText()).toBe("Saturday. ");
    expect(readChatGPTDraft(field)).toBe("Saturday. ");
    await prompt.setFinal("Saturday. At noon.");
    await vi.advanceTimersByTimeAsync(100);
    expect(sent).toEqual(["Saturday. At noon. "]);
  });

  describe("while the guest form reveals Send in Focus (#874)", () => {
    beforeEach(() => {
      markPrompt(field);
      document.documentElement.classList.add("immersive-view");
      field.form!.oninput = null;
    });
    afterEach(() => {
      document.documentElement.classList.remove("immersive-view");
      window.history.replaceState(null, "", "/");
    });

    async function reveal() {
      submit.hidden = false;
      submit.removeAttribute("aria-disabled");
      await vi.advanceTimersByTimeAsync(500);
    }

    it("waits for the guest Send button and submits once", async () => {
      await bot.getPrompt(field).setFinal("Saturday. At noon.");
      await vi.advanceTimersByTimeAsync(45);
      expect(sent).toEqual([]);
      await reveal();
      expect(sent).toEqual(["Saturday. At noon."]);
    });

    it("never clicks a replacement in the same render cycle", async () => {
      const replacementClicks: string[] = [];
      submit.checkVisibility = () => {
        // Replace the action just after the first successful visibility check.
        queueMicrotask(() => {
          const clone = submit.cloneNode() as HTMLButtonElement;
          clone.addEventListener("click", () => replacementClicks.push(field.value));
          submit.replaceWith(clone);
        });
        return true;
      };
      await bot.getPrompt(field).setFinal("Saturday");
      await reveal();
      expect(submit.isConnected).toBe(false);
      expect(replacementClicks).toEqual([]);
    });

    it("respects a native form submission that leaves the text unchanged", async () => {
      field.form!.onsubmit = event => {
        event.preventDefault();
        sent.push(field.value);
      };
      await bot.getPrompt(field).setFinal("Saturday");
      await vi.advanceTimersByTimeAsync(30);
      submit.hidden = false;
      submit.removeAttribute("aria-disabled");
      field.form!.requestSubmit(submit);
      await vi.advanceTimersByTimeAsync(350);
      expect(sent).toEqual(["Saturday"]);
    });

    it.each(["replace", "stop"])("guards the action before the first write (%s)", async action => {
      if (action === "stop") submit.setAttribute("aria-label", "Stop generating");
      field.form!.oninput = () => {
        if (action === "replace") {
          const clone = submit.cloneNode() as HTMLButtonElement;
          submit.replaceWith(clone);
          submit = clone;
        }
        submit.setAttribute("aria-label", "Send message");
      };
      await bot.getPrompt(field).setFinal("Saturday");
      await reveal();
      expect(sent).toEqual([]);
    });

    it.each(["hangup", "edit", "toggle", "navigate", "stop", "replace", "expire", "manual"])(
      "does not retry after %s", async action => {
        await bot.getPrompt(field).setFinal("Saturday");
        await vi.advanceTimersByTimeAsync(30);
        if (action === "hangup") EventBus.emit("session:ended");
        if (action === "edit") field.value = "Another draft";
        if (action === "toggle") EventBus.emit("userPreferenceChanged", { autoSubmit: false });
        if (action === "navigate") window.history.pushState(null, "", "/uc/another");
        if (action === "stop") submit.setAttribute("aria-label", "Stop generating");
        if (action === "replace") {
          const clone = submit.cloneNode() as HTMLButtonElement;
          submit.replaceWith(clone);
          submit = clone;
        }
        if (action === "expire") await vi.advanceTimersByTimeAsync(1000);
        if (action === "manual") {
          submit.hidden = false;
          submit.removeAttribute("aria-disabled");
          submit.click();
        }
        await reveal();
        expect(sent).toEqual(action === "manual" ? ["Saturday"] : []);
      },
    );
  });

  it("can finish a turn while focus is outside the composer", async () => {
    markPrompt(field);
    await bot.getPrompt(field).setFinal("Saturday");
    await vi.advanceTimersByTimeAsync(100);
    expect(sent).toEqual(["Saturday "]);
    expect(field.readOnly).toBe(false);
  });

  it.each(["readonly", "disabled", "hidden", "aria-disabled", "aria-hidden"])(
    "does not write or send while the prompt is %s", async attr => {
      markPrompt(field);
      field.setAttribute(attr, "true");
      await bot.getPrompt(field).setFinal("Saturday");
      await vi.advanceTimersByTimeAsync(100);
      expect(field.hasAttribute(attr)).toBe(true);
      expect(field.value).toBe("");
      expect(sent).toEqual([]);
    },
  );

  it("keeps keyboard focus on Hang Up while writing a voice draft and sending it", async () => {
    markPrompt(field);
    const hangUp = document.createElement("button");
    field.form!.append(hangUp);
    hangUp.focus();
    const prompt = bot.getPrompt(field);
    prompt.setDraft("Saturday.");
    expect(document.activeElement).toBe(hangUp);
    await prompt.setFinal("Saturday. At noon.");
    await vi.advanceTimersByTimeAsync(100);
    expect(document.activeElement).toBe(hangUp);
    expect(sent).toEqual(["Saturday. At noon. "]);
  });

  it("does not submit a guest form with another prompt under the same name", () => {
    markPrompt(field);
    field.value = "Saturday";
    submit.hidden = false;
    submit.removeAttribute("aria-disabled");
    field.form!.insertAdjacentHTML("afterbegin", '<textarea name="prompt" hidden>Other draft</textarea>');
    expect(new FormData(field.form!).get("prompt")).toBe("Other draft");
    expect(bot.simulateFormSubmit()).toBe(false);
    expect(sent).toEqual([]);
  });

  it("prevents a raw form POST only when an automatic guest send falls through", () => {
    markPrompt(field);
    captureMessagesPresentAtCallStart();
    field.value = "Saturday";
    submit.hidden = false;
    submit.removeAttribute("aria-disabled");
    document.body.onclick = null;
    // Simulate the native submit default after a click. A binding that did
    // not hydrate leaves the browser to POST the transcript and reload.
    const submitEvent = () => new SubmitEvent("submit", { bubbles: true, cancelable: true, submitter: submit });
    let fellThrough = false;
    submit.addEventListener("click", event => {
      event.preventDefault();
      fellThrough = field.form!.dispatchEvent(submitEvent());
    });
    expect(bot.simulateFormSubmit()).toBe(false);
    expect(callLeftChatGPTThread("/uc/older")).toBe(true);
    expect(fellThrough).toBe(false);
    expect(field.form!.dispatchEvent(submitEvent())).toBe(true);
    expect(field.value).toBe("Saturday");
    field.form!.onsubmit = event => event.stopPropagation();
    expect(bot.simulateFormSubmit()).toBe(false);
    expect(callLeftChatGPTThread("/uc/older")).toBe(true);
    expect(fellThrough).toBe(false);
    expect(field.form!.dispatchEvent(submitEvent())).toBe(true);
    field.form!.onsubmit = null;
    document.body.addEventListener("submit", event => event.stopPropagation(), { once: true });
    expect(bot.simulateFormSubmit()).toBe(false);
    document.body.addEventListener("submit", event => {
      expect(event.defaultPrevented).toBe(false);
      event.preventDefault();
    }, { once: true });
    expect(bot.simulateFormSubmit()).toBe(true);
    expect(callLeftChatGPTThread("/uc/older")).toBe(true);
    field.value = "";
    expect(callLeftChatGPTThread("/uc/assigned")).toBe(false);
    clearMessagesPresentAtCallStart();
  });

  it("leaves a replacement textarea with the same host ID alone", async () => {
    markPrompt(field);
    await bot.getPrompt(field).setFinal("Saturday. At noon.");
    const replacement = field.cloneNode() as HTMLTextAreaElement;
    replacement.value = "Another draft";
    field.replaceWith(replacement);
    markPrompt(replacement);
    await vi.advanceTimersByTimeAsync(100);
    expect(replacement.value).toBe("Another draft");
    expect(sent).toEqual([]);
  });

  it("preserves a user edit between phrases", async () => {
    markPrompt(field);
    field.focus();
    await bot.getPrompt(field).setFinal("Saturday. At noon.");
    field.value = "My correction";
    await vi.advanceTimersByTimeAsync(100);
    expect(field.value).toBe("My correction");
    expect(sent).toEqual([]);
  });

  it.each(["Stop generating", "Send feedback", "hidden", "disabled", "ambiguous", "other form"])(
    "does not send through a reused or unavailable action (%s)", action => {
      markPrompt(field);
      field.value = "Saturday";
      submit.hidden = action === "hidden";
      if (action !== "disabled") submit.removeAttribute("aria-disabled");
      if (action === "ambiguous") submit.after(submit.cloneNode(true));
      if (action === "other form") submit.setAttribute("form", "elsewhere");
      if (action === "Stop generating" || action === "Send feedback") submit.setAttribute("aria-label", action);
      field.form!.insertAdjacentHTML("afterbegin", '<button type="submit" aria-label="Send"></button>');
      expect(bot.simulateFormSubmit()).toBe(false);
      expect(sent).toEqual([]);
    },
  );
});
