import { config } from "./ConfigModule.js";
import StateMachineService from "./StateMachineService.js";
import { logger } from "./LoggingModule.js";
import { ApiError, apiErrorFromResponse } from "./ApiError";
import { UserPreferenceModule } from "./prefs/PreferenceModule";
import { callApi } from "./ApiClient";
import EventBus from "./events/EventBus";
import { ChatbotService } from "./chatbots/ChatbotService";
import { buildUsageMetadata } from "./usage/UsageMetadata";
import { constructTranscriptionFormData } from "./TranscriptionForm";
import { appendVocabulary } from "./dictionary/store";
import { transcodeForUpload } from "./audio/AudioEncoder";
import { parseServerTiming } from "./telemetry/serverTiming";

/**
 * Parse the `/transcribe` response's `Server-Timing` header (saypi-api#258) and
 * publish the per-phase server latency breakdown (queue / recv / stt / filters /
 * transformers / decorators / total) for the telemetry viz. Best-effort: an
 * absent header yields nothing and the viz simply falls back to the single
 * transcription bar. The header can be absent for several harmless reasons: an
 * older API deploy that doesn't set it; or the `callApi` direct-fetch fallback
 * (when background routing fails) reading it from a content-script context, where
 * the browser hides `Server-Timing` unless the response carries `Timing-Allow-
 * Origin` — the privileged background service-worker fetch (the normal path) has
 * no such restriction and forwards the header verbatim.
 */
function emitTranscriptionServerTiming(response: Response): void {
  try {
    const metrics = parseServerTiming(response.headers.get("Server-Timing"));
    if (metrics.length) {
      EventBus.emit("saypi:transcription:serverTiming", { metrics });
    }
  } catch (e) {
    logger.debug("Failed to parse transcription Server-Timing header", e);
  }
}

// Define the shape of the response JSON object
interface TranscriptionResponse {
  text: string;
  sequenceNumber?: number | null;
  pFinishedSpeaking?: number;
  tempo?: number;
  merged?: number[];
  responseAnalysis?: {
    shouldRespond: boolean;
  };
}

/**
 * Logs the duration of a specific step if it exceeds defined thresholds.
 * @param stepName - Name of the step being logged.
 * @param startTime - The timestamp when the step started.
 * @param thresholdWarn - Threshold in ms for a warning log.
 * @param thresholdError - Threshold in ms for an error log.
 */
function logStepDuration(
  stepName: string,
  startTime: number,
  thresholdWarn: number = 200,
  thresholdError: number = 500,
  context: Record<string, unknown> = {}
): void {
  const duration = Date.now() - startTime;
  const logContext = { ...context, durationMs: duration };
  if (duration > thresholdError) {
    logger.error(`[TranscriptionModule] Critical duration for ${stepName}`, logContext);
  } else if (duration > thresholdWarn) {
    logger.warn(`[TranscriptionModule] High duration for ${stepName}`, logContext);
  } else if (duration > 50) { // Log elevated durations as info
    logger.info(`[TranscriptionModule] Elevated duration for ${stepName}`, logContext);
  }
}

/**
 * Logs transcription processing delays based on threshold values
 * @param captureTimestamp - When the audio was originally captured
 * @param clientTimestamp - When the client received the data 
 * @param transcriptionTimestamp - When transcription processing began
 */
function logTranscriptionDelay(
  captureTimestamp: number,
  clientTimestamp: number | null,
  transcriptionTimestamp: number,
  context: Record<string, unknown> = {}
): void {
  const captureToTranscriptionDelay = transcriptionTimestamp - captureTimestamp;
  const clientToTranscriptionDelay = clientTimestamp ? 
    transcriptionTimestamp - clientTimestamp : null;
  const logContext = {
    ...context,
    captureToTranscriptionDelayMs: captureToTranscriptionDelay,
    clientToTranscriptionDelayMs: clientToTranscriptionDelay
  };
  
  if (captureToTranscriptionDelay > 1000) {
    logger.error(
      `[TranscriptionModule] Critical delay from audio capture to transcription start`,
      logContext
    );
  } else if (captureToTranscriptionDelay > 500) {
    logger.warn(
      `[TranscriptionModule] High delay from audio capture to transcription start`,
      logContext
    );
  } else if (captureToTranscriptionDelay > 300) {
    logger.info(
      `[TranscriptionModule] Elevated delay from audio capture to transcription start`,
      logContext
    );
  }
}

