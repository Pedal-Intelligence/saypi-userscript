import { VADStatusIndicator } from "../src/ui/VADStatusIndicator";
import { options } from "preact";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import EventBus from "../src/events/EventBus.js";
import { UniversalDictationModule } from "../src/UniversalDictationModule";

vi.mock("../src/TranscriptionModule", () => ({
  clearPendingTranscriptions: vi.fn(),
  getCurrentSequenceNumber: () => 1,
}));
vi.mock("../src/audio/AudioSegmentPersistence", () => ({ persistAudioSegment: vi.fn() }));
vi.mock("../src/error-management/TranscriptionErrorManager", () => ({ default: {} }));
vi.mock("../src/LoggingModule.js", () => ({
  logStateTransitions: vi.fn(), logger: { debug: vi.fn(), warn: vi.fn(), info: vi.fn() },
}));
vi.mock("../src/i18n", () => ({ default: (key: string) => key }));
vi.mock("../src/chatbots/ChatbotIdentifier", () => ({ ChatbotIdentifier: { isInChatMode: () => false } }));
vi.mock("../src/icons/IconModule", () => {
  const svg = () => document.createElementNS("http://www.w3.org/2000/svg", "svg");
  return { IconModule: { bubbleBw: svg(), bubble: svg } };
});

describe("Dictation session ownership", () => {
  let module: UniversalDictationModule;
  let a: HTMLInputElement;
  let b: HTMLInputElement;
  const toggle = () => (module as any).handleContextMenuDictation();

  beforeEach(() => {
    vi.useFakeTimers();
    // JSDOM has no layout. Give the focused field room for a reachable Stop.
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
      ...document.body.getBoundingClientRect(), width: 240, height: 40, right: 240, bottom: 40,
    });
    document.elementsFromPoint = () => {
      let field = document.activeElement;
      while (field?.shadowRoot?.activeElement) field = field.shadowRoot.activeElement;
      return field ? [field] : [];
    };
    vi.stubGlobal("IntersectionObserver", class { observe() {} disconnect() {} });
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
    vi.stubGlobal("chrome", { runtime: {
      onMessage: { addListener: vi.fn(), removeListener: vi.fn() },
      sendMessage: vi.fn().mockResolvedValue(undefined),
    } });
    document.body.innerHTML = '<input placeholder="A"><input placeholder="B">';
    [a, b] = Array.from(document.querySelectorAll("input"));
    (UniversalDictationModule as any).instance = undefined;
    module = UniversalDictationModule.getInstance();
    module.initialize();
    a.focus();
    toggle();
    expect(module.getCurrentTarget()).toBe(a);
  });

  afterEach(() => {
    module.destroy();
    EventBus.removeAllListeners();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
    document.body.innerHTML = "";
  });

  it.each([
    [false, "dismissNotice"], [true, "dismissNotice"],
    [false, "dictationCopyFullPhrase"], [true, "dictationCopyFullPhrase"],
  ] as const)("keeps the active mic after a late notice (form %s, %s)", async (inForm, action) => {
    if (inForm) {
      toggle();
      const form = document.body.appendChild(document.createElement("form"));
      form.append(a, b);
      await Promise.resolve();
      a.focus();
      toggle();
    }
    EventBus.emit("saypi:callReady");
    b.focus();
    expect(module.getCurrentTarget()).toBe(b);
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    EventBus.emit("dictation:phraseTooLong", { targetElement: a, phrase: "Saturday" });
    const button = Array.from(document.querySelectorAll<HTMLButtonElement>(".saypi-dictation-copy-notice button"))
      .find(button => button.textContent === action)!;
    const original = options.event;
    try {
      button.focus();
      expect(module.getCurrentTarget()).toBe(b);
      options.event = event => ({
        isTrusted: true, button: 0, target: event.target, currentTarget: event.currentTarget,
      });
      button.click();
      await Promise.resolve();
      expect(document.activeElement).toBe(b);
      expect(module.getCurrentTarget()).toBe(b);
      expect(writeText).toHaveBeenCalledTimes(action === "dismissNotice" ? 0 : 1);
    } finally {
      options.event = original;
      window.dispatchEvent(new Event("pagehide"));
    }
  });

  it.each(["order", "focus"])("preserves keyboard %s when a late copy offer joins the status panel", async mode => {
    toggle();
    const form = document.body.appendChild(document.createElement("form"));
    form.append(a, b);
    await Promise.resolve();
    b.focus();
    toggle();
    EventBus.emit("saypi:callReady");
    const status = new VADStatusIndicator();
    try {
      const panel = document.querySelector<HTMLElement>(".saypi-vad-status-indicator")!;
      panel.style.display = "flex";
      EventBus.emit("dictation:phraseTooLong", { targetElement: a, phrase: "Saturday" });
      const copy = document.querySelector<HTMLButtonElement>(".saypi-dictation-copy-notice button")!;
      const close = panel.querySelector("button")!;
      if (mode === "order") {
        expect(copy.compareDocumentPosition(close) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      } else {
        close.focus();
        expect(module.getCurrentTarget()).toBe(b);
        copy.focus();
        expect(module.getCurrentTarget()).toBe(b);
        // Page-owned controls must still end an active form recording.
        const fake = close.cloneNode(true) as HTMLButtonElement;
        panel.append(fake);
        fake.focus();
        expect(module.isDictationActive()).toBe(false);
      }
    } finally {
      status.destroy();
      window.dispatchEvent(new Event("pagehide"));
    }
  });

  it("removes an idle mic from the tab order while leaving an offer for another field", () => {
    EventBus.emit("saypi:callReady");
    EventBus.emit("dictation:phraseTooLong", { targetElement: a, phrase: "Saturday" });
    toggle();
    const [first, second] = document.querySelectorAll<HTMLButtonElement>(".saypi-dictation-button");
    document.querySelector<HTMLButtonElement>(".saypi-dictation-copy-notice button")!.focus();
    b.focus();
    vi.advanceTimersByTime(200);
    expect(first.style.display).toBe("none");
    expect(first.tabIndex).toBe(-1);
    expect(second.style.display).toBe("flex");
    expect(second.tabIndex).toBe(0);
    window.dispatchEvent(new Event("pagehide"));
  });

  it("keeps a wide text box available when its size hint changes", async () => {
    a.size = 1;
    await Promise.resolve();
    expect(module.getCurrentTarget()).toBe(a);
    expect(document.querySelectorAll(".saypi-dictation-button")).toHaveLength(2);
  });

  it("drops a digit field when maxlength changes and restores it without restarting", async () => {
    EventBus.emit("saypi:callReady");
    a.setAttribute("maxlength", "1");
    await Promise.resolve();
    expect(module.isDictationActive()).toBe(false);
    expect(document.querySelectorAll(".saypi-dictation-button")).toHaveLength(1);
    toggle();
    expect(module.isDictationActive()).toBe(false);
    a.removeAttribute("maxlength");
    await Promise.resolve();
    expect(module.isDictationActive()).toBe(false);
    toggle();
    expect(module.getCurrentTarget()).toBe(a);
  });

  it("does not follow a same-form focus change into a one-character component field", async () => {
    const host = document.body.appendChild(document.createElement("section"));
    const field = document.createElement("input");
    field.maxLength = 1;
    host.attachShadow({ mode: "open" }).append(field);
    EventBus.emit("saypi:callReady");
    field.focus();
    expect(module.isDictationActive()).toBe(false);
    field.maxLength = 40;
    await Promise.resolve();
    toggle();
    expect(module.getCurrentTarget()).toBe(field);
  });

  it("follows a same-form field focused before the mutation observer runs", async () => {
    EventBus.emit("saypi:callReady");
    const fresh = document.createElement("textarea");
    a.after(fresh);
    fresh.focus();
    expect(module.getCurrentTarget()).toBe(fresh);
    await Promise.resolve();
    expect(a.placeholder).toBe("A");
    expect(fresh.placeholder).toBe("dictationPlaceholderListening");
    expect(document.querySelectorAll(".saypi-dictation-button")).toHaveLength(3);
  });

  it.each(["starting", "listening"])("releases the mic if its button disappears while %s", async phase => {
    if (phase === "listening") EventBus.emit("saypi:callReady");
    const emit = vi.spyOn(EventBus, "emit");
    const old = document.querySelector(".saypi-dictation-button")!;
    old.remove();
    await Promise.resolve();
    expect(module.isDictationActive()).toBe(false);
    expect(emit).toHaveBeenCalledWith("audio:tearDownRecording");
    expect(a.placeholder).toBe("A");
    a.blur();
    a.focus();
    expect(document.querySelectorAll(".saypi-dictation-button")).toHaveLength(2);
    expect(module.isDictationActive()).toBe(false);
    toggle();
    expect(module.getCurrentTarget()).toBe(a);
  });

  it("does not start from a disconnected button before removal is observed", () => {
    toggle();
    document.querySelector(".saypi-dictation-button")!.remove();
    toggle();
    expect(module.isDictationActive()).toBe(false);
  });

  it("ends dictation when the form becomes inert and allows a deliberate restart", async () => {
    EventBus.emit("saypi:callReady");
    document.body.setAttribute("inert", "");
    await Promise.resolve();
    const active = module.isDictationActive();
    document.body.removeAttribute("inert");
    await Promise.resolve();
    expect(active).toBe(false);
    a.blur();
    a.focus();
    toggle();
    expect(module.getCurrentTarget()).toBe(a);
  });

  it("stops on attempted navigation but stays usable if the user remains", () => {
    EventBus.emit("saypi:callReady");
    const exit = new Event("beforeunload", { cancelable: true });
    exit.preventDefault();
    window.dispatchEvent(exit);
    expect(module.isDictationActive()).toBe(false);
    expect(document.querySelectorAll(".saypi-dictation-button")).toHaveLength(2);
    b.focus();
    toggle();
    expect(module.getCurrentTarget()).toBe(b);
    window.dispatchEvent(new Event("pagehide"));
    expect(module.isDictationActive()).toBe(false);
  });

  it.each(["removed", "inert"])("does not follow a new field after the first field is %s", async change => {
    toggle();
    const form = document.createElement("form");
    document.body.append(form);
    const first = document.createElement("input");
    form.append(first);
    await Promise.resolve();
    first.focus();
    toggle();
    EventBus.emit("saypi:callReady");
    expect(module.getCurrentTarget()).toBe(first);
    if (change === "removed") first.remove();
    else first.setAttribute("inert", "");
    const next = document.createElement("textarea");
    (change === "removed" ? document.body : form).append(next);
    next.focus();
    await Promise.resolve();
    expect(module.isDictationActive()).toBe(false);
  });

  it.each(["disabled", "inert", "hidden"])("stops if the site makes Stop %s", async attribute => {
    EventBus.emit("saypi:callReady");
    const button = document.querySelector(".saypi-dictation-button")!;
    button.setAttribute(attribute, "");
    await Promise.resolve();
    expect(module.isDictationActive()).toBe(false);
    toggle();
    expect(module.isDictationActive()).toBe(false);
    button.removeAttribute(attribute);
    toggle();
    expect(module.getCurrentTarget()).toBe(a);
  });

  it("respects an inert wrapper outside the active component's own shadow root", async () => {
    toggle();
    const host = document.createElement("section");
    const inner = document.createElement("section");
    const field = document.createElement("textarea");
    document.body.append(host);
    host.attachShadow({ mode: "open" }).append(inner);
    inner.attachShadow({ mode: "open" }).append(field);
    field.focus();
    toggle();
    EventBus.emit("saypi:callReady");
    expect(module.getCurrentTarget()).toBe(field);
    inner.setAttribute("inert", "");
    await Promise.resolve();
    expect(module.isDictationActive()).toBe(false);
  });

  it.each(["move", "form attribute"])("keeps a recording in its original form on a %s", async change => {
    toggle();
    const first = document.createElement("form");
    const second = document.createElement("form");
    second.id = "new-form";
    const field = document.createElement("input");
    first.append(field);
    document.body.append(first, second);
    await Promise.resolve();
    field.focus();
    toggle();
    EventBus.emit("saypi:callReady");
    expect(module.getCurrentTarget()).toBe(field);
    if (change === "move") second.append(field);
    else field.setAttribute("form", second.id);
    const next = document.createElement("textarea");
    second.append(next);
    next.focus();
    await Promise.resolve();
    expect(module.isDictationActive()).toBe(false);
  });

  it("stops if a site hides the new field's Stop button with an inline style", async () => {
    EventBus.emit("saypi:callReady");
    b.focus();
    const button = document.querySelectorAll<HTMLElement>(".saypi-dictation-button")[1];
    expect(module.getCurrentTarget()).toBe(b);
    button.style.display = "none";
    await Promise.resolve();
    expect(module.isDictationActive()).toBe(false);
  });

  it("stops if an external form loses the id binding its recording field", async () => {
    toggle();
    const owner = document.createElement("form");
    owner.id = "compose";
    document.body.append(owner);
    a.setAttribute("form", "compose");
    await Promise.resolve();
    toggle();
    EventBus.emit("saypi:callReady");
    expect(module.getCurrentTarget()).toBe(a);
    // Deliver the button mutations from startup before the isolated rename.
    await Promise.resolve();
    owner.id = "submitted";
    await Promise.resolve();
    expect(module.isDictationActive()).toBe(false);
  });

  it("refuses a context menu start while the focused field is invisible", () => {
    toggle();
    const emit = vi.spyOn(EventBus, "emit");
    const visible = vi.fn(() => false);
    a.checkVisibility = visible;
    toggle();
    expect(module.isDictationActive()).toBe(false);
    expect(emit).not.toHaveBeenCalledWith("audio:setupRecording");
    visible.mockReturnValue(true);
    toggle();
    expect(module.getCurrentTarget()).toBe(a);
  });

  it("does not start via the context menu if the Stop control cannot fit", () => {
    toggle();
    const button = document.querySelector<HTMLElement>(".saypi-dictation-button")!;
    button.style.visibility = "hidden";
    const emit = vi.spyOn(EventBus, "emit");
    toggle();
    expect(module.isDictationActive()).toBe(false);
    expect(emit).not.toHaveBeenCalledWith("audio:startRecording");
    button.style.visibility = "visible";
    toggle();
    expect(module.getCurrentTarget()).toBe(a);
  });

  it("ignores an edit to a stopped field during setup in another", () => {
    toggle();
    b.focus();
    toggle();
    expect(module.getCurrentTarget()).toBe(b);
    const emit = vi.spyOn(EventBus, "emit");
    a.value = "Site update";
    a.dispatchEvent(new Event("input", { bubbles: true }));
    expect(emit).not.toHaveBeenCalledWith("audio:tearDownRecording");
    EventBus.emit("saypi:callReady");
    expect(emit).toHaveBeenCalledWith("audio:startRecording");
    expect(b.placeholder).toBe("dictationPlaceholderListening");
  });

  it("stops forwarding events to finished sessions", () => {
    toggle();
    expect(EventBus.listenerCount("saypi:callReady")).toBe(0);
    toggle();
    expect(EventBus.listenerCount("saypi:callReady")).toBe(1);
    module.destroy();
    expect(EventBus.listenerCount("saypi:callReady")).toBe(0);
  });

  it.each(["denial", "timeout"])("retries a startup %s on the first activation during feedback", failure => {
    if (failure === "denial") EventBus.emit("saypi:callFailed");
    else vi.advanceTimersByTime(10000);
    const button = document.querySelector<HTMLButtonElement>(".saypi-dictation-button")!;
    expect(button.getAttribute("aria-label")).toMatch(/retry/i);
    expect(button.title).toBe(button.getAttribute("aria-label"));
    expect(a.placeholder).toBe("dictationPlaceholderError");
    expect(module.isDictationActive()).toBe(false);
    expect(module.getCurrentTarget()).toBeNull();
    expect(chrome.runtime.sendMessage).toHaveBeenLastCalledWith({
      type: "DICTATION_STATE_CHANGED", isDictationActive: false,
    });

    const emit = vi.spyOn(EventBus, "emit");
    button.click(); // An untrusted page click is not a request to retry.
    expect(emit).not.toHaveBeenCalledWith("audio:setupRecording");
    toggle();
    expect(emit).toHaveBeenCalledWith("audio:setupRecording");
    expect(module.getCurrentTarget()).toBe(a);
    EventBus.emit("saypi:callReady");
    vi.advanceTimersByTime(3100);
    expect(emit).not.toHaveBeenCalledWith("audio:tearDownRecording");
    expect(button.getAttribute("aria-label")).toMatch(/Stop dictation/);
    expect(a.placeholder).toBe("dictationPlaceholderListening");
  });

  it("keeps a failed pickup out of the next field and lets it start immediately", () => {
    EventBus.emit("saypi:callFailed");
    const emit = vi.spyOn(EventBus, "emit");
    b.focus();
    expect(a.placeholder).toBe("A");
    expect(b.placeholder).toBe("B");
    expect(emit).not.toHaveBeenCalledWith("audio:setupRecording");
    toggle();
    EventBus.emit("saypi:callReady");
    vi.advanceTimersByTime(3100);
    expect(emit).not.toHaveBeenCalledWith("audio:tearDownRecording");
    expect(module.getCurrentTarget()).toBe(b);
    expect(b.placeholder).toBe("dictationPlaceholderListening");
  });

  it("keeps Stop available during a recoverable error in an ongoing recording", () => {
    EventBus.emit("saypi:callReady");
    EventBus.emit("saypi:transcribedEmpty");
    const button = document.querySelector(".saypi-dictation-button")!;
    expect(button.getAttribute("aria-label")).toMatch(/Stop dictation/);
    expect(a.placeholder).toBe("vadStatusError");
    const emit = vi.spyOn(EventBus, "emit");
    toggle();
    vi.advanceTimersByTime(3100);
    expect(emit).toHaveBeenCalledWith("audio:tearDownRecording");
    expect(emit).not.toHaveBeenCalledWith("audio:setupRecording");
    expect(module.isDictationActive()).toBe(false);
    expect(a.placeholder).toBe("A");
  });

  it("announces the timeout then restores the field and allows a retry", () => {
    vi.advanceTimersByTime(10000);
    const button = document.querySelector(".saypi-dictation-button")!;
    expect(button.getAttribute("aria-label")).toMatch(/error/i);
    expect(a.placeholder).toBe("dictationPlaceholderError");
    vi.advanceTimersByTime(3000);
    expect(module.isDictationActive()).toBe(false);
    expect(a.placeholder).toBe("A");
    expect(button.getAttribute("aria-label")).toBe("Start dictation");
    toggle();
    expect(module.getCurrentTarget()).toBe(a);
  });
});
