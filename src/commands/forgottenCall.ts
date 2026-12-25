import type service from "../StateMachineService";
import EventBus from "../events/EventBus";
import { isInCall } from "./callCommands";

type Actor = Pick<typeof service.conversationActor, "getSnapshot" | "send" | "subscribe">;

/** Long enough to think, read a reply or answer the door. */
export const FORGOTTEN_CALL_MS = 10 * 60_000;
/** A voice reading a reply gives no sign of life between its start and end. */
export const LONGEST_ANSWER_MS = 30 * 60_000;
const CHECK_EVERY_MS = 15_000;

/** Signs of life, by either side. The assistant's are here one by one because
 * a reply's end can go undetected, and would then hold the call open for good. */
const WORDS = [
  "saypi:transcription:completed", "saypi:transcription:failed",
  "saypi:piWriting", "saypi:tts:text:added", "saypi:tts:text:changed", "saypi:piStoppedWriting",
  "saypi:tts:tool-use:start", "saypi:tts:tool-use:end",
  "saypi:piSpeaking", "saypi:playbackResumed",
];

/**
 * Releases the microphone when a call has been left running (#140).
 *
 * Silence is measured from the last words, by either side. Detected sound isn't
 * enough: a fan or a television can trip the detector all evening, and those
 * uploads come back empty. A failed upload counts, because someone may well be
 * talking to a server that isn't answering.
 *
 * Compares clock times rather than counting ticks. Browsers slow the timers of
 * a hidden tab, and a laptop that slept through the limit should wake up with
 * its microphone off.
 */
export function bindForgottenCallGuard(actor: Actor): () => void {
  let timer: number | undefined;
  let lastWords = 0;
  let answering = false;
  const heard = () => { lastWords = Date.now(); };

  function check() {
    const limit = actor.getSnapshot().matches({ responding: "piSpeaking" }) ? LONGEST_ANSWER_MS : FORGOTTEN_CALL_MS;
    if (Date.now() - lastWords >= limit) actor.send({ type: "saypi:callForgotten" });
  }

  function stop() {
    window.clearInterval(timer);
    timer = undefined;
  }

  const subscription = actor.subscribe(state => {
    if (!isInCall(state) || state.matches("callStarting")) return stop();
    // Whose turn it is counts when it changes. Staying there proves nothing.
    if (state.matches("responding") !== answering) {
      answering = !answering;
      heard();
    }
    if (timer !== undefined) return;
    heard();
    timer = window.setInterval(check, CHECK_EVERY_MS);
  });
  for (const event of WORDS) EventBus.on(event, heard);

  return () => {
    stop();
    subscription.unsubscribe();
    for (const event of WORDS) EventBus.off(event, heard);
  };
}
