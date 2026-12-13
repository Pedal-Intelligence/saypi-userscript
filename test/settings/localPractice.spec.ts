import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  practice,
  type PracticeState,
} from "../../entrypoints/settings/conversation/practice";

describe("local practice", () => {
  let tick: FrameRequestCallback;
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("requestAnimationFrame", (fn: FrameRequestCallback) => {
      tick = fn;
      return 42;
    });
    vi.stubGlobal("cancelAnimationFrame", vi.fn());
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("releases a microphone granted after leaving the page", async () => {
    const source = { readLevel: vi.fn(), release: vi.fn() };
    const close = practice(500, true, vi.fn(), vi.fn(), async () => source);
    close();
    await Promise.resolve();
    expect(source.release).toHaveBeenCalledOnce();
    expect(source.readLevel).not.toHaveBeenCalled();
  });

  it("times out without playing a reply in a quiet room", async () => {
    const update = vi.fn();
    const reply = vi.fn();
    const release = vi.fn();
    practice(500, true, update, reply, async () => ({
      readLevel: () => 0,
      release,
    }));
    await Promise.resolve();
    tick(100);
    vi.advanceTimersByTime(20000);
    expect(update).toHaveBeenLastCalledWith("quiet");
    expect(release).toHaveBeenCalledOnce();
    expect(reply).not.toHaveBeenCalled();
  });

  it.each([true, false])(
    "waits after speech and respects interruptions (%s)",
    async (interrupt) => {
      let level = 0.1;
      const states: PracticeState[] = [];
      const reply = vi.fn<(done: () => void) => void>();
      const release = vi.fn();
      practice(
        500,
        interrupt,
        (s) => states.push(s),
        reply,
        async () => ({ readLevel: () => level, release }),
      );
      await Promise.resolve();
      tick(10);
      tick(30);
      tick(50);
      level = 0;
      tick(300);
      tick(549);
      expect(states).toEqual([
        "requesting",
        "listening",
        "speaking",
        "waiting",
      ]);
      tick(550);
      expect(reply).toHaveBeenCalledOnce();
      level = 0.1;
      tick(600);
      tick(620);
      tick(640);
      if (interrupt) {
        expect(states.at(-1)).toBe("speaking");
        level = 0;
        tick(900);
        tick(1140);
        expect(reply).toHaveBeenCalledTimes(2);
        reply.mock.calls[0][0]();
        expect(release).not.toHaveBeenCalled();
      }
      reply.mock.calls.at(-1)![0]();
      expect(states.at(-1)).toBe("finished");
      expect(release).toHaveBeenCalledOnce();
    },
  );
});
