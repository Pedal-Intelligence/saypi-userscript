// Older releases stored automatic and deliberate Paola selections identically.
// The founder requested a one-time return to Pi for both editions (#723).
// Remember completion even when there is no override, so choosing Paola later
// survives all future updates, including unpacked-extension reloads.
const RESET_DONE = "saypi_pi_voice_reset_1171";
const PAOLA_IDS = ["ig1TeITnnNlsJtfHxJlW", "paola-v3"];

interface LocalStorage {
  get(keys: string[]): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
}

export async function restorePiVoiceOnce(reason: string, storage: LocalStorage): Promise<void> {
  if (reason !== "update" && reason !== "install") return;
  const stored = await storage.get([RESET_DONE, "voicePreferences"]);
  if (stored[RESET_DONE]) return;

  const patch: Record<string, unknown> = { [RESET_DONE]: true };
  const voices = stored.voicePreferences;
  if (reason === "update" && voices && typeof voices === "object" && !Array.isArray(voices)) {
    const { pi, ...others } = voices as Record<string, unknown>;
    if (typeof pi === "string" && PAOLA_IDS.includes(pi)) {
      // Removing only this key returns playback to Pi without selecting a
      // particular native voice or changing Pi's own auto-read preference.
      patch.voicePreferences = others;
    }
  }
  await storage.set(patch);
}
