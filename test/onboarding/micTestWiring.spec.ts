import { journeyStep } from "../../src/journey/client";
vi.mock("../../src/journey/client", () => ({journeyStep: vi.fn()}));

import { describe, it, expect, vi, beforeEach, onTestFinished } from "vitest";
import {
  micTestOutcomeKey,
  wireMicTest,
  type MicSource,
  type MicTestElements,
} from "../../src/onboarding/micTestWiring";

const translate = (k: string) => `t:${k}`;

function buildEls(): MicTestElements {
  const root = document.createElement("div");
  root.innerHTML = `
    <button id="b"></button>
    <div id="m" hidden><div id="f" style="width:0%"></div></div>
    <p id="s"></p>
  `;
  return {
    button: root.querySelector("#b")!,
    meter: root.querySelector("#m")!,
    fill: root.querySelector("#f")!,
    status: root.querySelector("#s")!,
  };
}

// Controllable scheduler/clock so we can step the meter loop deterministically.
function harness() {
  let pending: (() => void) | null = null;
  let t = 0;
  return {
    schedule: (cb: () => void) => {
      pending = cb;
      return 1;
    },
    cancel: () => {
      pending = null;
    },
    now: () => t,
    advance: (ms: number) => {
      t += ms;
    },
    tick: () => {
      const cb = pending;
      pending = null;
      cb?.();
    },
    get hasPending() {
      return pending !== null;
    },
  };
}

describe("wireMicTest (#437)", () => {
  let els: MicTestElements;
  beforeEach(() => {
    els = buildEls();
  });

  it("only sends fixed guide events, never the meter or a voice win", async () => {
    const h = harness();
    const acquire = vi.fn().mockResolvedValue({readLevel: () => 0.3, release: vi.fn()});
    const dispose = wireMicTest(els, { translate, acquire, ...h, durationMs: 200 });
    vi.mocked(journeyStep).mockClear();
    els.button.click();
    await Promise.resolve();
    await Promise.resolve();
    h.tick();
    h.advance(201);
    h.tick();
    expect(vi.mocked(journeyStep).mock.calls).toEqual([["guide_mic_test"], ["guide_mic_heard"]]);
    dispose();
  });

  it("starts metering on click: shows the meter and drives the fill width", async () => {
    const h = harness();
    const release = vi.fn();
    const acquire = vi.fn().mockResolvedValue({ readLevel: () => 0.4, release });

    wireMicTest(els, { translate, acquire, schedule: h.schedule, cancel: h.cancel, now: h.now, durationMs: 1000 });
    els.button.click();
    await Promise.resolve(); // let acquire resolve
    await Promise.resolve();

    h.tick();
    expect(els.meter.hidden).toBe(false);
    expect(els.fill.style.width).toBe("100%"); // 0.4 rms -> full
    expect(els.button.textContent).toBe("t:onboarding_micTestStop");
    expect(els.status.textContent).toBe("t:onboarding_micTestListening");
  });

  it("auto-stops after the duration and releases the source", async () => {
    const h = harness();
    const release = vi.fn();
    const acquire = vi.fn().mockResolvedValue({ readLevel: () => 0.2, release });

    wireMicTest(els, { translate, acquire, schedule: h.schedule, cancel: h.cancel, now: h.now, durationMs: 500 });
    els.button.click();
    await Promise.resolve();
    await Promise.resolve();

    h.tick(); // t=0
    h.advance(600);
    h.tick(); // detects done

    expect(release).toHaveBeenCalledTimes(1);
    expect(els.meter.hidden).toBe(true);
    expect(els.fill.style.width).toBe("0%");
    expect(els.button.textContent).toBe("t:onboarding_micTestButton");
    expect(els.status.textContent).toBe("t:onboarding_micTestDone");
  });

  it("clicking while running stops early and releases", async () => {
    const h = harness();
    const release = vi.fn();
    const acquire = vi.fn().mockResolvedValue({ readLevel: () => 0.3, release });

    wireMicTest(els, { translate, acquire, schedule: h.schedule, cancel: h.cancel, now: h.now, durationMs: 10000 });
    els.button.click();
    await Promise.resolve();
    await Promise.resolve();
    h.tick();

    els.button.click(); // stop
    expect(release).toHaveBeenCalledTimes(1);
    expect(els.meter.hidden).toBe(true);
  });

  it("shows recovery guidance and re-enables the button when access is denied", async () => {
    const acquire = vi.fn().mockRejectedValue(Object.assign(new Error("no"), { name: "NotAllowedError" }));

    wireMicTest(els, { translate, acquire });
    els.button.click();
    await Promise.resolve();
    await Promise.resolve();

    expect(els.button.disabled).toBe(false);
    expect(els.meter.hidden).toBe(true);
    expect(els.status.textContent).toBe("t:permissions_recoveryDeniedBody");
  });
});

