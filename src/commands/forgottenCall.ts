import type service from "../StateMachineService";
import EventBus from "../events/EventBus";
import { isInCall } from "./callCommands";

type Actor = Pick<typeof service.conversationActor, "getSnapshot" | "send" | "subscribe">;

/** Long enough to think, read a reply or answer the door. */
export const FORGOTTEN_CALL_MS = 10 * 60_000;
const CHECK_EVERY_MS = 15_000;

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
  const heard = () => { lastWords = Date.now(); };

  function check() {
    const state = actor.getSnapshot();
    // The assistant's turn. A long answer is not a quiet call.
    if (state.matches("responding")) return heard();
    if (Date.now() - lastWords >= FORGOTTEN_CALL_MS) actor.send({ type: "saypi:callForgotten" });
  }

  function stop() {
    window.clearInterval(timer);
    timer = undefined;
  }

  const subscription = actor.subscribe(state => {
    if (!isInCall(state) || state.matches("callStarting")) return stop();
    if (state.matches("responding")) heard();
    if (timer !== undefined) return;
    heard();
    timer = window.setInterval(check, CHECK_EVERY_MS);
  });
  EventBus.on("saypi:transcription:completed", heard);
  EventBus.on("saypi:transcription:failed", heard);

  return () => {
    stop();
    subscription.unsubscribe();
    EventBus.off("saypi:transcription:completed", heard);
    EventBus.off("saypi:transcription:failed", heard);
  };
}
