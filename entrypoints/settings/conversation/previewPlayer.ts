import type { SpeechSynthesisVoiceRemote as Voice } from "../../../src/tts/SpeechModel";
import { resolveTtsVolume } from "../../../src/tts/quietVolume";
import type { VoiceStudioDeps } from "../tabs/voices/voices-controller";

import greeting from "./audio/greeting.mp3?url";
import introduction from "./audio/introduction.mp3?url";
import reply from "./audio/reply.mp3?url";
import dictate from "./audio/dictate.mp3?url";

// These are fixed recordings. The browser only plays audio and never
// synthesizes speech or sends anything the listener says to a service.
const recordings = { greeting, introduction, reply, dictate };

export function previewPlayer(
  deps: VoiceStudioDeps | null,
  playing: (active: boolean) => void,
  fail: (voice?: Voice) => void,
  createAudio = (url: string) => new Audio(url),
) {
  let token = 0;
  let recording: HTMLAudioElement | undefined;
  let timer: number | undefined;
  let clip = false;

  function stop() {
    token++;
    clearTimeout(timer);
    if (clip) deps?.stopPreview?.();
    clip = false;
    recording?.pause();
    recording = undefined;
    playing(false);
  }

  function play(sample: Voice | keyof typeof recordings, done: () => void) {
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
      if (!deps) return finish(true);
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
    const audio = (recording = createAudio(recordings[sample]));
    audio.volume = gain;
    audio.playbackRate = speed;
    audio.addEventListener("playing", () => {
      if (ticket === token) playing(true);
    });
    audio.addEventListener("ended", () => finish(false));
    audio.addEventListener("error", () => finish(true));
    void audio.play().catch(() => finish(true));
  }

  return { stop, play };
}