/**
 * Logs API request delays based on threshold values
 * @param captureTimestamp - When the audio was originally captured
 * @param transcriptionTimestamp - When transcription processing began
 * @param apiRequestTimestamp - When the API request was initiated
 */
function logApiRequestDelay(
  captureTimestamp: number,
  transcriptionTimestamp: number,
  apiRequestTimestamp: number,
  context: Record<string, unknown> = {}
): void {
  const captureToApiDelay = apiRequestTimestamp - captureTimestamp;
  const transcriptionToApiDelay = apiRequestTimestamp - transcriptionTimestamp;
  const logContext = {
    ...context,
    captureToApiDelayMs: captureToApiDelay,
    transcriptionToApiDelayMs: transcriptionToApiDelay
  };
  
  if (captureToApiDelay > 1000) {
    logger.error(
      `[TranscriptionModule] Critical API request delay detected`,
      logContext
    );
  } else if (captureToApiDelay > 500) {
    logger.warn(
      `[TranscriptionModule] High API request delay detected`,
      logContext
    );
  } else if (captureToApiDelay > 300) {
    logger.info(
      `[TranscriptionModule] Elevated API request delay detected`,
      logContext
    );
  }
}

const knownNetworkErrorMessages = [
  "Failed to fetch", // Chromium-based browsers
  "Load failed", // Safari
  "NetworkError when attempting to fetch resource.", // Firefox
  // Add more known error messages here
];

// timeout for transcription requests
const TIMEOUT_MS = 10000; // 10 seconds

// track sequence numbers for in-flight transcription requests
let sequenceNum = 0;
const sequenceNumsPendingTranscription: Set<{
  seq: number;
  timestamp: number;
}> = new Set();

const userPreferences = UserPreferenceModule.getInstance();

function checkForExpiredEntries() {
  const now = Date.now();
  sequenceNumsPendingTranscription.forEach((entry) => {
    if (now - entry.timestamp > TIMEOUT_MS) {
      sequenceNumsPendingTranscription.delete(entry);
      logger.info(`Transcription request ${entry.seq} timed out`);
    }
  });
}

function transcriptionReceived(seq: number): void {
  // delete entry with matching sequence number
  sequenceNumsPendingTranscription.forEach((entry) => {
    if (entry.seq === seq) {
      sequenceNumsPendingTranscription.delete(entry);
      const transcriptionDuration = Date.now() - entry.timestamp;
      logger.debug(
        `Transcription response ${seq} received after ${
          transcriptionDuration / 1000
        }s`
      );
      
      // Track in telemetry
      EventBus.emit("saypi:transcription:received", {
        sequenceNumber: seq,
        duration: transcriptionDuration,
        timestamp: Date.now()
      });
      
      return;
    }
  });
}

export function isTranscriptionPending(firstSequence = 0): boolean {
  checkForExpiredEntries();
  logger.debug(`[TranscriptionModule] in-flight transcription requests: ${sequenceNumsPendingTranscription.size}`);
  // A retry can wake after the previous call ended and rejoin the set.
  // It must not consume the new turn's submission deadline (#770).
  for (const entry of sequenceNumsPendingTranscription) {
    if (entry.seq >= firstSequence) return true;
  }
  return false;
}

// call after completed user input is submitted
export function clearPendingTranscriptions(): void {
  sequenceNumsPendingTranscription.clear();
}

