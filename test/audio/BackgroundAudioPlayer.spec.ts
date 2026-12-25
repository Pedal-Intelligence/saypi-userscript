import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BackgroundAudioPlayer } from "../../src/svc/backgroundAudioPlayer";
import { isSpeechUrl } from "../../src/audio/speechUrl";

const API = "https://api.saypi.ai";
const REPLY = `${API}/speak/5dbec6ff/stream?voice_id=nova&lang=en`;
const SAMPLE = `${API}/voices/nova/sample?v=abc`;

/** Everything the player told a tab, as [tabId, message type]. */
let delivered: [number, string, any][];
let player: BackgroundAudioPlayer;
let play: ReturnType<typeof vi.spyOn>;
let pause: ReturnType<typeof vi.spyOn>;
let load: ReturnType<typeof vi.spyOn>;

const request = (type: string, tabId: number, detail = {}) =>
  player.handle({ type: `AUDIO_${type}_REQUEST`, source: "content-script", ...detail }, tabId);
const element = () => play.mock.contexts.at(-1) as HTMLAudioElement;
const fire = (event: string) => element().dispatchEvent(new Event(event));
const told = () => delivered.map(([tabId, type]) => [tabId, type]);

beforeEach(() => {
  // JSDOM implements no playback.
  const media = (window as any).HTMLMediaElement.prototype as HTMLMediaElement;
  play = vi.spyOn(media, "play").mockResolvedValue(undefined);
  pause = vi.spyOn(media, "pause").mockImplementation(() => {});
  load = vi.spyOn(media, "load").mockImplementation(() => {});
  delivered = [];
  player = new BackgroundAudioPlayer(
    (tabId, message) => delivered.push([tabId, message.type, message.detail]),
    (url): url is string => isSpeechUrl(url, API),
  );
});
afterEach(() => vi.restoreAllMocks());

