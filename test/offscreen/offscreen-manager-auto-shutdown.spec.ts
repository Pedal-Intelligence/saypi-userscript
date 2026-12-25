import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { browser } from "wxt/browser";
import { offscreenManager } from "../../src/offscreen/offscreen_manager";

// Reproduces the silent-speech-loss bug: when the offscreen document is closed by
// the 30s idle auto-shutdown (OFFSCREEN_AUTO_SHUTDOWN), the content-script <-> SW
// VAD ports are still alive — but closeOffscreenDocument() used to clear them, so
// the next utterance's VAD_SPEECH_END could no longer be routed to the tab.

function makePort(tabId: number): any {
  return {
    name: "vad-content-script-connection",
    sender: { tab: { id: tabId, title: "Pi" } },
    onMessage: { addListener: vi.fn() },
    onDisconnect: { addListener: vi.fn() },
    postMessage: vi.fn(),
    disconnect: vi.fn(),
  };
}

describe("OffscreenManager — auto-shutdown vs. live content-script ports", () => {
  beforeEach(() => {
    // offscreenManager is a module-level singleton; reset its internal state so each
    // test is hermetic (no reliance on distinct tab IDs or test ordering).
    (offscreenManager as any).portMap.clear();
    (offscreenManager as any).lastVadEventByTab.clear();

    // The shared wxt/browser mock has no offscreen API; provide one that reports a
    // document exists and closes cleanly (the auto-shutdown path).
    (browser as any).offscreen = {
      hasDocument: vi.fn().mockResolvedValue(true),
      closeDocument: vi.fn().mockResolvedValue(undefined),
      createDocument: vi.fn().mockResolvedValue(undefined),
      Reason: { USER_MEDIA: "USER_MEDIA", AUDIO_PLAYBACK: "AUDIO_PLAYBACK" },
    };
  });

  afterEach(() => {
    delete (browser as any).offscreen;
  });

  it("keeps a live content-script port when the offscreen document is auto-shut-down", async () => {
    const port = makePort(42);
    offscreenManager.registerContentScriptConnection(port);

    // Simulate the idle auto-shutdown (closes the offscreen doc, NOT the tab/port).
    await offscreenManager.closeOffscreenDocument();

    // The next utterance's VAD result must still reach the content script.
    offscreenManager.forwardMessageToContentScript(42, {
      type: "VAD_SPEECH_END",
      duration: 100,
    });

    expect(port.postMessage).toHaveBeenCalled();
  });

  it("still drops the port when the content script genuinely disconnects", () => {
    const port = makePort(43);
    offscreenManager.registerContentScriptConnection(port);

    // Invoke the real per-tab onDisconnect handler (the legitimate eviction path).
    const onDisconnect = port.onDisconnect.addListener.mock.calls[0][0];
    onDisconnect();

    offscreenManager.forwardMessageToContentScript(43, {
      type: "VAD_SPEECH_END",
      duration: 100,
    });

    expect(port.postMessage).not.toHaveBeenCalled();
  });
});

describe("OffscreenManager — a page that is still listening", () => {
  const before = { tabs: (browser as any).tabs, sendMessage: browser.runtime.sendMessage };
  let answer: () => Promise<unknown>;
  let closeDocument: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.useFakeTimers();
    (offscreenManager as any).portMap.clear();
    closeDocument = vi.fn(async () => {});
    (browser as any).offscreen = { hasDocument: async () => true, closeDocument };
    (browser as any).tabs = { get: async (id: number) => {
      if (id === 99) throw new Error("No tab with id: 99.");
      return { id, discarded: id === 98 };
    } };
    browser.runtime.sendMessage = vi.fn(async (message: any) => {
      expect(message.type).toBe("PLAYBACK_OWNER_REQUEST");
      return answer();
    }) as any;
  });
  afterEach(() => {
    vi.useRealTimers();
    delete (browser as any).offscreen;
    (browser as any).tabs = before.tabs;
    browser.runtime.sendMessage = before.sendMessage;
  });

  /** The last page that this worker knows of disconnects. */
  async function lastPageLeaves(tabId: number) {
    const port = makePort(tabId);
    offscreenManager.registerContentScriptConnection(port);
    port.onDisconnect.addListener.mock.calls[0][0]();
    await vi.advanceTimersByTimeAsync(0);
  }

  // A restarted worker has never met the page that is listening.
  it.each([
    ["another tab is listening", { tabId: 7, standalone: true }, false],
    ["another tab hears a reply", { tabId: 7, standalone: false }, false],
    ["the same tab is listening, and only gave up its microphone", { tabId: 42, standalone: true }, false],
    ["the leaving tab heard a reply", { tabId: 42, standalone: false }, true],
    ["nothing is loaded", null, true],
    ["the listening tab is closed", { tabId: 99, standalone: true }, true],
    ["the listening tab was discarded", { tabId: 98, standalone: true }, true],
  ])("when %s", async (_, owner, closes) => {
    answer = async () => owner;
    await lastPageLeaves(42);
    expect(closeDocument).toHaveBeenCalledTimes(closes ? 1 : 0);
  });

  it("closes a document that doesn't answer", async () => {
    answer = () => new Promise(() => {});
    await lastPageLeaves(42);
    expect(closeDocument).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1000);
    expect(closeDocument).toHaveBeenCalledOnce();
  });

  it("stays if a page connects while it asks", async () => {
    let reply!: (value: null) => void;
    answer = () => new Promise(resolve => { reply = resolve; });
    await lastPageLeaves(42);
    offscreenManager.registerContentScriptConnection(makePort(43));
    reply(null);
    await vi.advanceTimersByTimeAsync(0);
    expect(closeDocument).not.toHaveBeenCalled();
  });

  it("ignores an idle document's request to close if speech has started since", async () => {
    answer = async () => ({ tabId: 7, standalone: true });
    await offscreenManager.closeUnlessListening();
    expect(closeDocument).not.toHaveBeenCalled();
    answer = async () => null;
    offscreenManager.registerContentScriptConnection(makePort(43));
    await offscreenManager.closeUnlessListening();
    expect(closeDocument).toHaveBeenCalledOnce();
  });
});