// Get the current sequence number (useful for tracking which target element to associate with)
export function getCurrentSequenceNumber(): number {
  return sequenceNum;
}

export async function uploadAudioWithRetry(
  audioBlob: Blob,
  audioDurationMillis: number,
  precedingTranscripts: Record<number, string> = {},
  sessionId?: string,
  maxRetries: number = 3,
  captureTimestamp?: number,
  clientReceiveTimestamp?: number,
  inputType?: string,
  inputLabel?: string,
  onSequenceNumber?: (sequenceNumber: number) => void,
): Promise<number> {
  let retryCount = 0;
  let delay = 1000; // initial delay of 1 second
  const transcriptionStartTimestamp = Date.now();
  // The sequence identifies a spoken segment, not a network attempt. A retry
  // must keep its place before newer speech and must not leave the original
  // attempt blocking auto-submit until the pending timeout (#715).
  // Dictation updates this field's transcript map as later speech arrives.
  // Never send those later words as preceding context on a retry.
  const priorPhrases = { ...precedingTranscripts };
  const usedSequenceNumber = ++sequenceNum;
  const pending = { seq: usedSequenceNumber, timestamp: transcriptionStartTimestamp };

  // Log timing information if timestamps are available
  if (captureTimestamp) {
    logTranscriptionDelay(
      captureTimestamp, 
      clientReceiveTimestamp || null, 
      transcriptionStartTimestamp,
      {
        audioDurationMs: audioDurationMillis,
        audioBytes: audioBlob.size,
        sequenceNumber: usedSequenceNumber,
        inputType,
        inputLabel
      }
    );
  }

  const sleep = (ms: number) =>
    new Promise((resolve) => setTimeout(resolve, ms));

  while (retryCount < maxRetries) {
    // Refresh the timeout for each attempt, keeping just one entry per clip.
    pending.timestamp = Date.now();
    sequenceNumsPendingTranscription.add(pending);
    if (retryCount === 0 && onSequenceNumber) {
      try {
        onSequenceNumber(usedSequenceNumber);
      } catch (callbackError) {
        logger.error(
          "[TranscriptionModule] onSequenceNumber callback threw an error",
          callbackError
        );
      }
    }
    try {
      await uploadAudio(
        audioBlob,
        audioDurationMillis,
        priorPhrases,
        sessionId,
        captureTimestamp,
        transcriptionStartTimestamp,
        usedSequenceNumber,
        inputType,
        inputLabel
      );
      return usedSequenceNumber;
    } catch (error) {
      // check for timeout errors (30s on Heroku)
      if (
        error instanceof TypeError &&
        knownNetworkErrorMessages.includes(error.message)
      ) {
        logger.info(
          `Attempt ${retryCount + 1}/${maxRetries} failed. Retrying in ${
            delay / 1000
          } seconds...`
        );
        // An almost-timed-out upload can otherwise expire during backoff,
        // letting a newer phrase submit alone. Keep the final failure bounded.
        if (retryCount + 1 < maxRetries) pending.timestamp = Date.now();
        await sleep(delay);

        // Exponential backoff
        delay *= 2;

        retryCount++;
      } else {
        console.error("Unexpected error: ", error);
        // The conversation actor can reject a delayed failure from an older turn.
        StateMachineService.conversationActor.send({
          type: "saypi:transcribeFailed",
          requestSequence: usedSequenceNumber,
        });
        // Emit a specific failure event that UniversalDictationModule forwards to DictationMachine
        EventBus.emit("saypi:transcribeFailed");
        EventBus.emit("saypi:transcription:failed", {
          sequenceNumber: usedSequenceNumber,
        });
        throw error; // Re-throw non-network errors to exit the retry loop
      }
    }
  }

  logger.error("Max retries reached. Giving up.");
  StateMachineService.conversationActor.send({
    type: "saypi:transcribeFailed",
    requestSequence: usedSequenceNumber,
  });
  // Ensure DictationMachine leaves transcribing state on terminal failure
  EventBus.emit("saypi:transcribeFailed");
  EventBus.emit("saypi:transcription:failed", {
    sequenceNumber: usedSequenceNumber,
  });
  throw new Error("Max retries reached");
}

