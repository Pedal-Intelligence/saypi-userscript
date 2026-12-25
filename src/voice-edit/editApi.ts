import { apiErrorFromResponse } from "../ApiError";
import { callApi } from "../ApiClient";
import { config } from "../ConfigModule.js";
import { buildUsageMetadata } from "../usage/UsageMetadata";
import { VoiceEditError } from "./contract";

/** The server gives up after about 20 seconds. */
const TIMEOUT_MS = 30_000;

export interface EditRequest {
  text: string;
  instruction: string;
  /** The instruction was spoken, so the user's language helps to understand it. */
  spoken: boolean;
}

/**
 * Ask the server to change `text` as instructed. Never log either of them, or
 * the reply. Rejects with a VoiceEditError, in which case nothing was edited.
 */
export async function requestEdit({ text, instruction, spoken }: EditRequest): Promise<string> {
  const { app, language } = await buildUsageMetadata();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new VoiceEditError("failed")), TIMEOUT_MS);
  });
  try {
    return await Promise.race([timeout, send({ text, instruction, app, ...(spoken && { language }) })]);
  } catch (error) {
    throw error instanceof VoiceEditError ? error : new VoiceEditError("failed");
  } finally {
    clearTimeout(timer);
  }
}

async function send(body: object): Promise<string> {
  // Goes through the worker, so the page's security policy doesn't apply.
  const response = await callApi(`${config.apiServerUrl}/edit`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    const { status } = await apiErrorFromResponse(response);
    throw new VoiceEditError(status === 401 || status === 403 ? "signedOut" : status === 429 ? "limit" : "failed");
  }
  const reply = await response.json();
  // An empty string is a real answer: the user asked to delete the text.
  if (typeof reply?.text !== "string") throw new VoiceEditError("failed");
  return reply.text;
}
