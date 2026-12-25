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

export interface AudioEventDetail {
  timestamp: number;
  source?: string;
  /** With `ended`: it didn't finish. Another tab took the player over. */
  displaced?: true;
  /** With `ended`: it didn't finish. The player went away. */
  lost?: true;
}

/** `AUDIO_PROGRESS`, for a load that asked for it with `reportProgress`. */
export interface AudioProgressDetail extends AudioEventDetail {
  currentTime: number;
  /** Known once the whole stream has arrived. */
  duration?: number;
}

export interface AudioEventMessage {
  type: string;
  detail: AudioEventDetail | AudioProgressDetail;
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

/** What a tab hears when another one takes the player from it (#452). */
export function displacedMessage(source: string, targetTabId: number, origin: string): AudioEventMessage {
  const message = audioEventMessage("ended", source, targetTabId, origin);
  return { ...message, detail: { ...message.detail, displaced: true } };
}

/**
 * What a tab hears if it asks to resume and the player has nothing of its to
 * play: the player was closed since, or another tab has it.
 */
export function lostMessage(targetTabId: number, origin: string): AudioEventMessage {
  return { type: "AUDIO_LOST", detail: { timestamp: Date.now() }, targetTabId, origin };
}

/** Worker → offscreen document. It answers with a PlaybackOwner, or null if nothing is loaded. */
export const PLAYBACK_OWNER_REQUEST = "PLAYBACK_OWNER_REQUEST";
export interface PlaybackOwner {
  tabId: number;
  /** Speech from `playSpeechUrl`. That stops by itself when its page goes away. */
  standalone: boolean;
}

/**
 * Reports how far playback has got, once per second of speech. Only for a load
 * that asked, because every report crosses the worker.
 */
export function createProgressReporter(send: (message: AudioEventMessage) => void) {
  let wanted = false;
  let last = -Infinity;
  return {
    reset(reportProgress: unknown) {
      wanted = reportProgress === true;
      last = -Infinity;
    },
    update({ currentTime, duration, currentSrc }: HTMLMediaElement, targetTabId: number | null, origin: string) {
      if (!wanted || targetTabId === null || Math.abs(currentTime - last) < 1) return;
      last = currentTime;
      send({
        type: "AUDIO_PROGRESS", targetTabId, origin,
        detail: { source: currentSrc, currentTime, timestamp: Date.now(), ...(Number.isFinite(duration) && { duration }) },
      });
    },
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
