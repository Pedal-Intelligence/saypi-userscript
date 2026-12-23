import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChatbotIdentifier } from "../../src/chatbots/ChatbotIdentifier";
import { VADStatusIndicator } from "../../src/ui/VADStatusIndicator";
import { OffscreenVADClient } from "../../src/vad/OffscreenVADClient";

vi.mock("../../src/LoggingModule", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("../../src/i18n", () => ({ default: (key: string) => key }));
vi.mock("../../src/offscreen/media_coordinator", () => ({
  sanitizeMessageForLogs: (message: unknown) => message,
}));
vi.mock("../../src/prefs/PreferenceModule", () => ({
  UserPreferenceModule: { getInstance: () => ({
    getCachedVadStatusIndicatorEnabled: () => true,
    setVadStatusIndicatorEnabled: vi.fn(),
  }) },
}));

describe("VAD feedback between phrases (#711)", () => {
  let receive: (message: object) => void;
  let requestMessageId: string;
  let disconnect: () => void;
  let client: OffscreenVADClient;
  let indicator: HTMLElement;
  const send = (type: string) => {
    receive({ origin: "offscreen-document", type, requestMessageId, duration: 840, payload: { success: true } });
  };
  function startListening() {
    void client.start();
    send("OFFSCREEN_VAD_START_REQUEST_RESPONSE");
  }

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("chrome", {
      runtime: {
        connect: () => ({
          onMessage: { addListener: (listener: typeof receive) => { receive = listener; } },
          onDisconnect: { addListener: (listener: () => void) => { disconnect = listener; } },
          disconnect: vi.fn(),
          postMessage: ({ messageId }: {messageId: string}) => { requestMessageId = messageId; },
        }),
      },
    });
    client = new OffscreenVADClient();
    indicator = document.querySelector(".saypi-vad-status-indicator")!;
  });

  afterEach(() => {
    indicator.remove();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it.each(["VAD_SPEECH_END", "VAD_MISFIRE", "OFFSCREEN_VAD_STOP_REQUEST_RESPONSE"])(
    "does not replace new speech after %s",
    (type) => {
      startListening();
      send(type);
      vi.advanceTimersByTime(116);
      send("VAD_SPEECH_START");
      vi.advanceTimersByTime(8000);
      expect(indicator.textContent).toContain("vadStatusListening");
      expect(indicator.style.display).toBe("flex");
    },
  );

  it("uses the full delay of the latest phrase, then returns to Ready", () => {
    startListening();
    send("VAD_MISFIRE");
    vi.advanceTimersByTime(900);
    send("VAD_SPEECH_END");
    vi.advanceTimersByTime(1499);
    expect(indicator.textContent).toContain("vadStatusProcessing");
    vi.advanceTimersByTime(1);
    expect(indicator.textContent).toContain("vadDetailWaitingForSpeech");
  });

  it("does not clear an error or announce a stopped mic as waiting", () => {
    startListening();
    send("VAD_SPEECH_END");
    send("VAD_ERROR");
    vi.advanceTimersByTime(2500);
    expect(indicator.textContent).toContain("vadStatusError");
    send("OFFSCREEN_VAD_STOP_REQUEST_RESPONSE");
    vi.advanceTimersByTime(2500);
    expect(indicator.style.display).toBe("none");
  });

  it("does not leave an error when shutting down an already disconnected client", () => {
    disconnect();
    client.destroy();
    vi.advanceTimersByTime(3000);
    expect(indicator.style.display).toBe("none");
  });

  it("keeps a restarted call visible past the previous shutdown", async () => {
    client.destroy();
    const previous = receive;
    const init = client.initialize();
    expect(receive).not.toBe(previous);
    send("OFFSCREEN_VAD_INITIALIZE_REQUEST_RESPONSE");
    await init;
    const start = client.start();
    send("OFFSCREEN_VAD_START_REQUEST_RESPONSE");
    await start;
    send("VAD_SPEECH_START");
    vi.advanceTimersByTime(3000);
    expect(indicator.style.display).toBe("flex");
    client.destroy();
  });
});

describe("Speech status placement (#784)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("reattaches a detached universal panel when the host replaces its content", () => {
    vi.spyOn(ChatbotIdentifier, "isInChatMode").mockReturnValue(false);
    const status = new VADStatusIndicator();
    try {
      const panel = document.querySelector<HTMLElement>(".saypi-vad-status-indicator")!;
      panel.parentElement!.remove();
      status.updateStatus("Listening");
      expect(panel.isConnected).toBe(true);
    } finally {
      status.destroy();
    }
  });

  it.each([
    ["chatgpt", true, "top"],
    ["chatgpt", false, "bottom"],
    ["pi", true, "bottom"],
    ["claude", true, "bottom"],
    ["web", false, "bottom"],
  ] as const)("keeps %s status in chat mode %s at the %s", (host, inChat, edge) => {
    vi.useFakeTimers();
    vi.spyOn(ChatbotIdentifier, "identifyChatbot").mockReturnValue(host);
    vi.spyOn(ChatbotIdentifier, "isInChatMode").mockReturnValue(inChat);
    const status = new VADStatusIndicator();
    try {
      status.updateStatus("Listening", "Speech detected");
      vi.advanceTimersByTime(350);
      const panel = document.querySelector<HTMLElement>(".saypi-vad-status-indicator")!;
      expect(panel.style[edge]).not.toBe("");
      expect(panel.style[edge === "top" ? "bottom" : "top"]).toBe("");
      expect(panel.style.pointerEvents).not.toBe("none");
      status.updateStatus("Stopped", "Microphone released", "hide");
      panel.querySelector<HTMLButtonElement>('button[aria-label="Close VAD Status"]')!.click();
      vi.advanceTimersByTime(350);
      expect(panel.style.display).toBe("none");
    } finally {
      status.destroy();
    }
  });
});
