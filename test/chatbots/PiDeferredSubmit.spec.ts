// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { PiAIChatbot } from "../../src/chatbots/Pi";
import { callLeftPiThread, clearPiCall, startPiCall } from "../../src/chatbots/pi/CallRoute";
import EventBus from "../../src/events/EventBus";
import { UserPreferenceModule } from "../../src/prefs/PreferenceModule";
import { submitErrorHandler } from "../../src/SubmitErrorHandler";

// Keep the real Pi prompt, button listener, preference lookup and restore path.
vi.mock("../../src/dom/MessageElements", () => ({
  AssistantResponse: class {}, MessageControls: class {}, UserMessage: class {},
}));
vi.mock("../../src/tts/VoiceMenu", () => ({ VoiceSelector: class {} }));
vi.mock("../../src/ImmersionService.js", () => ({ ImmersionService: class {} }));
vi.mock("../../src/StateMachineService.js", () => ({ default: {} }));
const restart = vi.hoisted(() => vi.fn());
vi.mock("../../src/audio/AudioControlsModule", () => ({
  default: class { activateAudioInput = restart; activateAudioOutput() {} },
}));
vi.mock("../../src/buttons/CallButton", () => ({ initializeCallButton: vi.fn() }));
vi.mock("../../src/chatbots/ChatbotService", () => ({
  ChatbotService: { getChatbotSync: () => new PiAIChatbot() },
}));

beforeAll(async () => { await import("../../src/ButtonModule"); });

