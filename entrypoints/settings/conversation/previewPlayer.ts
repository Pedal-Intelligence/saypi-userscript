import type { SpeechSynthesisVoiceRemote as Voice } from "../../../src/tts/SpeechModel";
import { resolveTtsVolume } from "../../../src/tts/quietVolume";
import type { VoiceStudioDeps } from "../tabs/voices/voices-controller";

// Only play a catalog clip or a fixed device example. Never synthesize user
// speech. Each operation owns its callbacks until stopped or superseded.
export function previewPlayer(
  deps: VoiceStudioDeps,
  playing: (active: boolean) => void,
  fail: (voice?: Voice) => void,
) {
  let token = 0;
  let utterance: SpeechSynthesisUtterance | undefined;
  let timer: number | undefined;
  let clip = false;

  function stop() {
    token++;
    clearTimeout(timer);
    if (clip) deps.stopPreview?.();
    clip = false;
    if (utterance) window.speechSynthesis?.cancel();
    utterance = undefined;
    playing(false);
  }

  function play(sample: Voice | string, done: () => void) {
    stop();
    const ticket = token;
    const finish = (error: boolean) => {
      if (ticket !== token) return;
      stop();
      if (error) fail(typeof sample === "string" ? undefined : sample);
      done();
    };
    timer = window.setTimeout(() => finish(true), 12000);
    const input = (id: string) =>
      document.querySelector<HTMLInputElement>("#" + id);
    const gain = resolveTtsVolume({
      volume: input("tts-volume")?.value,
      quietMode: input("quiet-mode")?.checked,
    });
    const speed = Number(input("tts-playback-rate")?.value) || 1;
    if (typeof sample !== "string") {
      clip = true;
      deps.playPreview(
        sample,
        (state) => {
          if (ticket !== token) return;
          playing(Boolean(state.playingVoiceId));
          if (!state.running) finish(Boolean(state.error));
        },
        gain,
        speed,
      );
      return;
    }
    if (!window.speechSynthesis) return finish(true);
    utterance = new SpeechSynthesisUtterance(sample);
    utterance.lang = "en";
    utterance.volume = gain;
    utterance.rate = speed;
    utterance.onstart = () => {
      if (ticket === token) playing(true);
    };
    utterance.onend = () => finish(false);
    utterance.onerror = () => finish(true);
    window.speechSynthesis.speak(utterance);
  }

  return { stop, play };
}
