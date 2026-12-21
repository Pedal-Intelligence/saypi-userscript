import { journeyStep } from "../journey/client";
/**
 * Wires the onboarding "try it yourself" mic-test (#437).
 *
 * Web Audio is hidden behind an injectable `acquire()` that yields a level
 * reader + release fn, so the start/stop/toggle/error logic here is fully
 * unit-testable; the default acquire does getUserMedia + AnalyserNode in a real
 * browser. Reuses the slice-3a mic-error classifier for a friendly denial path.
 */
import { browser } from "wxt/browser";
import { computeRms, isAudible } from "./audioLevel";
import {
  startMicMeter,
  type MicMeterHandle,
  type MicMeterResult,
} from "./micMeter";
import {
  classifyMicError,
  describeMicRecovery,
} from "../permissions/micPermissionRecovery";

export interface MicSource {
  /** Current RMS level (0..1). */
  readLevel: () => number;
  /** Tears down the stream/audio graph. */
  release: () => void;
}

export interface MicTestElements {
  button: HTMLButtonElement;
  meter: HTMLElement;
  fill: HTMLElement;
  status: HTMLElement;
}

export interface MicTestWiringOptions {
  translate: (key: string, substitutions?: string) => string;
  acquire?: () => Promise<MicSource>;
  schedule?: (cb: () => void) => number;
  cancel?: (handle: number) => void;
  now?: () => number;
  durationMs?: number;
}

export async function acquireMicSource(): Promise<MicSource> {
  const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  const Ctx: typeof AudioContext =
    window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
  let context: AudioContext | undefined;
  try {
    const ctx = new Ctx();
    context = ctx;
    const source = ctx.createMediaStreamSource(stream);
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 1024;
    source.connect(analyser);
    const data = new Float32Array(analyser.fftSize);
    return {
      readLevel: () => {
        analyser.getFloatTimeDomainData(data);
        return computeRms(data);
      },
      release: () => {
        try {
          source.disconnect();
        } catch {
          /* ignore */
        }
        stream.getTracks().forEach((t) => t.stop());
        void ctx.close();
      },
    };
  } catch (error) {
    stream.getTracks().forEach(track => track.stop());
    void context?.close();
    throw error;
  }
}

/**
 * The status a finished run earned, from what it measured (#615).
 *
 * The test used to announce "your microphone works!" whenever the meter
 * stopped — including a Stop pressed before the first sample, and a source
 * that read zero throughout. It can only vouch for what it heard, so:
 * nothing measured, nothing heard, and heard-you are three different answers.
 */
export function micTestOutcomeKey(result: MicMeterResult): string {
  if (result.samples === 0) return "onboarding_micTestStopped";
  if (!isAudible(result.peakLevel)) return "onboarding_micTestNoInput";
  return "onboarding_micTestDone";
}

/** Attaches click handling to the mic-test button. Returns a disposer. */
export function wireMicTest(els: MicTestElements, opts: MicTestWiringOptions): () => void {
  const acquire = opts.acquire ?? acquireMicSource;
  const schedule = opts.schedule ?? ((cb) => requestAnimationFrame(cb));
  const cancel = opts.cancel ?? ((h) => cancelAnimationFrame(h));
  const now = opts.now ?? (() => performance.now());
  const durationMs = opts.durationMs ?? 10_000;
  const t = opts.translate;

  let meter: MicMeterHandle | null = null;
  let currentRun: symbol | null = null;

  function reset(statusKey: string): void {
    currentRun = null;
    meter = null;
    els.meter.hidden = true;
    els.fill.style.width = "0%";
    els.button.removeAttribute("aria-disabled");
    els.button.textContent = t("onboarding_micTestButton");
    els.status.textContent = statusKey ? t(statusKey) : "";
  }

  async function start(): Promise<void> {
    journeyStep("guide_mic_test");
    const request = Symbol();
    currentRun = request;
    // Native disabled drops keyboard focus before the user can press Stop.
    // The pending request guard in onClick blocks duplicate activations.
    els.button.setAttribute("aria-disabled", "true");
    els.status.textContent = t("onboarding_micTestRequesting");
    let src: MicSource;
    try {
      src = await acquire();
    } catch (err) {
      if (currentRun !== request) return;
      journeyStep("guide_mic_failed");
      const recovery = describeMicRecovery(classifyMicError((err as DOMException)?.name));
      reset("");
      // Show the recovery guidance instead of a generic failure (#437).
      els.status.textContent = t(recovery.bodyKey);
      return;
    }

    // getUserMedia can resolve after leaving the guide or starting a new test.
    if (currentRun !== request || document.hidden) {
      src.release();
      if (currentRun === request) reset("onboarding_micTestStopped");
      return;
    }
    els.button.removeAttribute("aria-disabled");
    els.button.textContent = t("onboarding_micTestStop");
    els.meter.hidden = false;
    els.status.textContent = t("onboarding_micTestListening");

    // The browser can pause painting even in a nominally visible window.
    const deadline = window.setTimeout(() => {
      if (currentRun === request) stop();
    }, durationMs);
    meter = startMicMeter({
      readLevel: () => src.readLevel(),
      onLevel: (pct) => {
        els.fill.style.width = `${pct}%`;
      },
      onDone: (result) => {
        window.clearTimeout(deadline);
        src.release();
        reset(micTestOutcomeKey(result));
        if (result.samples > 0) journeyStep(isAudible(result.peakLevel) ? "guide_mic_heard" : "guide_mic_silent");
      },
      schedule,
      cancel,
      now,
      durationMs,
    });
  }

  function stop(): void {
    if (meter) meter.stop();
    else if (currentRun) reset("onboarding_micTestStopped");
  }

  function onVisibilityChange(): void {
    // Hidden tabs can suspend the animation frames that time the meter.
    if (document.hidden) stop();
  }

  // An inactive guide can still report visible. Check only our own tab and
  // ignore a delayed response if the user has already started another test.
  function onTabActivated(): void {
    const run = currentRun;
    if (!run) return;
    void browser.tabs.getCurrent().then(tab => {
      if (tab && !tab.active && currentRun === run) stop();
    }).catch(() => { /* Visibility and pagehide still apply during teardown. */ });
  }

  function onClick(): void {
    if (meter) stop();
    else if (!currentRun && !document.hidden) void start();
  }

  els.button.addEventListener("click", onClick);
  document.addEventListener("visibilitychange", onVisibilityChange);
  window.addEventListener("pagehide", stop);
  browser.tabs.onActivated?.addListener(onTabActivated);
  return () => {
    els.button.removeEventListener("click", onClick);
    document.removeEventListener("visibilitychange", onVisibilityChange);
    window.removeEventListener("pagehide", stop);
    browser.tabs.onActivated?.removeListener(onTabActivated);
    stop();
  };
}
