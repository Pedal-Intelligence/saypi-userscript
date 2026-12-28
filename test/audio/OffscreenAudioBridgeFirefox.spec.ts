import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { runtime } = vi.hoisted(() => ({
  runtime: { onMessage: { addListener: vi.fn() }, sendMessage: vi.fn(), connect: vi.fn() },
}));
vi.mock("wxt/browser", () => ({ browser: { runtime } }));
vi.mock("../../src/prefs/PreferenceModule", () => ({
  UserPreferenceModule: { getInstance: () => ({
    getCachedQuietMode: () => false, getCachedTtsVolume: () => 100, getCachedTtsPlaybackRate: () => 1,
  }) },
}));

import OffscreenAudioBridge from "../../src/audio/OffscreenAudioBridge.js";
import EventBus from "../../src/events/EventBus.js";
import { ChatbotIdentifier } from "../../src/chatbots/ChatbotIdentifier";
import { getTTSCompatibilityIssue } from "../../src/UserAgentModule";

const UA = {
  firefox: "Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0",
  firefoxAndroid: "Mozilla/5.0 (Android 15; Mobile; rv:140.0) Gecko/140.0 Firefox/140.0",
  safari: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15",
  kiwi: "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36",
  chrome: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36",
};
const as = (browser: keyof typeof UA, host: any) => {
  vi.spyOn(navigator, "userAgent", "get").mockReturnValue(UA[browser]);
  vi.spyOn(ChatbotIdentifier, "identifyChatbot").mockReturnValue(host);
  (OffscreenAudioBridge as any).instance = undefined;
  return new OffscreenAudioBridge() as any;
};
const port = () => {
  const listeners: (() => void)[] = [];
  return { disconnect: vi.fn(), onDisconnect: { addListener: (l: () => void) => listeners.push(l) },
    drop: () => listeners.forEach(l => l()) };
};
const URL_ = "https://api.saypi.ai/speak/1/stream?voice_id=nova";

beforeEach(() => {
  runtime.sendMessage.mockReset().mockResolvedValue({ success: true });
  runtime.connect.mockReset().mockImplementation(port);
});
afterEach(() => {
  window.dispatchEvent(new Event("pagehide")); // drop any port a test left open
  vi.restoreAllMocks();
});

describe("where a reply plays", () => {
  it.each(["firefox", "firefoxAndroid"] as const)("%s plays outside the page on Claude", async browser => {
    expect(await as(browser, "claude").isSupported()).toBe(true);
  });

  it.each(["pi", "chatgpt", "web"])("Firefox keeps the page's own player on %s", async host => {
    const bridge = as("firefox", host);
    expect(await bridge.isSupported()).toBe(false);
    // Still there for features that must work under any site's CSP.
    expect(await bridge.canPlayOutsidePage()).toBe(true);
  });

  it.each(["safari", "kiwi"] as const)("%s still has no player outside the page", async browser => {
    const bridge = as(browser, "claude");
    expect(await bridge.isSupported()).toBe(false);
    expect(await bridge.canPlayOutsidePage()).toBe(false);
  });

  it("Chrome still asks its background about the offscreen API", async () => {
    runtime.sendMessage.mockResolvedValue({ supported: true });
    expect(await as("chrome", "pi").isSupported()).toBe(true);
    expect(runtime.sendMessage).toHaveBeenCalledWith({ type: "CHECK_OFFSCREEN_SUPPORT" });
  });
});

describe("the \"no speech playback here\" notice", () => {
  it("no longer applies to Claude in Firefox", () => {
    as("firefox", "claude");
    expect(getTTSCompatibilityIssue("claude")).toBeNull();
    as("firefoxAndroid", "claude");
    expect(getTTSCompatibilityIssue("claude")).toBeNull();
  });

  it("still applies to Claude in Safari, and nowhere else", () => {
    as("safari", "claude");
    expect(getTTSCompatibilityIssue("claude")).toMatchObject({ hasIssue: true, browserName: "Safari" });
    expect(getTTSCompatibilityIssue("pi")).toBeNull();
  });
});

describe("talking to Firefox's background player", () => {
  it("holds one port open across replies, so the background notices the page leaving", async () => {
    const bridge = as("firefox", "claude");
    expect(await bridge.loadAudio(URL_)).toBe(true);
    await bridge.loadAudio(URL_);

    expect(runtime.connect).toHaveBeenCalledOnce();
    expect(runtime.connect).toHaveBeenCalledWith({ name: "speech-playback" });
    window.dispatchEvent(new Event("pagehide"));
    expect(runtime.connect.mock.results[0].value.disconnect).toHaveBeenCalledOnce();
  });

  it("opens a new port after the page returns from the back/forward cache, no longer speaking", async () => {
    const ended = vi.fn();
    EventBus.on("audio:offscreen:ended", ended);
    const bridge = as("firefox", "claude");
    await bridge.loadAudio(URL_);
    window.dispatchEvent(Object.assign(new Event("pagehide"), { persisted: true }));
    expect(ended).toHaveBeenCalledOnce();

    await bridge.loadAudio(URL_);
    expect(runtime.connect).toHaveBeenCalledTimes(2);
    EventBus.off("audio:offscreen:ended", ended);
  });

  it("stops speaking if the background goes away, and reconnects for the next reply", async () => {
    const ended = vi.fn();
    EventBus.on("audio:offscreen:ended", ended);
    const bridge = as("firefox", "claude");
    await bridge.loadAudio(URL_);
    runtime.connect.mock.results[0].value.drop();
    expect(ended).toHaveBeenCalledOnce();
    expect(ended).toHaveBeenCalledWith({ lost: true });

    await bridge.loadAudio(URL_);
    expect(runtime.connect).toHaveBeenCalledTimes(2);
    EventBus.off("audio:offscreen:ended", ended);
  });

  it("reports a refused load as a failure", async () => {
    runtime.sendMessage.mockResolvedValue({ success: false, error: "Not a Say, Pi speech URL" });
    const failed = vi.fn();
    EventBus.on("error", failed);
    const bridge = as("firefox", "claude");
    await bridge.initialize();
    expect(await bridge.loadAudio("https://evil.example/a.mp3")).toBe(false);
    expect(failed).toHaveBeenCalledOnce();
    EventBus.off("error", failed);
  });

  it("needs no port in Chrome, and takes its acknowledgement as success", async () => {
    runtime.sendMessage.mockImplementation(async (m: any) =>
      m.type === "CHECK_OFFSCREEN_SUPPORT" ? { supported: true } : { status: "audio_message_forwarded" });
    const bridge = as("chrome", "claude");
    await bridge.initialize();
    expect(await bridge.loadAudio(URL_)).toBe(true);
    expect(runtime.connect).not.toHaveBeenCalled();
  });
});
