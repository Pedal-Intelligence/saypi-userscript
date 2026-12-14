import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OffscreenVADClient } from "../../src/vad/OffscreenVADClient";

vi.mock("../../src/LoggingModule", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("../../src/i18n", () => ({ default: (key: string) => key }));
vi.mock("../../src/offscreen/media_coordinator", () => ({
  sanitizeMessageForLogs: (message: unknown) => message,
}));
vi.mock("../../src/prefs/PreferenceModule", () => ({
  UserPreferenceModule: { getInstance: () => ({ getCachedVadStatusIndicatorEnabled: () => true }) },
}));

describe("VAD feedback between phrases (#711)", () => {
  let receive: (message: object) => void;
  let disconnect: () => void;
  let client: OffscreenVADClient;
  let indicator: HTMLElement;
  const send = (type: string) =>
    receive({ origin: "offscreen-document", type, duration: 840, payload: { success: true } });

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("chrome", {
      runtime: {
        connect: () => ({
          onMessage: { addListener: (listener: typeof receive) => { receive = listener; } },
          onDisconnect: { addListener: (listener: () => void) => { disconnect = listener; } },
          disconnect: vi.fn(),
          postMessage: vi.fn(),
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
      send(type);
      vi.advanceTimersByTime(116);
      send("VAD_SPEECH_START");
      vi.advanceTimersByTime(8000);
      expect(indicator.textContent).toContain("vadStatusListening");
      expect(indicator.style.display).toBe("flex");
    },
  );

  it("uses the full delay of the latest phrase, then returns to Ready", () => {
    send("VAD_MISFIRE");
    vi.advanceTimersByTime(900);
    send("VAD_SPEECH_END");
    vi.advanceTimersByTime(1499);
    expect(indicator.textContent).toContain("vadStatusProcessing");
    vi.advanceTimersByTime(1);
    expect(indicator.textContent).toContain("vadDetailWaitingForSpeech");
  });

  it("does not clear an error or announce a stopped mic as waiting", () => {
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