describe("Pi's pending voice submit (#761)", () => {
  const bot = new PiAIChatbot();
  let field: HTMLTextAreaElement;
  let submit: HTMLButtonElement;
  let sent: string[];
  let listeners: number;

  beforeEach(() => {
    vi.useFakeTimers();
    history.replaceState(null, "", "/talk/current");
    document.body.innerHTML = '<textarea id="saypi-prompt"></textarea><button id="saypi-submitButton">Send</button>';
    field = document.querySelector("textarea")!;
    submit = document.querySelector("button")!;
    sent = [];
    submit.addEventListener("click", () => sent.push(field.value));
    listeners = EventBus.listenerCount("session:ended");
  });

  afterEach(() => {
    EventBus.emit("session:ended");
    clearPiCall();
    // vitest.setup supplies a separate JSDOM window. The route watcher uses
    // window.location while the deferred draft guard uses global location.
    window.history.replaceState(null, "", "/");
    vi.useRealTimers();
    vi.restoreAllMocks();
    history.replaceState(null, "", "/");
    document.documentElement.classList.remove("immersive-view");
    document.body.classList.remove("pi");
    document.body.replaceChildren();
  });

  async function settle() {
    await vi.advanceTimersByTimeAsync(100);
    expect(EventBus.listenerCount("session:ended")).toBe(listeners);
  }

  it("does not grant a disabled Send the next Pi thread (#833)", async () => {
    window.history.replaceState(null, "", "/talk");
    startPiCall();
    submit.disabled = true;
    await bot.getPrompt(field).setFinal("Saturday");
    await settle();
    expect(sent).toEqual([]);
    field.value = "";
    window.history.pushState(null, "", "/talk/history");
    expect(callLeftPiThread()).toBe(true);
  });

  it("allows Pi's own React input events and sends once", async () => {
    await bot.getPrompt(field).setFinal("Saturday. At noon.");
    await settle();
    expect(sent).toEqual(["Saturday. At noon. "]);
  });

  it.each(["disabled", "readOnly"] as const)(
    "stops before the next sentence when Pi sets %s", async (lock) => {
      await bot.getPrompt(field).setFinal("Saturday. At noon.");
      expect(field.value).toBe("Saturday.");
      field[lock] = true;
      await settle();
      expect(field.value).toBe("Saturday.");
      expect(sent).toEqual([]);

      field[lock] = false;
      field.value = "";
      await bot.getPrompt(field).setFinal("Sunday");
      await settle();
      expect(sent).toEqual(["Sunday "]);
    }
  );

  it("ends the call instead of waiting for a reply when the draft locks before Send", async () => {
    let hangups = 0;
    const onHangup = () => { hangups++; };
    EventBus.on("saypi:hangup", onHangup);
    try {
      await bot.getPrompt(field).setFinal("Saturday");
      field.readOnly = true;
      await settle();
      expect(sent).toEqual([]);
      expect(hangups).toBe(1);
    } finally {
      EventBus.off("saypi:hangup", onHangup);
    }
  });

  it("respects a read-only input when retrying a voice turn", async () => {
    const input = document.createElement("input");
    input.id = field.id;
    input.readOnly = true;
    field.replaceWith(input);
    await bot.getPrompt(input).setFinal("Saturday");
    await settle();
    expect(input.readOnly).toBe(true);
    expect(input.value).toBe("");
    expect(sent).toEqual([]);
  });

  it("leaves keyboard focus on the handset while Pi types", async () => {
    const call = document.createElement("button");
    document.body.append(call);
    call.focus();
    await bot.getPrompt(field).setFinal("Saturday. At noon.");
    expect(document.activeElement).toBe(call);
    await settle();
    expect(sent).toEqual(["Saturday. At noon. "]);
    expect(document.activeElement).toBe(call);
  });

  it("skips Enter in Focus when Pi disables the fieldset on input", async () => {
    document.body.classList.add("pi");
    document.documentElement.classList.add("immersive-view");
    submit.remove();
    const group = document.createElement("fieldset");
    document.body.append(group);
    group.append(field);
    field.addEventListener("input", () => { group.disabled = true; });
    field.addEventListener("keydown", event => { if (event.key === "Enter") sent.push(field.value); });
    await bot.getPrompt(field).setFinal("Saturday");
    await settle();
    expect(field.value).toBe("Saturday");
    expect(sent).toEqual([]);
  });

  it("does not overwrite an edit between sentences", async () => {
    await bot.getPrompt(field).setFinal("Saturday. At noon.");
    expect(field.value).toBe("Saturday.");
    field.value = "My draft";
    field.dispatchEvent(new InputEvent("input", { bubbles: true }));
    await settle();
    expect(field.value).toBe("My draft");
    expect(sent).toEqual([]);
  });

  it("never submits a value silently restored before the final frame", async () => {
    await bot.getPrompt(field).setFinal("Saturday");
    expect(field.value).toBe("Saturday ");
    field.value = "My draft";
    await settle();
    expect(sent).toEqual([]);
  });

  it("rejects a replacement made synchronously inside Pi's own input event", async () => {
    field.addEventListener("input", () => { field.value = "My draft"; });
    await bot.getPrompt(field).setFinal("Saturday");
    await settle();
    expect(sent).toEqual([]);
    expect(field.value).toBe("My draft");
  });

  it("does not mistake another simulated input for Pi's own event", async () => {
    await bot.getPrompt(field).setFinal("Saturday");
    field.dispatchEvent(Object.assign(new InputEvent("input", { bubbles: true }), { simulated: true }));
    await settle();
    expect(sent).toEqual([]);
  });

  it("cancels the outstanding animation frame immediately on hangup", async () => {
    const request = vi.spyOn(globalThis, "requestAnimationFrame");
    const cancel = vi.spyOn(globalThis, "cancelAnimationFrame");
    await bot.getPrompt(field).setFinal("Saturday. At noon.");
    expect(request).toHaveBeenCalledOnce();
    EventBus.emit("session:ended");
    expect(cancel).toHaveBeenCalledWith(request.mock.results[0].value);
    await settle();
    expect(field.value).toBe("Saturday.");
    expect(sent).toEqual([]);
  });

  it.each(["edit", "hangup", "route change", "manual send"])(
    "stops after %s while reading preferences", async (action) => {
      let resolve!: (value: boolean) => void;
      const waiting = new Promise<boolean>((done) => { resolve = done; });
      const read = vi.spyOn(UserPreferenceModule.getInstance(), "getAutoSubmit").mockReturnValueOnce(waiting);
      await bot.getPrompt(field).setFinal("Saturday");
      await vi.advanceTimersByTimeAsync(100);
      expect(read).toHaveBeenCalled();
      if (action === "edit") field.value = "My draft";
      if (action === "hangup") EventBus.emit("session:ended");
      if (action === "route change") history.replaceState(null, "", "/talk/elsewhere");
      if (action === "manual send") submit.click();
      resolve(true);
      await settle();
      expect(sent).toEqual(action === "manual send" ? ["Saturday "] : []);
    }
  );

  it("does not submit in a replacement input even with the same value", async () => {
    const input = document.createElement("input");
    input.id = field.id;
    field.replaceWith(input);
    await bot.getPrompt(input).setFinal("Saturday");
    input.replaceWith(input.cloneNode());
    await settle();
    expect(sent).toEqual([]);
  });

  it("keeps the Enter fallback in Focus with ordinary auto-send off", async () => {
    document.body.classList.add("pi");
    document.documentElement.classList.add("immersive-view");
    const prefs = UserPreferenceModule.getInstance();
    vi.spyOn(prefs, "getCachedAutoSubmit").mockReturnValue(false);
    vi.spyOn(prefs, "getAutoSubmit").mockResolvedValue(false);
    submit.remove();
    field.addEventListener("keydown", event => { if (event.key === "Enter") sent.push(field.value); });
    await bot.getPrompt(field).setFinal("Saturday");
    await settle();
    expect(sent).toEqual(["Saturday"]);
  });

  it("retries an unchanged legacy draft without restarting audio input (#861)", async () => {
    localStorage.setItem("restorePoint", JSON.stringify({
      prompt: "Retry", audioInputEnabled: true, audioOutputEnabled: false,
      creationTime: new Date().toISOString(),
    }));
    submitErrorHandler.checkForRestorePoint();
    await settle();
    expect(sent).toEqual(["Retry "]);
    expect(restart).not.toHaveBeenCalled();
    expect(localStorage.getItem("restorePoint")).toBeNull();
  });
});