/**
 * Upload audio for refinement (Phase 2).
 * Uses UUID tracking instead of sequence numbers. No precedingTranscripts sent.
 * @param initialPrompt - Optional preceding refined text (last 500 chars) for incremental refinement context
 */
export async function uploadAudioForRefinement(
  audioBlob: Blob,
  audioDurationMillis: number,
  requestId: string,
  sessionId?: string,
  maxRetries: number = 3,
  initialPrompt?: string
): Promise<string> {
  let retryCount = 0;
  let delay = 1000; // initial delay of 1 second
  const transcriptionStartTimestamp = Date.now();

  // Emit refinement started event (moved to outer function to avoid multiple emissions on retry)
  EventBus.emit("saypi:refinement:started", {
    requestId,
    timestamp: transcriptionStartTimestamp,
    audioDurationMs: audioDurationMillis,
    audioBytes: audioBlob.size,
    hasInitialPrompt: !!initialPrompt,
    initialPromptLength: initialPrompt?.length || 0,
  });

  const sleep = (ms: number) =>
    new Promise((resolve) => setTimeout(resolve, ms));

  while (retryCount < maxRetries) {
    try {
      const transcriptionText = await uploadAudioForRefinementInternal(
        audioBlob,
        audioDurationMillis,
        requestId,
        sessionId,
        transcriptionStartTimestamp,
        initialPrompt
      );

      // Emit refinement-specific completion event
      EventBus.emit("saypi:refinement:completed", {
        requestId,
        text: transcriptionText,
      });

      return transcriptionText;
    } catch (error) {
      // check for timeout errors (30s on Heroku)
      if (
        error instanceof TypeError &&
        knownNetworkErrorMessages.includes(error.message)
      ) {
        logger.info(
          `[Refinement ${requestId}] Attempt ${retryCount + 1}/${maxRetries} failed. Retrying in ${
            delay / 1000
          } seconds...`
        );
        await sleep(delay);

        // Exponential backoff
        delay *= 2;

        retryCount++;
      } else {
        console.error(`[Refinement ${requestId}] Unexpected error:`, error);
        // Emit refinement-specific failure event
        EventBus.emit("saypi:refinement:failed", {
          requestId,
          error,
        });
        throw error; // Re-throw non-network errors to exit the retry loop
      }
    }
  }

  logger.error(`[Refinement ${requestId}] Max retries reached. Giving up.`);
  EventBus.emit("saypi:refinement:failed", {
    requestId,
    error: new Error("Max retries reached"),
  });
  throw new Error("Max retries reached");
}

/**
 * Internal refinement upload (bare-bones request).
 * No sequence numbers, precedingTranscripts, or acceptsMerge.
 * @param initialPrompt - Optional preceding refined text for incremental refinement context
 */
