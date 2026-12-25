import { config } from "../ConfigModule";
import { isSignedIn } from "../auth/signedIn";
import { TextToSpeechService } from "../tts/TextToSpeechService";
import { isFailedUtterance, type SpeechSynthesisVoiceRemote } from "../tts/SpeechModel";
import { visibleCatalog } from "../tts/VoiceCuration";
import { ListenError, LISTEN_VOICE_KEY } from "./contract";
import { pickListenVoice } from "./listenVoice";

/** The server keeps finished audio for half an hour. */
const REUSE_MS = 25 * 60_000;
/** Every site reads with the same choice of voices, including the chat sites. */
const CATALOG = "web";

export function getListenVoices(): Promise<SpeechSynthesisVoiceRemote[]> {
  return new TextToSpeechService(config.apiServerUrl!).getVoices(undefined, CATALOG);
}

/** Anyone with the address can fetch the audio, so it must be hard to guess. `randomUUID` is missing on http pages. */
function uuid(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = bytes[6] & 0x0f | 0x40;
  bytes[8] = bytes[8] & 0x3f | 0x80;
  return [...bytes].map(byte => byte.toString(16).padStart(2, "0")).join("")
    .replace(/^(.{8})(.{4})(.{4})(.{4})/, "$1-$2-$3-$4-");
}

/**
 * Speech for the segments of one listen. `prepare` hands a segment to the
 * server, which only holds its price. It is synthesised and paid for when
 * something fetches the address.
 */
export function createSpeechSource(segments: string[], lang: string) {
  const service = new TextToSpeechService(config.apiServerUrl!);
  const prepared = new Map<number, { url: Promise<string>; at: number }>();
  let voice: Promise<SpeechSynthesisVoiceRemote> | undefined;

  async function chooseVoice(): Promise<SpeechSynthesisVoiceRemote> {
    const [voices, stored] = await Promise.all([getListenVoices(), chrome.storage.local.get(LISTEN_VOICE_KEY)]);
    const picked = pickListenVoice(voices, stored[LISTEN_VOICE_KEY] as string | undefined);
    // Trying again won't help, but the user may want to pick one.
    if (!picked && visibleCatalog(voices, null).length) throw new ListenError("noEverydayVoice");
    if (!picked) throw new Error("No voice to read with");
    return picked;
  }

  async function create(text: string): Promise<string> {
    try {
      voice ??= chooseVoice();
      const id = uuid();
      const speech = await service.createSpeech(id, text, await voice, lang, true);
      if (isFailedUtterance(speech)) throw new ListenError("outOfCredit");
      // There is no more to come, so the stream can end as soon as it is spoken.
      await service.addTextToSpeechStream(id, "", { isFinalChunk: true });
      return speech.uri;
    } catch (error) {
      voice = undefined;
      if (error instanceof ListenError) throw error;
      throw new ListenError(await isSignedIn(true) ? "failed" : "signedOut");
    }
  }

  return {
    prepare(index: number): Promise<string> {
      const known = prepared.get(index);
      if (known && Date.now() - known.at < REUSE_MS) return known.url;
      const url = create(segments[index]);
      prepared.set(index, { url, at: Date.now() });
      // Asking again later may work.
      url.catch(() => prepared.delete(index));
      return url;
    },
    /** Its audio was cut short, so the same address won't play again. */
    forget: (index: number) => void prepared.delete(index),
  };
}
