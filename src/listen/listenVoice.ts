import type { SpeechSynthesisVoiceRemote } from "../tts/SpeechModel";
import { hasHdPrice, visibleCatalog } from "../tts/VoiceCuration";

/**
 * The voice to read with. An HD voice costs about 20 times as much, so it is
 * only used if the user picked it. If their choice is gone or its provider is
 * down, or the server recommends an HD voice, use an everyday one instead.
 * Undefined if there is none: never fall back to HD.
 */
export function pickListenVoice(
  voices: SpeechSynthesisVoiceRemote[], chosenId: string | undefined,
): SpeechSynthesisVoiceRemote | undefined {
  const available = visibleCatalog(voices, null);
  const chosen = chosenId && available.find(({ id }) => id === chosenId);
  if (chosen) return chosen;
  const everyday = available.filter(voice => !hasHdPrice(voice));
  return everyday.find(({ recommended }) => recommended) ?? everyday.find(({ featured }) => featured) ?? everyday[0];
}
