import { subscribeFocusLevel } from "../vad/focusLevel";

/** Drive the call ribbon from the same rate-limited loudness meter as Focus. */
export class CallRibbon {
  private stopMeter?: () => void;
  private callButton: HTMLElement | null = null;
  private lastLevel?: number;

  setSpeaking(speaking: boolean) {
    if (!speaking) {
      this.stopMeter?.();
      this.stopMeter = undefined;
      return;
    }
    if (this.stopMeter) return;

    const motion = matchMedia("(prefers-reduced-motion: reduce)");
    let unsubscribe: (() => void) | undefined;
    const stop = () => {
      unsubscribe?.();
      unsubscribe = undefined;
      this.setLevel(0);
    };
    const sync = () => {
      if (motion.matches || document.hidden || document.documentElement.classList.contains("immersive-view")) {
        stop();
      } else {
        unsubscribe ??= subscribeFocusLevel(level => this.setLevel(level));
      }
    };
    const mode = new MutationObserver(sync);
    mode.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });
    this.stopMeter = () => {
      mode.disconnect();
      motion.removeEventListener("change", sync);
      document.removeEventListener("visibilitychange", sync);
      stop();
    };
    motion.addEventListener("change", sync);
    document.addEventListener("visibilitychange", sync);
    sync();
  }

  setLevel(level: number) {
    if (!this.callButton?.isConnected) {
      this.callButton = document.getElementById("saypi-callButton");
      this.lastLevel = undefined;
    }
    if (!this.callButton) return;

    // Avoid writes for small fluctuations or repeated readings.
    const step = Math.round(level * 32) / 32;
    if (step === this.lastLevel) return;
    this.lastLevel = step;
    this.callButton.style.setProperty("--saypi-speech", String(step));
  }
}