describe("leaving the onboarding microphone test (#917)", () => {
  function setup(acquire: () => Promise<MicSource>) {
    const els = buildEls();
    const h = harness();
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
    const dispose = wireMicTest(els, { translate, acquire, schedule: h.schedule, cancel: h.cancel, now: h.now });
    onTestFinished(() => {
      dispose();
      hidden.mockRestore();
    });
    function setHidden(value: boolean) {
      hidden.mockReturnValue(value);
      document.dispatchEvent(new Event("visibilitychange"));
    }
    return { els, h, hidden, setHidden, dispose };
  }

  it("honors the ten-second limit when a visible window stops painting", async () => {
    vi.useFakeTimers();
    onTestFinished(() => { vi.useRealTimers(); });
    const release = vi.fn();
    const { els, h } = setup(async () => ({ readLevel: () => 0.3, release }));
    els.button.click();
    await Promise.resolve();
    vi.advanceTimersByTime(9_999);
    expect(release).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(release).toHaveBeenCalledOnce();
    expect(h.hasPending).toBe(false);
    expect(els.meter.hidden).toBe(true);
  });

  it("releases the live track without another animation frame and stays stopped on return", async () => {
    const release = vi.fn();
    const acquire = vi.fn(async () => ({ readLevel: () => 0.3, release }));
    const { els, h, setHidden } = setup(acquire);
    els.button.click();
    await Promise.resolve();
    h.tick();
    expect(h.hasPending).toBe(true);

    setHidden(true);
    expect(release).toHaveBeenCalledOnce();
    expect(h.hasPending).toBe(false);
    expect(els.meter.hidden).toBe(true);
    expect(els.button.textContent).toBe("t:onboarding_micTestButton");
    setHidden(false);
    expect(acquire).toHaveBeenCalledOnce();
    els.button.click();
    await Promise.resolve();
    expect(els.meter.hidden).toBe(false);
  });

  it.each(["granted", "denied"])("ignores an old %s request after returning and restarting", async outcome => {
    const oldRelease = vi.fn();
    const newRelease = vi.fn();
    let settle!: () => void;
    const original = new Promise<MicSource>((resolve, reject) => {
      settle = () => outcome === "granted"
        ? resolve({ readLevel: () => 0, release: oldRelease })
        : reject(new DOMException("Denied", "NotAllowedError"));
    });
    const acquire = vi.fn().mockReturnValueOnce(original).mockResolvedValueOnce({ readLevel: () => 0.3, release: newRelease });
    const { els, setHidden } = setup(acquire);
    els.button.click();
    setHidden(true);
    expect(els.button.disabled).toBe(false);
    expect(els.button.hasAttribute("aria-disabled")).toBe(false);
    setHidden(false);
    els.button.click();
    await Promise.resolve();
    settle();
    await Promise.resolve();
    expect(oldRelease).toHaveBeenCalledTimes(outcome === "granted" ? 1 : 0);
    expect(newRelease).not.toHaveBeenCalled();
    expect(els.status.textContent).toBe("t:onboarding_micTestListening");
    els.button.click();
    expect(newRelease).toHaveBeenCalledOnce();
  });

  it.each(["hidden", "hidden before event", "pagehide", "dispose"])("releases permission granted after %s", async event => {
    const release = vi.fn();
    const { els, h, hidden, setHidden, dispose } = setup(async () => ({ readLevel: () => 0.3, release }));
    els.button.click();
    if (event === "hidden") setHidden(true);
    if (event === "hidden before event") hidden.mockReturnValue(true);
    if (event === "pagehide") window.dispatchEvent(new Event("pagehide"));
    if (event === "dispose") dispose();
    await Promise.resolve();
    expect(release).toHaveBeenCalledOnce();
    expect(h.hasPending).toBe(false);
    expect(els.button.disabled).toBe(false);
    expect(els.meter.hidden).toBe(true);
  });
});

describe("the mic test reports what it measured (#615)", () => {
  let els: MicTestElements;
  beforeEach(() => {
    els = buildEls();
  });

  it("claims success only when it actually heard something", () => {
    expect(micTestOutcomeKey({ samples: 12, peakLevel: 0.3 })).toBe(
      "onboarding_micTestDone"
    );
  });

  it("does not call an all-zero source a working microphone", () => {
    expect(micTestOutcomeKey({ samples: 12, peakLevel: 0 })).toBe(
      "onboarding_micTestNoInput"
    );
  });

  it("distinguishes a test that was cancelled before it measured anything", () => {
    expect(micTestOutcomeKey({ samples: 0, peakLevel: 0 })).toBe(
      "onboarding_micTestStopped"
    );
  });

  it("shows the no-input status after a silent run rather than congratulating the user", async () => {
    const h = harness();
    const release = vi.fn();
    const acquire = vi.fn().mockResolvedValue({ readLevel: () => 0, release });

    wireMicTest(els, {
      translate,
      acquire,
      schedule: h.schedule,
      cancel: h.cancel,
      now: h.now,
      durationMs: 500,
    });
    els.button.click();
    await Promise.resolve();
    await Promise.resolve();

    h.tick();
    h.advance(600);
    h.tick();

    expect(els.status.textContent).toBe("t:onboarding_micTestNoInput");
    expect(release).toHaveBeenCalledTimes(1);
    expect(els.button.textContent).toBe("t:onboarding_micTestButton");
  });

  it("says the test was stopped when Stop is pressed before the first frame", async () => {
    const h = harness();
    const release = vi.fn();
    const acquire = vi.fn().mockResolvedValue({ readLevel: () => 0.4, release });

    wireMicTest(els, {
      translate,
      acquire,
      schedule: h.schedule,
      cancel: h.cancel,
      now: h.now,
      durationMs: 10000,
    });
    els.button.click();
    await Promise.resolve();
    await Promise.resolve();

    els.button.click(); // stop, before any frame ran

    expect(els.status.textContent).toBe("t:onboarding_micTestStopped");
    expect(release).toHaveBeenCalledTimes(1);
  });
});
