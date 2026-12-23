import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { browser } from "wxt/browser";
import { offscreenManager } from "../../src/offscreen/offscreen_manager";

const event = <T>() => {
  const listeners = new Set<(value: T) => void>();
  return {
    addListener: (listener: (value: T) => void) => listeners.add(listener),
    removeListener: (listener: (value: T) => void) => listeners.delete(listener),
    send: (value: T) => listeners.forEach(fn => fn(value)),
  };
};

function port(id?: number) {
  const instance = {
    sender: id ? {tab: {id}} : {url: chrome.runtime.getURL("offscreen.html")},
    name: id ? "vad-content-script-connection" : "vad-owner",
    onMessage: event<object>(),
    onDisconnect: event<void>(),
    disconnect: vi.fn(),
    postMessage: vi.fn(),
  };
  offscreenManager.registerContentScriptConnection(instance as any);
  return instance;
}

beforeEach(() => {
  (browser as any).offscreen = { hasDocument: vi.fn().mockResolvedValue(true) };
  vi.spyOn(browser.runtime, "sendMessage").mockResolvedValue(undefined);
});

afterEach(() => {
  (offscreenManager as any).portMap.clear();
  delete (browser as any).offscreen;
  vi.restoreAllMocks();
});

it("ties the offscreen mic to its actual tab even while another tab keeps its port open", async () => {
  const owner = port(1);
  port(2);
  owner.onMessage.send({ type: "VAD_INITIALIZE_REQUEST" });
  await vi.waitFor(() => expect(browser.runtime.sendMessage).toHaveBeenCalledOnce());
  const { ownerId } = vi.mocked(browser.runtime.sendMessage).mock.calls[0][0] as unknown as { ownerId: string };
  expect(ownerId).toBeTruthy();
  const lease = port();
  lease.onMessage.send({ tabId: 1, ownerId });
  expect(lease.postMessage).toHaveBeenCalledWith({ active: true });
  const unrelated = port();
  unrelated.onMessage.send({ tabId: 2, ownerId });
  expect(unrelated.disconnect).toHaveBeenCalledOnce();
  owner.onDisconnect.send();
  expect(lease.disconnect).toHaveBeenCalledOnce();
  expect(offscreenManager.getConnectedTabCount()).toBe(1);
});

it("an old disconnect cannot evict the replacement port in the same tab", async () => {
  const previous = port(1);
  port(2);
  const current = port(1);
  previous.onDisconnect.send();
  offscreenManager.forwardMessageToContentScript(1, {type:"VAD_MISFIRE"});
  expect(current.postMessage).toHaveBeenCalledOnce();
});

it("never forwards in-flight audio to a replacement document in the same tab", async () => {
  const previous = port(1);
  previous.onMessage.send({ type: "VAD_START_REQUEST", messageId: "first" });
  await vi.waitFor(() => expect(browser.runtime.sendMessage).toHaveBeenCalledOnce());
  const { ownerId } = vi.mocked(browser.runtime.sendMessage).mock.calls[0][0] as unknown as { ownerId: string };
  const speech = { type: "VAD_SPEECH_END", requestMessageId: "first", ownerId, audioData: [0.2] };
  offscreenManager.forwardMessageToContentScript(1, speech);
  expect(previous.postMessage).toHaveBeenCalledWith(speech);
  const current = port(1);
  offscreenManager.forwardMessageToContentScript(1, speech);
  expect(current.postMessage).not.toHaveBeenCalled();
});
