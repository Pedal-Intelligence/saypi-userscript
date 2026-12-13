import { isAudible } from "../../../src/onboarding/audioLevel";
import {
  acquireMicSource,
  type MicSource,
} from "../../../src/onboarding/micTestWiring";

export type PracticeState =
  | "requesting"
  | "listening"
  | "speaking"
  | "waiting"
  | "reply"
  | "finished"
  | "quiet"
  | "denied";

// Deliberately local. The meter only returns a level, never audio or text.
// The wait is illustrative: there is no remote model scoring a rehearsal.
export function practice(
  wait: number,
  interrupt: boolean,
  update: (state: PracticeState) => void,
  reply: (done: () => void) => void,
  acquire = acquireMicSource,
) {
  let mic: MicSource | undefined;
  let closed = false;
  let state: PracticeState = "requesting";
  let lastSpeech = 0;
  let frames = 0;
  let frame = 0;
  let replyNumber = 0;
  const set = (next: PracticeState) => {
    if (!closed && state !== next) update((state = next));
  };
  update(state);
  function close() {
    closed = true;
    clearTimeout(deadline);
    cancelAnimationFrame(frame);
    mic?.release();
    mic = undefined;
  }
  function finish() {
    set(lastSpeech ? "finished" : "quiet");
    close();
  }
  const deadline = window.setTimeout(finish, 20000);
  function tick(t: number) {
    if (!mic || closed) return;
    frame = requestAnimationFrame(tick);
    frames = isAudible(mic.readLevel()) ? frames + 1 : 0;
    if (frames >= 3 && (state !== "reply" || interrupt)) {
      lastSpeech = t;
      set("speaking");
    } else if (state === "speaking" && t - lastSpeech > 180) {
      set("waiting");
    } else if (state === "waiting" && t - lastSpeech >= wait) {
      set("reply");
      const current = ++replyNumber;
      reply(() => {
        if (!closed && current === replyNumber && state === "reply") finish();
      });
    }
  }
  void acquire()
    .then((source) => {
      if (closed) return source.release();
      mic = source;
      set("listening");
      frame = requestAnimationFrame(tick);
    })
    .catch(() => {
      set("denied");
      close();
    });
  return close;
}
