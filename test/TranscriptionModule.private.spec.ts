import { beforeEach, expect, it, vi } from "vitest";
import { callApi } from "../src/ApiClient";
import EventBus from "../src/events/EventBus.js";
import StateMachineService from "../src/StateMachineService.js";
import { transcribePrivately } from "../src/TranscriptionModule";

vi.mock("../src/ApiClient", () => ({ callApi: vi.fn() }));
vi.mock("../src/ConfigModule.js", () => ({ config: { apiServerUrl: "https://api.example.test" } }));
vi.mock("../src/StateMachineService.js", () => ({ default: { conversationActor: { send: vi.fn() } } }));
vi.mock("../src/TranscriptionForm", () => ({ constructTranscriptionFormData: vi.fn(async () => new FormData()) }));
vi.mock("../src/usage/UsageMetadata", () => ({ buildUsageMetadata: async () => ({ app: "web", language: "en" }) }));
vi.mock("../src/chatbots/ChatbotService", () => ({ ChatbotService: { getChatbot: async () => ({}) } }));
const api = vi.mocked(callApi);
const clip = new Blob(["x"]);

beforeEach(() => { api.mockReset(); });

it.each([
  ["words", 200, { text: "make it shorter", sequenceNumber: 0 }],
  ["silence", 200, { text: "" }],
  ["a refusal", 429, { detail: "slow down" }],
])("keeps %s from the chat and from dictation", async (_, status, body) => {
  api.mockResolvedValue(new Response(JSON.stringify(body), { status }));
  const emit = vi.spyOn(EventBus, "emit");
  const result = transcribePrivately(clip, 900);
  if (status === 200) expect(await result).toBe((body as { text: string }).text);
  else await expect(result).rejects.toMatchObject({ status });
  expect(api.mock.calls[0][0]).toBe("https://api.example.test/transcribe?app=web&language=en");
  expect(emit).not.toHaveBeenCalled();
  expect(StateMachineService.conversationActor.send).not.toHaveBeenCalled();
  emit.mockRestore();
});

it("stops the upload when the caller cancels", async () => {
  const cancel = new AbortController();
  api.mockImplementation((_, options) => new Promise((_resolve, reject) => {
    options!.signal!.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
    cancel.abort();
  }));
  await expect(transcribePrivately(clip, 900, cancel.signal)).rejects.toMatchObject({ name: "AbortError" });
});