describe("BackgroundAudioPlayer", () => {
  it("plays a reply at the tab's volume and speed", () => {
    expect(request("LOAD", 1, { url: REPLY, volume: 0.4, playbackRate: 1.3 })).toEqual({ success: true });

    expect(play).toHaveBeenCalledOnce();
    expect(element().src).toBe(REPLY);
    expect(element().volume).toBeCloseTo(0.4);
    expect(element().playbackRate).toBeCloseTo(1.3);
  });

  it("loads without playing when asked to", () => {
    request("LOAD", 1, { url: SAMPLE, autoPlay: false });
    expect(play).not.toHaveBeenCalled();
    expect(load).toHaveBeenCalledOnce();
  });

  it.each([
    "https://evil.example/speak/1/stream",
    `${API}/status`,
    "file:///etc/passwd",
    "blob:https://claude.ai/123",
    undefined,
  ])("refuses to load %s and leaves the current reply playing", url => {
    request("LOAD", 1, { url: REPLY });
    expect(request("LOAD", 2, { url }).success).toBe(false);
    expect(element().src).toBe(REPLY);
    fire("playing");
    expect(delivered.at(-1)?.slice(0, 2)).toEqual([1, "AUDIO_PLAYING"]);
  });

  it("reports each media event to the tab that is speaking, in the offscreen player's format", () => {
    request("LOAD", 7, { url: REPLY });
    delivered.length = 0;
    for (const event of ["loadstart", "loadedmetadata", "playing", "waiting", "pause", "ended", "error"]) fire(event);

    expect(told()).toEqual([
      [7, "AUDIO_LOADSTART"], [7, "AUDIO_LOADEDMETADATA"], [7, "AUDIO_PLAYING"], [7, "AUDIO_WAITING"],
      [7, "AUDIO_PAUSE"], [7, "AUDIO_ENDED"], [7, "AUDIO_ERROR"],
    ]);
    // The output machine reads the source to tell our speech from the host's.
    expect(delivered[0][2]).toHaveProperty("source");
    expect(delivered[1][2]).not.toHaveProperty("source");
  });

  it("tells a tab when another tab takes the player over", () => {
    request("LOAD", 1, { url: REPLY });
    delivered.length = 0;
    request("LOAD", 2, { url: SAMPLE });
    expect(told()).toEqual([[1, "AUDIO_ENDED"]]);
    // It may not have heard its own reply start yet, so say which one ended.
    expect(delivered[0][2].source).toBe(REPLY);
  });

  // A player that holds a source fires `emptied` when given another. One that
  // holds none is silent, and a page last told `ended` would never notice.
  it.each<[string, () => void]>([
    ["took the player over and then closed", () => { request("LOAD", 2, { url: SAMPLE }); player.releaseTab(2); }],
    ["took the player over and then stopped", () => { request("LOAD", 2, { url: SAMPLE }); request("STOP", 2); }],
  ])("starts the first tab afresh after another tab %s", (_, interlude) => {
    request("LOAD", 1, { url: REPLY });
    interlude();
    delivered.length = 0;

    request("LOAD", 1, { url: REPLY });
    fire("loadstart");
    expect(told()).toEqual([[1, "AUDIO_EMPTIED"], [1, "AUDIO_LOADSTART"]]);
  });

  it("starts a page afresh when it returns from the back/forward cache", () => {
    request("LOAD", 1, { url: REPLY });
    player.releaseTab(1);
    delivered.length = 0;
    request("LOAD", 1, { url: REPLY });
    expect(told()).toEqual([[1, "AUDIO_EMPTIED"]]);
  });

  it("ignores controls from a tab that no longer owns playback", () => {
    request("LOAD", 1, { url: REPLY });
    request("LOAD", 2, { url: SAMPLE });
    pause.mockClear();

    for (const type of ["PAUSE", "RESUME", "STOP"]) {
      expect(request(type, 1)).toEqual({ success: true, ignored: true });
    }
    expect(pause).not.toHaveBeenCalled();
    expect(element().src).toBe(SAMPLE);
  });

  it("tells a page at once that there is nothing of its to resume", () => {
    request("LOAD", 1, { url: REPLY });
    request("LOAD", 2, { url: SAMPLE });
    delivered.length = 0;
    request("RESUME", 1);
    request("STOP", 2);
    request("RESUME", 2);
    expect(told()).toEqual([[1, "AUDIO_LOST"], [2, "AUDIO_LOST"]]);
  });

  it("pauses and resumes for the owner", () => {
    request("LOAD", 1, { url: REPLY });
    request("PAUSE", 1);
    expect(pause).toHaveBeenCalledOnce();
    request("RESUME", 1);
    expect(play).toHaveBeenCalledTimes(2);
  });

  it("drops the connection on stop, and has nothing to resume afterwards", () => {
    request("LOAD", 1, { url: REPLY });
    request("STOP", 1);
    expect(element().hasAttribute("src")).toBe(false);
    expect(load).toHaveBeenCalledOnce();

    request("RESUME", 1);
    expect(play).toHaveBeenCalledOnce();
  });

  it("falls silent when the speaking tab goes away, without messaging it", () => {
    request("LOAD", 1, { url: REPLY });
    delivered.length = 0;
    player.releaseTab(1);
    fire("pause");
    fire("emptied");
    expect(element().hasAttribute("src")).toBe(false);
    expect(delivered).toEqual([]);
  });

  it("keeps playing when some other tab goes away", () => {
    request("LOAD", 1, { url: REPLY });
    player.releaseTab(2);
    expect(element().src).toBe(REPLY);
  });

  it("reports an error when Firefox refuses to autoplay, and not when a pause interrupts play()", async () => {
    play.mockRejectedValueOnce(new DOMException("", "AbortError"));
    request("LOAD", 1, { url: REPLY });
    await Promise.resolve();
    await Promise.resolve();
    expect(delivered.map(d => d[1])).not.toContain("AUDIO_ERROR");

    play.mockRejectedValueOnce(new DOMException("", "NotAllowedError"));
    request("LOAD", 1, { url: REPLY });
    await vi.waitFor(() => expect(delivered.map(d => d[1]).at(-1)).toBe("AUDIO_ERROR"));
  });

  it("changes the speed and reports progress for the tab that asked", () => {
    request("LOAD", 1, { url: REPLY, reportProgress: true });
    delivered.length = 0;
    let duration = Infinity;
    Object.defineProperties(element(), {
      currentTime: { configurable: true, get: () => 12 }, duration: { configurable: true, get: () => duration },
    });
    fire("timeupdate");
    expect(delivered).toEqual([[1, "AUDIO_PROGRESS", expect.objectContaining({ currentTime: 12 })]]);
    expect(delivered[0][2]).not.toHaveProperty("duration");

    expect(request("SPEED", 2, { playbackRate: 2 })).toEqual({ success: true, ignored: true });
    expect(element().playbackRate).toBe(1);
    request("SPEED", 1, { playbackRate: 1.6 });
    expect(element().playbackRate).toBeCloseTo(1.6);

    request("LOAD", 2, { url: REPLY });
    expect(delivered.find(([tabId, type]) => tabId === 1 && type === "AUDIO_ENDED")?.[2]).toMatchObject({ displaced: true });
    delivered.length = 0;
    fire("timeupdate");
    expect(delivered, "a reply doesn't report progress").toEqual([]);
  });
});
