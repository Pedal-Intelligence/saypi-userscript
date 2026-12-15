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
    document.elementsFromPoint = () => [];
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
