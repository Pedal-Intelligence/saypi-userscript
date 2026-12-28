import getMessage from "../../../../src/i18n";
import { LISTEN_VOICE_KEY } from "../../../../src/listen/contract";
import { getListenVoices } from "../../../../src/listen/speech";
import type { SpeechSynthesisVoiceRemote } from "../../../../src/tts/SpeechModel";
import { hasHdPrice, visibleCatalog, type VoiceTier } from "../../../../src/tts/VoiceCuration";
import { isSafari } from "../../../../src/UserAgentModule";
import { isSettingsAuthenticated, onSettingsAuthChange } from "../../shared/auth-sync";
import { getStoredValue, setStoredValue } from "../../shared/storage";

const TIERS: VoiceTier[] = ["everyday", "hd"];

/**
 * The voice for Listen anywhere. The first choice, and the one in force until
 * the user picks another, is whatever everyday voice the server recommends (see
 * listenVoice.ts). HD voices are in a group of their own, with their cost.
 */
export async function setupListenVoice(container: HTMLElement): Promise<void> {
  const row = container.querySelector<HTMLElement>("#listen-voice-preference");
  const select = row?.querySelector<HTMLSelectElement>("select");
  const note = row?.querySelector<HTMLElement>("#listen-voice-note");
  if (!row || !select || !note || isSafari()) return;
  row.hidden = false;

  let saved = "";
  let voices: SpeechSynthesisVoiceRemote[] = [];
  let turn = 0;
  const show = () => {
    // A voice that has gone isn't read with either, so show what is.
    select.value = voices.some(({ id }) => id === saved) ? saved : "";
    const chosen = voices.find(({ id }) => id === select.value);
    note.hidden = !chosen || !hasHdPrice(chosen);
  };

  async function refresh() {
    const mine = ++turn;
    const found = isSettingsAuthenticated() ? await getListenVoices().catch(() => []) : [];
    if (mine !== turn) return;
    voices = visibleCatalog(found, null);
    select!.querySelectorAll("optgroup").forEach(group => group.remove());
    for (const tier of TIERS) {
      const group = document.createElement("optgroup");
      group.label = getMessage(tier === "hd" ? "voicesShelfHd" : "voicesShelfEveryday");
      for (const { id, name } of voices.filter(voice => hasHdPrice(voice) === (tier === "hd"))) {
        const option = document.createElement("option");
        option.value = id;
        option.textContent = name;
        group.append(option);
      }
      if (group.childElementCount) select!.append(group);
    }
    select!.disabled = !voices.length;
    show();
  }

  select.addEventListener("change", () => {
    const previous = saved;
    saved = select.value;
    show();
    setStoredValue(LISTEN_VOICE_KEY, saved).catch(() => {
      saved = previous;
      show();
    });
  });
  onSettingsAuthChange(() => void refresh());
  saved = await getStoredValue(LISTEN_VOICE_KEY, "");
  void refresh();
}
