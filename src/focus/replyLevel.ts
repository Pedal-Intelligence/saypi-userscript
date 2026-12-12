import { audioSource, isPiNativeSpeechSource } from "../audio/PiNativeAudioGuard";
import { computeRms, rmsToMeterPercent } from "../onboarding/audioLevel";

// Measure a copy of Pi's native reply, never the element's output path.
// createMediaElementSource would permanently re-route the host player.
// Offscreen voices and browsers without captureStream use turn timing.
export function watchReply() {
  let player: HTMLAudioElement | undefined;
  let copy: MediaStream | undefined;
  let context: AudioContext | undefined;
  let analyser: AnalyserNode | undefined;
  const samples = new Float32Array(1024);

  function release() {
    player = undefined;
    analyser = undefined;
    copy?.getTracks().forEach(track => track.stop());
    copy = undefined;
    void context?.close().catch(() => {});
    context = undefined;
  }

  function attach(audio: HTMLAudioElement) {
    if (audio === player || audio.paused || audio.ended || audio.muted || audio.volume === 0 ||
        !isPiNativeSpeechSource(audioSource(audio))) return;
    const source = audio as HTMLAudioElement & { captureStream?: () => MediaStream };
    if (!source.captureStream) return;
    release();
    try {
      player = audio;
      copy = source.captureStream();
      context = new AudioContext();
      analyser = context.createAnalyser();
      analyser.fftSize = samples.length;
      context.createMediaStreamSource(copy).connect(analyser);
    } catch {
      release();
    }
  }

  function onMedia(event: Event) {
    if (!(event.target instanceof window.HTMLAudioElement)) return;
    if (event.type === "playing") attach(event.target);
    else if (event.target === player) release();
  }
  const events = ["playing", "pause", "ended", "emptied", "error"];
  for (const event of events) document.addEventListener(event, onMedia, true);
  document.querySelectorAll("audio").forEach(attach);
  return {
    read() {
      if (!player || !analyser) return null;
      if (!player.isConnected || player.paused || player.ended) {
        release();
        return null;
      }
      if (context?.state !== "running") return null;
      if (player.muted || !player.volume) return 0;
      analyser.getFloatTimeDomainData(samples);
      return Math.sqrt(rmsToMeterPercent(computeRms(samples)) / 100);
    },
    dispose() {
      for (const event of events) document.removeEventListener(event, onMedia, true);
      release();
    }
  };
}
