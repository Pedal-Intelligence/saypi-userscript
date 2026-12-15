import { UserPreferenceModule } from "../prefs/PreferenceModule";
import { config } from "../ConfigModule";
import type { AudioSelection } from "../audio/AudioSelectionSync";
import { AudioStreamManager } from "./AudioStreamManager";
import { TextToSpeechService } from "./TextToSpeechService";
import EventBus from "../events/EventBus";
import {
  AudioProvider,
  SpeechUtterance,
  SpeechSynthesisVoiceRemote,
  audioProviders,
  SpeechPlaceholder,
  VoiceFactory,
  isFailedUtterance,
  isPlaceholderUtterance
} from "./SpeechModel";
import { BillingModule } from "../billing/BillingModule";
import { Chatbot } from "../chatbots/Chatbot";
import { ChatbotIdentifier } from "../chatbots/ChatbotIdentifier";
import { getJwtManagerSync } from "../JwtManager";

const UNKNOWN_CHATBOT_CACHE_KEY = "__unknown__";
const VOICE_CATALOG_RETRY_DELAY_MS = 60_000;

function generateUUID(): string {
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, function (c) {
    const r = (Math.random() * 16) | 0,
      v = c === "x" ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

async function getUtteranceURI(speech: SpeechUtterance, appId?: string): Promise<string> {
  if (speech.uri.includes("?")) {
    return speech.uri;
  } else {
    // Use appId only if provided
    if (appId) {
      return `${speech.uri}?voice_id=${speech.voice.id}&lang=${speech.lang}&app=${appId}`;
    } else {
      return `${speech.uri}?voice_id=${speech.voice.id}&lang=${speech.lang}`;
    }
  }
}

class SpeechSynthesisModule {
  private static instance: SpeechSynthesisModule; // singleton instance

  public static getInstance(serviceUrl?: string): SpeechSynthesisModule {
    if (!SpeechSynthesisModule.instance) {
      const apiServerUrl = config.apiServerUrl;
      if (!apiServerUrl) {
        throw new Error("No API server URL defined. Check app configuration.");
      }
      const theServiceUrl = serviceUrl || apiServerUrl;
      const ttsService = new TextToSpeechService(theServiceUrl);

      const audioStreamManager = new AudioStreamManager(ttsService);
      const userPreferenceModule = UserPreferenceModule.getInstance();

      // Load-bearing side effect — do NOT remove. Eagerly constructs the
      // BillingModule singleton so its `saypi:piStoppedWriting` charge listener
      // is registered at bootstrap, before the first conversation turn. This
      // module is instantiated early (ChatHistoryManager / TTSControlsModule /
      // AudioOutputMachine); the lazy BillingModule.getInstance() calls in
      // MessageElements run too late for the streaming charge path.
      BillingModule.getInstance();

      SpeechSynthesisModule.instance = new SpeechSynthesisModule(
        ttsService,
        audioStreamManager,
        userPreferenceModule
      );
    }
    return SpeechSynthesisModule.instance;
  }

  private ttsService: TextToSpeechService;
  private audioStreamManager: AudioStreamManager;
  private userPreferences: UserPreferenceModule;
  private activeStreamsByMessageId: Map<string, SpeechUtterance> = new Map();
  private messageIdByUtteranceId: Map<string, string> = new Map();

  /**
   * This class uses the singleton pattern to ensure that only one instance is created.
   * Unless you're a unit test, you should use the static `getInstance` method to get the instance.
   * @param ttsService
   * @param audioStreamManager
   */
  constructor(
    ttsService: TextToSpeechService,
    audioStreamManager: AudioStreamManager,
    userPreferenceModule: UserPreferenceModule
  ) {
    this.ttsService = ttsService;
    this.audioStreamManager = audioStreamManager;
    this.userPreferences = userPreferenceModule;
    this.registerEventListeners();
  }

  private voicesCache = new Map<string, {
    voices: SpeechSynthesisVoiceRemote[];
    fetchedAt: number;
  }>();
  private voicesLoading: Map<string, Promise<void>> = new Map();
  /** Auth state the caches were populated under — see {@link syncVoicesCacheWithAuthState}. */
  private voicesCacheAuthFingerprint: string | null = null;
  /**
   * Where "am I signed in?" comes from, when the JwtManager singleton is not
   * the honest answer.
   *
   * A content script's singleton IS the honest answer — its reconciler clears
   * the stale token on sign-out. An extension page's is not: clearing there
   * would destroy the extension-wide refresh alarm the background owns, so the
   * settings page deliberately keeps a token it has been told is dead and
   * tracks the truth beside it (entrypoints/settings/shared/auth-sync.ts,
   * #227). Without this hook the fingerprint below would stay `user:A` after a
   * sign-out and go on serving the previous account's voice list — and
   * {@link getVoices} would go on FETCHING it, carrying that account's still-
   * live bearer out of a page that has been told the session is over.
   *
   * Per-instance, not static: each extension context has its own module
   * instance, so the settings page sets this without any reach into the
   * content scripts'.
   */
  private authStateReader: (() => boolean) | null = null;

  /**
   * Teach this module where auth truth lives in this context. Idempotent;
   * called by the settings page's studio deps.
   */
  public setAuthStateReader(read: () => boolean): void {
    this.authStateReader = read;
  }

  /**
   * The voice list is auth-dependent: signed-out requests 401 → [], and each
   * account can carry its own custom voices, so a cached list is only valid
   * for the auth state it was fetched under (#456).
   */
  private currentAuthFingerprint(): string {
    const jwtManager = getJwtManagerSync();
    const authenticated = this.authStateReader
      ? this.authStateReader()
      : jwtManager.isAuthenticated();
    if (!authenticated) {
      return "anonymous";
    }
    return `user:${jwtManager.getClaims()?.userId ?? "authenticated"}`;
  }

  /**
   * Would a request from here carry a credential this context has already
   * disowned?
   *
   * Three things have to be true at once, and the conjunction is the point.
   *
   * 1. A reader was injected — {@link setAuthStateReader} — which is an
   *    assertion that the JwtManager singleton is NOT the truth in this
   *    context. Only the settings page says that today.
   * 2. That reader says signed out.
   * 3. The manager would nonetheless still attach an `Authorization` header.
   *
   * On the settings page all three hold after a sign-out broadcast, by design:
   * the page records the sign-out in its own state and deliberately does NOT
   * clear the singleton, because `clear()` would destroy the extension-wide
   * refresh alarm the background owns (#227). `callApi` builds its header from
   * a manager — this page's on the direct path, the background's on the
   * proxied one — and never from the reader, so the catalog fetch would leave
   * carrying the previous account's bearer and come back with their voice
   * list, under a UI that has already said "sign in for TTS". The quota panel
   * avoids exactly this by asking the background and returning before any
   * fetch.
   *
   * Condition 3 is what keeps this narrow, and it is load-bearing. A page that
   * was NEVER signed in holds nothing to leak, and suppressing its request
   * would only deny an anonymous visitor whatever catalog the server is
   * willing to serve one — a judgement that belongs to the server, not to a
   * client reading a stateless bearer's client-side expiry. (Layer 3 proves
   * this is not hypothetical: the mock API serves `/voices` to an
   * unauthenticated caller, and the E2E settings page never signs in.)
   * Condition 1 keeps content scripts on exactly their previous behaviour,
   * where the singleton IS the truth and the server is still the arbiter.
   */
  private wouldCarryStaleCredentials(): boolean {
    return (
      this.authStateReader !== null &&
      !this.authStateReader() &&
      getJwtManagerSync().getAuthHeader() !== null
    );
  }

  /**
   * Drops the voice caches when the auth state has changed since they were
   * populated (sign-out, sign-in, account switch — #456). Runs synchronously
   * on every cache read/write rather than on saypi:auth:status-changed,
   * because EventBus listener ordering can't be relied on: on the standard
   * bootstrap path the first VoiceSelector registers its re-render listener
   * *before* this singleton exists (the selector's own constructor chain
   * creates it), so an event-driven clear here would run after the menu had
   * already re-read the stale cache. JwtManager is reconciled with the
   * broadcast auth state before that event is emitted (handleAuthStatusUpdate
   * in AuthStatusSync.ts — on sign-out it clears the stale in-memory token,
   * since loadFromStorage can't null state from empty storage), so checking
   * it here guarantees every consumer reads a cache that matches the current
   * auth state, whatever triggered the read.
   */
  private syncVoicesCacheWithAuthState(): void {
    const fingerprint = this.currentAuthFingerprint();
    if (this.voicesCacheAuthFingerprint !== fingerprint) {
      this.voicesCache.clear();
      this.voicesLoading.clear();
      this.voicesCacheAuthFingerprint = fingerprint;
    }
  }

  private resolveChatbotKey(chatbot?: Chatbot | string, override?: string): string | undefined {
    if (override) {
      return override;
    }
    if (typeof chatbot === "string") {
      return chatbot;
    }
    if (chatbot) {
      return chatbot.getID();
    }
    return ChatbotIdentifier.getAppId();
  }

  async getVoices(
    chatbot?: Chatbot | string,
    chatbotIdOverride?: string
  ): Promise<SpeechSynthesisVoiceRemote[]> {
    const appId = this.resolveChatbotKey(chatbot, chatbotIdOverride);
    const cacheKey = appId ?? UNKNOWN_CHATBOT_CACHE_KEY;
    this.syncVoicesCacheWithAuthState();
    // The request would authenticate itself against this context's own
    // judgement — see wouldCarryStaleCredentials(). Placed after the
    // fingerprint sync so the caches are still dropped on the way through, and
    // before the cache read so a stale entry cannot answer either.
    if (this.wouldCarryStaleCredentials()) {
      return [];
    }
    const cached = this.voicesCache.get(cacheKey);
    if (cached && (cached.voices.length > 0 ||
      Date.now() - cached.fetchedAt < VOICE_CATALOG_RETRY_DELAY_MS)) {
      return cached.voices;
    }
    if (!this.voicesLoading.has(cacheKey)) {
      const fingerprintAtFetchStart = this.voicesCacheAuthFingerprint;
      const loadPromise: Promise<void> = this.ttsService
        .getVoices(typeof chatbot === "string" ? undefined : chatbot, appId)
        .then((voices) => {
          // An auth change may have invalidated this fetch while it was in
          // flight; caching its result would resurrect the previous auth
          // state's voice list (#456).
          if (this.voicesCacheAuthFingerprint === fingerprintAtFetchStart) {
            this.voicesCache.set(cacheKey, { voices, fetchedAt: Date.now() });
          }
        })
        .finally(() => {
          // Only remove our own entry — an auth change may have replaced it
          // with a fresh in-flight fetch for the new auth state.
          if (this.voicesLoading.get(cacheKey) === loadPromise) {
            this.voicesLoading.delete(cacheKey);
          }
        });
      this.voicesLoading.set(cacheKey, loadPromise);
    }
    await this.voicesLoading.get(cacheKey);
    return this.voicesCache.get(cacheKey)?.voices ?? [];
  }

  async getVoiceById(
    id: string,
    chatbot?: Chatbot | string,
    chatbotIdOverride?: string
  ): Promise<SpeechSynthesisVoiceRemote> {
    const cacheKey = this.resolveChatbotKey(chatbot, chatbotIdOverride) ?? UNKNOWN_CHATBOT_CACHE_KEY;
    this.syncVoicesCacheWithAuthState();
    const cached = this.voicesCache.get(cacheKey);
    let voices = await this.getVoices(chatbot, chatbotIdOverride);
    let foundVoice = voices.find((voice) => voice.id === id);

    // Providers can disappear temporarily from an otherwise valid catalog.
    // Retry an omission on demand at most once per minute after a successful
    // catalog response. Several consumers resolve the same saved ID per reply.
    // If a concurrent caller already invalidated this entry, join its refresh.
    if (!foundVoice && cached?.voices.length && voices === cached.voices &&
      (Date.now() - cached.fetchedAt >= VOICE_CATALOG_RETRY_DELAY_MS ||
        this.voicesCache.get(cacheKey) !== cached)) {
      if (this.voicesCache.get(cacheKey) === cached) {
        this.voicesCache.delete(cacheKey);
      }
      voices = await this.getVoices(chatbot, chatbotIdOverride);
      foundVoice = voices.find((voice) => voice.id === id);
    }
    if (!foundVoice) {
      throw new Error(`Voice with id ${id} not found`);
    }
    
    // Convert plain voice object to proper voice instance with methods
    if (foundVoice && !("matchesId" in foundVoice) && "powered_by" in foundVoice) {
      try {
        // Since AIVoice implements both MatchableVoice and SpeechSynthesisVoiceRemote,
        // the result from VoiceFactory will be compatible with both
        const matchableVoice = VoiceFactory.matchableFromVoiceRemote(foundVoice);
        // TypeScript needs reassurance that this is a SpeechSynthesisVoiceRemote
        return matchableVoice as unknown as SpeechSynthesisVoiceRemote;
      } catch (e) {
        console.error(`Error converting voice ${id} to matchable voice:`, e);
        // Return the plain object if conversion fails
        return foundVoice;
      }
    }
    
    return foundVoice;
  }

  /**
   * Visible only for testing
   * @param voices
   */
  _cacheVoices(voices: SpeechSynthesisVoiceRemote[], chatbotId?: string) {
    const appId = chatbotId ?? ChatbotIdentifier.getAppId();
    const cacheKey = appId ?? UNKNOWN_CHATBOT_CACHE_KEY;
    this.syncVoicesCacheWithAuthState(); // stamp: cached under the current auth state
    this.voicesCache.set(cacheKey, { voices, fetchedAt: Date.now() });
  }

  async createSpeech(
    text: string,
    stream: boolean = false,
    lang?: string,
    chatbot?: Chatbot
  ): Promise<SpeechUtterance> {
    const preferedVoice: SpeechSynthesisVoiceRemote | null =
      await this.userPreferences.getVoice(chatbot);
    if (!preferedVoice) {
      throw new Error("No voice selected");
    }
    const preferedLang = lang || (await this.userPreferences.getLanguage());
    const uuid = generateUUID();
    return this.ttsService.createSpeech(
      uuid,
      text,
      preferedVoice,
      preferedLang,
      stream,
      chatbot
    );
  }

  async createSpeechPlaceholder(
    provider: AudioProvider,
    _messageId?: string
  ): Promise<SpeechUtterance> {
    const preferedLang = await this.userPreferences.getLanguage();
    return new SpeechPlaceholder(preferedLang, provider);
  }

  async createSpeechStreamOrPlaceholder(
    provider: AudioProvider,
    chatbot?: Chatbot,
    messageId?: string
  ): Promise<SpeechUtterance> {
    if (provider === audioProviders.SayPi) {
      return this.createSpeechStream(chatbot, messageId);
    } else {
      return this.createSpeechPlaceholder(provider, messageId);
    }
  }

  async createSpeechStream(
    chatbot?: Chatbot,
    messageId?: string
  ): Promise<SpeechUtterance> {
    if (messageId) {
      const existing = this.activeStreamsByMessageId.get(messageId);
      if (existing) {
        if (this.audioStreamManager.isOpen(existing.id)) {
          return existing;
        }
        this.activeStreamsByMessageId.delete(messageId);
        this.messageIdByUtteranceId.delete(existing.id);
      }
    }

    const preferedVoice: SpeechSynthesisVoiceRemote | null =
      await this.userPreferences.getVoice(chatbot);
    const preferedLang = await this.userPreferences.getLanguage();
    if (!preferedVoice || !getJwtManagerSync().isAuthenticated()) {
      // Degrade to a silent placeholder rather than attempting synthesis when:
      //  - Voice is off, temporarily unavailable, or was cleared between the
      //    provider check and here (a race when toggling voice mid-response); or
      //  - The user is signed out. SayPi TTS is an authenticated/premium feature,
      //    and a user who selected a voice while signed in, then signed out, still
      //    has that voice persisted — attempting a stream then fails with an
      //    uncaught "Failed to synthesize speech" (#268). Pi's own voices use a
      //    different provider and never reach this SayPi-only path.
      // The auto-TTS path must treat both as a no-op, not an uncaught rejection
      // that aborts message decoration / submission.
      return new SpeechPlaceholder(preferedLang, audioProviders.None);
    }
    const uuid = generateUUID();
    let utterance: SpeechUtterance;
    try {
      utterance = await this.audioStreamManager.createStream(
        uuid,
        preferedVoice,
        preferedLang,
        chatbot
      );
    } catch (error) {
      // Defense in depth: any synthesis failure (network, quota, an auth race)
      // degrades to silence rather than an uncaught rejection on the auto-TTS
      // path (#268).
      console.warn(
        "[SayPi] Speech synthesis stream failed; continuing without audio",
        error
      );
      return new SpeechPlaceholder(preferedLang, audioProviders.None);
    }

    if (messageId) {
      this.activeStreamsByMessageId.set(messageId, utterance);
      this.messageIdByUtteranceId.set(utterance.id, messageId);
    }

    return utterance;
  }

  async addSpeechToStream(uuid: string, text: string): Promise<void> {
    return await this.audioStreamManager.addSpeechToStream(uuid, text);
  }

  async replaceSpeechInStream(
    uuid: string,
    from: string,
    to: string
  ): Promise<boolean> {
    return await this.audioStreamManager.replaceSpeechInStream(uuid, from, to);
  }

  private forgetStream(utterance: SpeechUtterance): void {
    const messageId = this.messageIdByUtteranceId.get(utterance.id);
    if (messageId) {
      if (this.activeStreamsByMessageId.get(messageId)?.id === utterance.id) {
        this.activeStreamsByMessageId.delete(messageId);
      }
      this.messageIdByUtteranceId.delete(utterance.id);
    }
  }

  cancelSpeechStream(utterance: SpeechUtterance): void {
    this.forgetStream(utterance);
    this.audioStreamManager.cancelStream(utterance.id);
  }

  async endSpeechStream(utterance: SpeechUtterance): Promise<void> {
    this.forgetStream(utterance);
    await this.audioStreamManager.endStream(utterance.id);
    // doesn't capture all stream ended cases (see audioStreamManager.endStream for more), but good enough for now
    EventBus.emit("saypi:tts:speechStreamEnded", utterance);
  }

  /**
   * Synthesize a known-complete string (e.g. a voice-selection introduction) as a
   * single, fully-finalized speech stream, ready to hand to `speak()`.
   *
   * Uses the SAME streaming contract as conversation-turn TTS — open the stream
   * (POST), send the full text (PUT), finalize (PUT final-chunk) — so the resulting
   * `…/speak/<id>/stream` source plays through the audio-output path. (#375)
   *
   * Why not the simpler calls: `createSpeech(text, false)` yields a non-streaming
   * `…/speak/<id>` URL that the source parser rejects ("is not a streaming speech
   * URL"); `createSpeech(text, true)` opens a stream URL the parser accepts but never
   * sends the text via the PUT-chunk protocol, so the audio GET returns 405 and
   * nothing plays. Both leave the intro silent.
   *
   * Returns a silent placeholder/failed utterance unchanged when voice is off or
   * synthesis can't start (no text is sent, nothing to finalize).
   */
  async createCompletedSpeechStream(
    text: string,
    chatbot?: Chatbot
  ): Promise<SpeechUtterance> {
    const utterance = await this.createSpeechStream(chatbot);
    if (isPlaceholderUtterance(utterance) || isFailedUtterance(utterance)) {
      return utterance;
    }
    await this.addSpeechToStream(utterance.id, text);
    await this.endSpeechStream(utterance);
    return utterance;
  }

  /**
   * @param preview When true, playback routes through the gated `audio:preview`
   *   channel (idle- and call-gated by AudioOutputMachine) instead of loading
   *   directly — so a voice audition never talks over live TTS or an active
   *   call. Normal conversation playback leaves this false.
   */
  speak(speech: SpeechUtterance, chatbot?: Chatbot, preview: boolean = false): void {
    if (isPlaceholderUtterance(speech)) {
      // Expected whenever voice is off (the auto-TTS path yields a placeholder):
      // a no-op, not a warning. Debug-level so it doesn't spam the console
      // on every voice-off turn. See #241.
      console.debug("Skipping speak for placeholder utterance (voice off)");
      return;
    }
    if (isFailedUtterance(speech)) {
      console.warn(`Cannot speak a failed utterance: ${speech.toString()}`);
      return;
    }
    console.debug(`Speaking: ${speech.toString()}`);
    // Start audio playback with utterance.uri as the audio source
    const appId = chatbot ? chatbot.getID() : ChatbotIdentifier.getAppId();
    getUtteranceURI(speech, appId).then((uri) => {
      // audio:preview is gated (never over live TTS / a call); audio:load loads
      // directly. Both are handled by AudioModule → the shared audio element.
      EventBus.emit(preview ? "audio:preview" : "audio:load", { url: uri });
    });
  }

  cancel(): Promise<void> {
    // nothing for now
    return Promise.resolve();
  }

  pause(): Promise<void> {
    // nothing for now
    return Promise.resolve();
  }

  resume(): Promise<void> {
    // nothing for now
    return Promise.resolve();
  }

  /**
   * Get the active audio provider based on user preferences
   * @returns {Promise<AudioProvider>}
   */
  async getActiveAudioProvider(chatbot?: Chatbot | string): Promise<AudioProvider> {
    return (await this.getActiveAudioSelection(chatbot)).provider;
  }

  async getActiveAudioSelection(chatbot?: Chatbot | string): Promise<AudioSelection> {
    const chatbotId = this.resolveChatbotKey(chatbot);

    if (!chatbotId) {
      return { provider: audioProviders.None, voice: null };
    }

    if (chatbotId === "web") {
      return { provider: audioProviders.None, voice: null };
    }

    const preferenceScope = chatbot ?? chatbotId;
    const voice = await this.userPreferences.getVoice(preferenceScope);
    let preferredProvider: AudioProvider = audioProviders.None;
    if (voice) {
      preferredProvider = audioProviders.retreiveProviderByVoice(voice);
    } else if (await this.userPreferences.hasVoice(preferenceScope)) {
      // An unresolved saved remote choice retains SayPi ownership through an
      // outage so catalog recovery needs no provider transition.
      preferredProvider = audioProviders.SayPi;
    }
    // Resolve auth after the asynchronous preference reads. SayPi cannot
    // synthesize while signed out, even if the remote voice resolved. Native
    // Pi voices resolve locally and remain usable without authentication.
    if (preferredProvider !== audioProviders.None &&
      (preferredProvider !== audioProviders.SayPi || getJwtManagerSync().isAuthenticated())) {
      return {
        provider: preferredProvider,
        voice: voice ? VoiceFactory.matchableFromVoiceRemote(voice) : null,
      };
    }

    const defaultProvider = audioProviders.getDefaultForChatbot(chatbotId);
    if (defaultProvider === audioProviders.SayPi) {
      return { provider: audioProviders.None, voice: null };
    }

    return { provider: defaultProvider, voice: null };
  }

  private isStreamOpen(utteranceId: string): boolean {
    return this.audioStreamManager.isOpen(utteranceId);
  }

  private addSpeechToStreamIfOpen(utteranceId: string, text: string): void {
    // An empty string is InputBuffer's end-of-speech sentinel
    // (END_OF_SPEECH_MARKER): appending it to an open stream closes the stream.
    // A non-final empty text:added is never legitimate (real end-of-speech flows
    // through endSpeechStream), so drop it here — otherwise ChatGPT's empty
    // writing-started marker (#399) would silently end the stream and swallow
    // the rest of the reply for a SayPi-voice-on-ChatGPT user.
    if (!text) return;
    if (this.isStreamOpen(utteranceId)) {
      this.addSpeechToStream(utteranceId, text);
    }
  }

  private replaceSpeechInStreamIfOpen(
    utteranceId: string,
    from: string,
    to: string
  ): Promise<boolean> {
    if (this.isStreamOpen(utteranceId)) {
      return this.replaceSpeechInStream(utteranceId, from, to);
    }
    return Promise.resolve(false);
  }

  private endSpeechStreamIfOpen(utterance: SpeechUtterance): void {
    if (this.isStreamOpen(utterance.id)) {
      this.endSpeechStream(utterance);
    }
  }

  registerEventListeners(): void {
    EventBus.on("saypi:tts:text:added", (text: TextAddedEvent) => {
      this.addSpeechToStreamIfOpen(text.utterance.id, text.text);
    });
    EventBus.on("saypi:tts:text:changed", (text: TextChangedEvent) => {
      this.replaceSpeechInStreamIfOpen(
        text.utterance.id,
        text.changedFrom!,
        text.text
      ).then((replaced) => {
        if (replaced) {
          console.debug(
            `Replaced text in stream: "${text.changedFrom}" -> "${text.text}"`
          );
        } else {
          console.warn(
            `Failed to replace text in stream before being flushed: "${text.changedFrom}" -> "${text.text}"`
          );
          EventBus.emit("saypi:tts:text:error", {
            text: text.text,
            utterance: text.utterance,
          });
        }
      });
    });
    EventBus.on("saypi:tts:text:completed", (text: TextCompletedEvent) => {
      this.endSpeechStreamIfOpen(text.utterance);
    });
    EventBus.on(
      "saypi:tts:tool-use:start",
      (event: ToolUseKeepAliveEvent) => {
        this.audioStreamManager.startKeepAlive(event.utterance.id, event.toolName);
      }
    );
    EventBus.on(
      "saypi:tts:tool-use:end",
      (event: ToolUseKeepAliveEvent) => {
        this.audioStreamManager.stopKeepAlive(event.utterance.id);
      }
    );
  }
}

type TextAddedEvent = {
  text: string;
  utterance: SpeechUtterance;
};
type TextChangedEvent = {
  changedFrom: string;
  text: string;
  utterance: SpeechUtterance;
};
type TextCompletedEvent = {
  text: string;
  utterance: SpeechUtterance;
};
type TextErrorEvent = {
  error: any;
  utterance: SpeechUtterance;
};

type ToolUseKeepAliveEvent = {
  utterance: SpeechUtterance;
  toolName?: string;
  element?: Element | null;
};

export {
  SpeechSynthesisModule,
  TextAddedEvent,
  TextChangedEvent,
  TextCompletedEvent,
  TextErrorEvent,
};
