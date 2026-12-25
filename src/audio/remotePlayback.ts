/**
 * What every player that runs outside the host page agrees on.
 *
 * Two contexts hold such a player: the offscreen document (Chrome/Edge) and the
 * background page (Firefox). They speak the same messages, so the page can't tell
 * them apart, and the rules for sharing one player between tabs are the same.
 */

/** Keeps speech in the background page tied to the document that asked for it. */
export const SPEECH_PLAYBACK_PORT = "speech-playback";

/** Media events reported back to the tab that owns playback. */
export const FORWARDED_AUDIO_EVENTS = [
  "loadstart",
  "waiting",
  "loadedmetadata",
  "canplaythrough",
  "play",
  "pause",
  "ended",
  "seeked",
  "emptied",
  "playing",
  "error",
] as const;

export type ForwardedAudioEvent = (typeof FORWARDED_AUDIO_EVENTS)[number];

const SOURCED_EVENTS: ReadonlySet<ForwardedAudioEvent> = new Set(["play", "playing", "loadstart", "ended", "error"]);

export interface AudioEventMessage {
  type: string;
  detail: { timestamp: number; source?: string };
  targetTabId: number;
  origin: string;
}

export function audioEventMessage(
  event: ForwardedAudioEvent,
  source: string,
  targetTabId: number,
  origin: string
): AudioEventMessage {
  const timestamp = Date.now();
  return {
    type: `AUDIO_${event.toUpperCase()}`,
    detail: SOURCED_EVENTS.has(event) ? { source, timestamp } : { timestamp },
    targetTabId,
    origin,
  };
}

/**
 * Decide whether loading audio for `newTabId` should preempt a different tab that
 * currently owns the single shared <audio> element. Returns the tab to notify, or
 * null. Pure (no side effects) so the routing-overwrite contract is unit-testable —
 * the audio-side mirror of vad_handler's computePreemption (#320). (#452)
 */
export function computeAudioPreemption(
  previousTabId: number | null,
  newTabId: number,
  playbackActive: boolean
): { targetTabId: number } | null {
  if (previousTabId !== null && previousTabId !== newTabId && playbackActive) {
    return { targetTabId: previousTabId };
  }
  return null;
}

/**
 * A control request (pause/resume/stop/URL-less play) against the single shared
 * <audio> element should be honored only when it comes from the tab that currently
 * owns playback. A displaced (non-owner) tab must NOT control the audio the new
 * owner is using — nor decrement the shared usage counter via stop. When there is
 * no current owner (or no source tab id) there is no ambiguity, so honor it
 * (legacy behavior) — the audio-side mirror of vad_handler's isTeardownFromOwner
 * (#320). (#452)
 */
export function isAudioRequestFromOwner(
  sourceTabId: number | undefined,
  currentOwner: number | null
): boolean {
  if (sourceTabId === undefined || currentOwner === null) {
    return true;
  }
  return sourceTabId === currentOwner;
}