async function uploadAudioForRefinementInternal(
  audioBlob: Blob,
  audioDurationMillis: number,
  requestId: string,
  sessionId?: string,
  transcriptionStartTimestamp?: number,
  initialPrompt?: string
): Promise<string> {
  try {
    const chatbot = await ChatbotService.getChatbot();

    // Build minimal FormData (no sequence number, no messages, no acceptsMerge)
    const formData = new FormData();

    // Compress to WebM/Opus where supported (#414); no-op otherwise.
    const uploadBlob = await transcodeForUpload(audioBlob);

    let audioFilename = "audio.webm";
    if (uploadBlob.type === "audio/mp4") {
      audioFilename = "audio.mp4";
    } else if (uploadBlob.type === "audio/wav") {
      audioFilename = "audio.wav";
    }

    formData.append("audio", uploadBlob, audioFilename);
    formData.append("duration", (audioDurationMillis / 1000).toString());
    formData.append("requestId", requestId); // UUID for correlation

    if (sessionId) {
      formData.append("sessionId", sessionId);
    }

    // Add initial_prompt for incremental refinement context (O(n) optimization)
    // This provides context from previously refined text when only uploading new audio segments
    if (initialPrompt && initialPrompt.length > 0) {
      // Take last 500 chars to stay within API limits while providing useful context
      const truncatedPrompt = initialPrompt.slice(-500);
      formData.append("initial_prompt", truncatedPrompt);
      logger.debug(`[Refinement ${requestId}] Added initial_prompt: ${truncatedPrompt.length} chars`);
    }

    // Add minimal usage metadata
    try {
      const usageMeta = await buildUsageMetadata(chatbot);
      if (usageMeta.clientId) formData.append("clientId", usageMeta.clientId);
      if (usageMeta.version) formData.append("version", usageMeta.version);
      if (usageMeta.app) formData.append("app", usageMeta.app);
      if (usageMeta.language) formData.append("language", usageMeta.language);
      if (usageMeta.teamId) formData.append("teamId", usageMeta.teamId);
    } catch (error) {
      logger.warn(`[Refinement ${requestId}] Failed to add usage metadata:`, error);
    }

    // Get user preferences for transcription
    const preference = userPreferences.getCachedTranscriptionMode();
    if (preference) {
      formData.append("prefer", preference);
    }

    // Remove filler words if enabled
    const removeFiller = userPreferences.getCachedRemoveFillerWords();
    if (removeFiller) {
      formData.append("removeFillerWords", "true");
    }

    await appendVocabulary(formData);

    logger.debug(
      `[Refinement ${requestId}] Uploading ${(audioBlob.size / 1024).toFixed(2)}kb of audio`
    );

    const controller = new AbortController();
    const { signal } = controller;
    setTimeout(() => controller.abort(), TIMEOUT_MS);

    const startTime = Date.now();

    // Build URL params
    const usageMeta = await buildUsageMetadata(chatbot);
    const params = new URLSearchParams();
    if (usageMeta.app) params.set("app", usageMeta.app);
    if (usageMeta.language) params.set("language", usageMeta.language);

    const response = await callApi(
      `${config.apiServerUrl}/transcribe${params.toString() ? `?${params.toString()}` : ""}`,
      {
        method: "POST",
        body: formData,
        signal,
      }
    );

    if (!response.ok) {
      throw await apiErrorFromResponse(response);
    }

    const responseJson = await response.json();
    const endTime = Date.now();
    const transcriptionDurationMillis = endTime - startTime;
    const transcript = responseJson.text;
    const wc = transcript.split(" ").length;

    logger.debug(
      `[Refinement ${requestId}] Transcribed ${Math.round(
        audioDurationMillis / 1000
      )}s of audio into ${wc} words in ${Math.round(
        transcriptionDurationMillis / 1000
      )}s`
    );

    if (transcript.length === 0) {
      logger.warn(`[Refinement ${requestId}] Received empty transcription`);
    }

    return transcript;
  } catch (error) {
    logger.error(`[Refinement ${requestId}] Upload failed:`, error);
    throw error;
  }
}

/**
 * Transcribe one clip for the caller alone. Everything above announces its
 * result to the conversation and dictation machines, which can type or send it.
 * A spoken instruction must never end up in a chat or a text box, even if it is
 * cancelled and a call starts before the server answers.
 */
