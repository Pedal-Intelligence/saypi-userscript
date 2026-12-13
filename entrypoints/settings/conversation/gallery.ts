import { seedPitchFor } from "../../../src/tts/VoicePitch";
import { isVoiceUnavailable } from "../../../src/tts/VoiceCuration";
import type { StudioViewModel } from "../tabs/voices/voices-view-model";

// The quick chooser represents each name once, keeping the exact saved
// version. The full catalog still distinguishes editions and clipless voices.
export function gallery(model?: StudioViewModel) {
  if (!model) return [];
  const names = new Map<string, StudioViewModel["catalog"][number]>();
  for (const voice of model.catalog) {
    if (!voice.sample_url || isVoiceUnavailable(voice)) continue;
    const name = voice.name.trim().toLowerCase();
    if (!names.has(name) || voice.id === model.currentId)
      names.set(name, voice);
  }
  return [...names.values()].sort(
    (a, b) => ribbonFamilyOrder(a.id) - ribbonFamilyOrder(b.id),
  );
}

function ribbonFamilyOrder(id: string) {
  return [1, 2, 0, 3, 4].indexOf(ribbonFamily(id));
}

export function ribbonFamily(id: string) {
  const hz = seedPitchFor({ id })?.hz;
  // New voices don't have measured pitch yet. Keep their shape stable
  // without downloading every sample on page load.
  if (!hz) return [...id].reduce((n, c) => (n * 31 + c.charCodeAt(0)) % 5, 0);
  return hz < 110 ? 1 : hz < 145 ? 2 : hz < 179 ? 0 : hz < 191 ? 3 : 4;
}
