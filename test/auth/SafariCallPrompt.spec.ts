import { afterEach, describe, expect, it, vi } from "vitest";

const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

async function setup(safari = true) {
  vi.resetModules();
  const tracker = {
    initialize: vi.fn(),
    getStats: () => ({ promptsDismissed: 0 }),
    hasPromptCooldownPassed: vi.fn(() => true),
    recordPromptShown: vi.fn(),
    cleanup: vi.fn(),
  };
  vi.doMock("../../src/auth/UsageTracker", () => ({ getUsageTracker: () => tracker }));
  vi.doMock("../../src/UserAgentModule", () => ({ isSafari: () => safari }));
  vi.doMock("../../src/LoggingModule", () => ({ logger: { debug: vi.fn() } }));
  const onMessage = { addListener: vi.fn(), removeListener: vi.fn() };
  const sendMessage = vi.fn().mockResolvedValue({ isAuthenticated: false });
  vi.stubGlobal("browser", { runtime: { onMessage, sendMessage } });
  const { default: bus } = await import("../../src/events/EventBus");
  const { getAuthPromptController } = await import("../../src/auth/AuthPromptController");
  const controller = getAuthPromptController();
  await controller.initialize();
  const show = vi.fn();
  bus.on("saypi:authPrompt:show", show);
  const usage = async (transcriptionCount: number) => {
    bus.emit("saypi:usage:updated", { transcriptionCount, firstUseDate: 1 });
    await settle();
  };
  bus.emit("session:started");
  return { bus, controller, tracker, show, usage, sendMessage, onMessage };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.doUnmock("../../src/auth/UsageTracker");
  vi.doUnmock("../../src/UserAgentModule");
  vi.doUnmock("../../src/LoggingModule");
});

describe("Safari optional sign-in prompts during hands-free calls", () => {
  it("keeps End reachable and records only the latest threshold once after hang-up", async () => {
    const { bus, tracker, show, usage } = await setup();
    await usage(10);
    await usage(20);
    expect(show).not.toHaveBeenCalled();
    expect(tracker.recordPromptShown).not.toHaveBeenCalled();

    bus.emit("session:ended");
    bus.emit("session:ended");
    await settle();
    expect(show).toHaveBeenCalledTimes(1);
    expect(show).toHaveBeenCalledWith({ level: "modal", transcriptionCount: 20, dismissedCount: 0 });
    expect(tracker.recordPromptShown).toHaveBeenCalledExactlyOnceWith("modal");
  });

  it("uses the last interaction when End is tapped in the same tick", async () => {
    const { bus, show, usage } = await setup();
    await usage(19);
    bus.emit("saypi:usage:updated", { transcriptionCount: 20, firstUseDate: 1 });
    bus.emit("session:ended");
    await settle();
    expect(show).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ level: "modal", transcriptionCount: 20 }));
  });

  it.each(["sign-in", "cooldown"])("rechecks %s after hang-up", async (change) => {
    const { bus, sendMessage, tracker, show, usage } = await setup();
    await usage(10);
    if (change === "sign-in") sendMessage.mockResolvedValue({ isAuthenticated: true });
    else tracker.hasPromptCooldownPassed.mockReturnValue(false);
    bus.emit("session:ended");
    await settle();
    expect(show).not.toHaveBeenCalled();
    expect(tracker.recordPromptShown).not.toHaveBeenCalled();
  });

  it.each(["restart", "cleanup", "sign-in"])("handles %s during the deferred auth check", async (action) => {
    const { bus, controller, sendMessage, onMessage, show, usage } = await setup();
    await usage(10);
    let resolve!: (value: { isAuthenticated: boolean }) => void;
    sendMessage.mockImplementationOnce(() => new Promise((done) => { resolve = done; }));
    bus.emit("session:ended");
    expect(resolve).toBeDefined();
    if (action === "restart") bus.emit("session:started");
    if (action === "cleanup") controller.cleanup();
    if (action === "sign-in") onMessage.addListener.mock.calls[0][0]({ type: "AUTH_STATUS_CHANGED", isAuthenticated: true });
    resolve({ isAuthenticated: false });
    await settle();
    expect(show).not.toHaveBeenCalled();

    bus.emit("session:ended");
    await settle();
    if (action === "restart") expect(show).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ level: "soft-modal" }));
    else expect(show).not.toHaveBeenCalled();
  });

  it.each(["ready", "aborted"])("keeps a quick Pi redial clear until startup is %s", async (outcome) => {
    const { bus, show, usage } = await setup();
    await usage(20);
    bus.emit("session:ended");
    // Accepted pickup before the after-call status request resolves.
    bus.emit("audio:preparePiReply");
    bus.emit("audio:setupRecording");
    await settle();
    expect(show).not.toHaveBeenCalled();

    if (outcome === "ready") {
      bus.emit("session:started");
      bus.emit("audio:stopRecording");
      await settle();
      expect(show).not.toHaveBeenCalled();
      bus.emit("session:ended");
    } else {
      // Cancel, failed start, timeout and leaving the thread all stop recording
      // without emitting session:ended.
      bus.emit("audio:stopRecording");
    }
    await settle();
    expect(show).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ level: "modal" }));
  });

  it("clears pending prompts and listeners on teardown", async () => {
    const { bus, controller, show, usage } = await setup();
    await usage(10);
    controller.cleanup();
    expect(bus.listenerCount("audio:preparePiReply")).toBe(0);
    expect(bus.listenerCount("audio:stopRecording")).toBe(0);
    expect(bus.listenerCount("session:started")).toBe(0);
    expect(bus.listenerCount("session:ended")).toBe(0);
    await controller.initialize();
    bus.emit("session:ended");
    await settle();
    expect(show).not.toHaveBeenCalled();
  });

  it("keeps the first optional reminder clear of the call and Focus status", async () => {
    const { bus, show, usage } = await setup();
    await usage(5);
    expect(show).not.toHaveBeenCalled();
    bus.emit("session:ended");
    await settle();
    expect(show).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ level: "toast" }));
  });

  it("keeps forced prompts immediate", async () => {
    const { controller, show } = await setup();
    await controller.forceShowPrompt("modal");
    expect(show).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ level: "modal" }));
  });

  it("keeps other browsers' first reminder immediate", async () => {
    const { show, usage } = await setup(false);
    await usage(5);
    expect(show).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ level: "toast" }));
  });

  it("does not change other browsers' in-call behavior", async () => {
    const { show, usage } = await setup(false);
    await usage(10);
    expect(show).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ level: "soft-modal" }));
  });
});