export async function transcribePrivately(
  audioBlob: Blob, audioDurationMillis: number, signal?: AbortSignal,
): Promise<string> {
  const chatbot = await ChatbotService.getChatbot();
  const body = await constructTranscriptionFormData(audioBlob, audioDurationMillis / 1000, [], undefined, chatbot);
  const { app, language } = await buildUsageMetadata(chatbot);
  const params = new URLSearchParams();
  if (app) params.set("app", app);
  if (language) params.set("language", language);
  const controller = new AbortController();
  const abort = () => controller.abort();
  signal?.addEventListener("abort", abort);
  const timer = setTimeout(abort, TIMEOUT_MS);
  try {
    if (signal?.aborted) abort();
    const query = params.toString();
    const response = await callApi(`${config.apiServerUrl}/transcribe${query && `?${query}`}`, {
      method: "POST", body, signal: controller.signal,
    });
    if (!response.ok) throw await apiErrorFromResponse(response);
    return (await response.json()).text;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
  }
}

async function uploadAudio(
  audioBlob: Blob,
  audioDurationMillis: number,
  precedingTranscripts: Record<number, string> = {},
  sessionId?: string,
  captureTimestamp?: number,
  transcriptionStartTimestamp?: number,
  sequenceNumber?: number,
  inputType?: string,
  inputLabel?: string
): Promise<void> {
  try {
    const resolvedSequenceNumber = sequenceNumber ?? (sequenceNum + 1);
    const messages = Object.entries(precedingTranscripts).map(
      ([seq, content]) => {
        return {
          role: "user",
          content: content,
          sequenceNumber: Number(seq),
        };
      }
    );

    let stepStartTime = Date.now();
    const chatbot = await ChatbotService.getChatbot();
    logStepDuration("ChatbotService.getChatbot (uploadAudio)", stepStartTime, 200, 500, {
      sequenceNumber: resolvedSequenceNumber,
      inputType,
      inputLabel
    });

    stepStartTime = Date.now();
    const formData = await constructTranscriptionFormData(
      audioBlob,
      audioDurationMillis / 1000,
      messages,
      sessionId,
      chatbot,
      resolvedSequenceNumber,
      inputType,
      inputLabel
    );
    logStepDuration("constructTranscriptionFormData (total)", stepStartTime, 200, 500, {
      audioDurationMs: audioDurationMillis,
      audioBytes: audioBlob.size,
      sequenceNumber: resolvedSequenceNumber,
      inputType,
      inputLabel,
      precedingTranscriptCount: messages.length
    });
    
    // Gather usage metadata once to build URL params safely
    const usageMeta = await buildUsageMetadata(chatbot);

    const controller = new AbortController();
    const { signal } = controller;

    setTimeout(() => controller.abort(), TIMEOUT_MS);

    const startTime = new Date().getTime();
    
    // Additional timing information for API request
    if (captureTimestamp && transcriptionStartTimestamp) {
      logApiRequestDelay(captureTimestamp, transcriptionStartTimestamp, startTime, {
        audioDurationMs: audioDurationMillis,
        audioBytes: audioBlob.size,
        sequenceNumber: resolvedSequenceNumber,
        inputType,
        inputLabel,
        precedingTranscriptCount: messages.length
      });
    }
    
    // Emit transcription started event for telemetry tracking
    EventBus.emit("saypi:transcribing", {
      sequenceNumber: resolvedSequenceNumber,
      timestamp: startTime,
      captureTimestamp: captureTimestamp,
      clientReceiveTimestamp: transcriptionStartTimestamp,
      apiRequestDelay: captureTimestamp ? (startTime - captureTimestamp) : undefined
    });
    
    const params = new URLSearchParams();
    if (usageMeta.app) params.set("app", usageMeta.app);
    if (usageMeta.language) params.set("language", usageMeta.language);

    const response = await callApi(
      `${config.apiServerUrl}/transcribe${params.toString() ? `?${params.toString()}` : ""}`,
      {
        method: "POST",
        body: formData,
        signal,
      }
    );

    if (!response.ok) {
      throw await apiErrorFromResponse(response);
    }

    emitTranscriptionServerTiming(response);

    const responseJson: TranscriptionResponse = await response.json();
    // Raw timeout responses can omit the echo. Always retire this request,
    // even if the server returned a different phrase number (#782).
    const seq = responseJson.sequenceNumber ?? resolvedSequenceNumber;
    transcriptionReceived(resolvedSequenceNumber);
    const endTime = new Date().getTime();
    const transcriptionDurationMillis = endTime - startTime;
    const transcript = responseJson.text;
    const wc = transcript.split(" ").length;
    const payload: TranscriptionResponse & { sequenceNumber: number } = {
      text: transcript,
      sequenceNumber: seq,
    };
    if (responseJson.hasOwnProperty("pFinishedSpeaking")) {
      payload.pFinishedSpeaking = responseJson.pFinishedSpeaking;
    }
    if (responseJson.hasOwnProperty("tempo")) {
      payload.tempo = responseJson.tempo;
    }
    if (responseJson.hasOwnProperty("merged")) {
      payload.merged = responseJson.merged;
    }
    if (responseJson.hasOwnProperty("responseAnalysis")) {
      payload.responseAnalysis = responseJson.responseAnalysis;
    }

    logger.debug(
      `Transcribed ${Math.round(
        audioDurationMillis / 1000
      )}s of audio into ${wc} words in ${Math.round(
        transcriptionDurationMillis / 1000
      )}s`
    );
    
    if (captureTimestamp) {
      const totalProcessingTime = endTime - captureTimestamp;
      logger.debug(
        `Total processing time from audio capture to transcription completion: ${Math.round(totalProcessingTime / 1000)}s`
      );
    }

    if (responseJson.text.length === 0) {
      StateMachineService.conversationActor.send({
        type: "saypi:transcribedEmpty",
        requestSequence: resolvedSequenceNumber,
      });
      EventBus.emit("saypi:transcribedEmpty");
      EventBus.emit("saypi:transcription:empty", {
        sequenceNumber: seq,
      });
    } else {
      StateMachineService.conversationActor.send({
        type: "saypi:transcribed",
        ...payload,
        requestSequence: resolvedSequenceNumber,
      });
      EventBus.emit("saypi:transcription:completed", payload);
      // no need to emit transcription:received event here, it's handled by transcriptionReceived function
    }
  } catch (error: unknown) {
    if (error instanceof ApiError) {
      // The server told us why it refused. Log its reason rather than a bare
      // status code, and where signing in is the remedy, prompt for it instead
      // of leaving the user with dictation that silently stopped working.
      logger.error(
        `Transcription refused (${error.status} ${error.code}): ` +
          `${error.detail ?? "no detail given"}` +
          (error.retryAfterSeconds !== null
            ? ` — retry after ${error.retryAfterSeconds}s`
            : ""),
      );
      if (error.isResolvedBySigningIn) {
        void promptSignInAfterRefusal();
      }
    } else if (error instanceof Error) {
      if (error.name === "AbortError") {
        logger.error("Fetch aborted due to timeout", error);
      } else {
        logger.error("An unexpected error occurred:", error);
      }
    } else {
      logger.error("Something thrown that is not an Error object:", error);
    }

    // re-throw the error if your logic requires it
    throw error;
  }
}

/**
 * Offer sign-in after the server refuses a request in a way an account fixes.
 *
 * Free usage works without an account, so the useful response to being refused
 * is "sign in", not "wait" — and saying nothing at all is the worst option,
 * since dictation just appears to stop working. Only ever a prompt: it never
 * blocks, and a failure to show it must not mask the original error.
 */
async function promptSignInAfterRefusal(): Promise<void> {
  try {
    const { getJwtManagerSync } = await import("./JwtManager");
    if (getJwtManagerSync().isAuthenticated()) {
      return; // Already signed in — signing in again is not the remedy.
    }
    const { getAuthPromptController } = await import("./auth/AuthPromptController");
    await getAuthPromptController().forceShowPrompt("soft-modal");
  } catch (promptError) {
    logger.debug("Could not surface the sign-in prompt", promptError);
  }
}

// (Local duplicate removed; using imported constructTranscriptionFormData)
