import type service from "../StateMachineService";

export type ConversationSnapshot = Pick<ReturnType<typeof service.conversationActor.getSnapshot>, "matches">;

export function phaseFor(state: ConversationSnapshot) {
  // Speaking and converting are parallel states. Prefer the live utterance.
  if (state.matches({ listening: { recording: "userSpeaking" } })) return "user";
  if (state.matches({ responding: { piSpeaking: "buffering" } })) return "thinking";
  if (state.matches({ responding: "piSpeaking" })) return "pi";
  if (state.matches({ listening: { converting: "transcribing" } })) return "transcribing";
  if (state.matches({ responding: "piThinking" })) return "thinking";
  if (state.matches({ responding: { piWriting: "toolUse" } })) return "thinking";
  if (state.matches({ responding: "piWriting" })) return "writing";
  if (state.matches("callStarting")) return "connecting";
  if (state.matches({ responding: "userInterrupting" })) return "interrupting";
  if (state.matches("listening") || state.matches({ responding: "waitingForPiToStopSpeaking" })) return "listening";
  return "idle";
}

export type Phase = ReturnType<typeof phaseFor>;
const warmth: Record<Phase, number> = {
  idle: 0.3, connecting: 0.45, listening: 0.38, user: 1, interrupting: 1,
  transcribing: 0.78, thinking: 0.63, writing: 0.52, pi: 0,
};

export function initialMotion(phase: Phase) {
  return { time: 0, energy: 0, warmth: warmth[phase], curl: 0 };
}

export type Motion = ReturnType<typeof initialMotion>;

export function advance(m: Motion, phase: Phase, level: number | null, seconds: number): Motion {
  const dt = Math.min(0.1, Math.max(0, seconds));
  const speaking = phase === "pi" || phase === "user" || (phase === "interrupting" && level !== null);
  const waiting = phase === "thinking" || phase === "transcribing" || phase === "writing" || phase === "connecting";
  // A voice with no available meter (e.g. offscreen TTS) gets a gentle
  // turn-length swell. An actual measured zero must stay quiet.
  const input = level === null ? 0.32 + 0.13 * Math.sin(m.time * 6) : level;
  const target = speaking && Number.isFinite(input) ? Math.min(1, Math.max(0, input)) : 0;
  const ease = (from: number, to: number, tau: number) => to + (from - to) * Math.exp(-dt / tau);
  const energy = ease(m.energy, target, target > m.energy ? 0.06 : 0.23);
  return {
    time: m.time + dt * ((waiting ? 1.15 : 0.48) + energy * 1.4),
    energy,
    warmth: ease(m.warmth, warmth[phase], 0.42),
    curl: ease(m.curl, waiting ? 1 : 0, 0.48),
  };
}
