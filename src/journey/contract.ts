// Independent of the paused Google Analytics preference. Only a reviewed
// source change may open this gate. Mirror saypi-saas journey-contract.ts.
export const JOURNEY_ENABLED: boolean = false;
export const JOURNEY_STORAGE = "firstUseSharingV1";
export const JOURNEY_MESSAGE = "SAYPI_JOURNEY_V1";
export const JOURNEY_DAYS = 30;
// A choice made while signed out never links to an account and stops here.
export const JOURNEY_GUEST_HOURS = 2;
export const JOURNEY_APPS = ["pi", "claude", "chatgpt", "dictation"] as const;
export const EXTENSION_STEPS = [
  "install_confirmed",
  "guide_opened",
  "guide_mic_test",
  "guide_mic_heard",
  "guide_mic_silent",
  "guide_mic_failed",
  "signin_started",
  "connected",
  "assistant_link",
  "call_started",
  "dictation_started",
  "mic_ready",
  "mic_denied",
  "mic_unavailable",
  "draft_blocked",
  "speech_detected",
  "transcribed",
  "transcription_empty",
  "transcription_failed",
  "submit_attempted",
  "reply_seen",
  "reply_audio_started",
  "no_reply",
  "write_accepted",
  "write_stale",
  "write_too_long",
  "write_failed",
  "stopped",
] as const;
export type JourneyApp = (typeof JOURNEY_APPS)[number];
export type JourneyStep = (typeof EXTENSION_STEPS)[number];
// What an extension page may learn about the choice. `true` means sharing.
// "stopped" keeps a report the person can still delete. "deleting" means a
// withdrawal has not reached the service yet. Neither sends anything.
export type JourneyStatus = boolean | "stopped" | "deleting";
