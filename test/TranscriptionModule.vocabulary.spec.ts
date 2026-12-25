import { beforeEach, describe, expect, it, vi } from "vitest";
import { callApi } from "../src/ApiClient";
import { ChatbotService } from "../src/chatbots/ChatbotService";
import { TERMS_KEY } from "../src/dictionary/store";
import { deserializeFormData, serializeFormData } from "../src/utils/ApiRequestSerializer";

vi.mock("../src/ApiClient", () => ({ callApi: vi.fn() }));
vi.mock("../src/StateMachineService.js", () => ({ default: { conversationActor: { send: vi.fn() } } }));
vi.mock("../src/usage/ClientIdManager", () => ({ getClientId: vi.fn().mockResolvedValue("client") }));
vi.mock("../src/usage/VersionManager", () => ({ getExtensionVersion: () => "1.2.3-test" }));
vi.mock("../src/JwtManager", () => ({ getJwtManagerSync: () => ({ isAuthenticated: () => false, getClaims: () => null }) }));
vi.mock("../src/prefs/PreferenceModule", () => ({
  UserPreferenceModule: {
    getInstance: () => ({
      getCachedLanguage: () => "en", getCachedTranscriptionMode: () => null,
      getCachedDiscretionaryMode: () => false, getCachedRemoveFillerWords: () => false,
    }),
  },
}));
vi.mock("../src/chatbots/ChatbotService", () => ({ ChatbotService: { getChatbot: vi.fn() } }));
vi.mock("../src/ConfigModule.js", () => ({ config: { apiServerUrl: "http://api.example.com" } }));

const clip = () => new Blob(["test"], { type: "audio/webm" });

// Conversation and dictation share one upload. They differ in the two input
// fields. Refinement builds its own request.
const uploads = {
  conversation: (m: any) => m.uploadAudioWithRetry(clip(), 1000, {}),
  dictation: (m: any) =>
    m.uploadAudioWithRetry(clip(), 1000, {}, "session", 1, undefined, undefined, "text", "Message"),
  refinement: (m: any) => m.uploadAudioForRefinement(clip(), 1000, "request-id"),
};

describe.each(Object.entries(uploads))("%s upload", (_name, upload) => {
  beforeEach(() => {
    vi.mocked(callApi).mockReset().mockResolvedValue(new Response(JSON.stringify({ text: "ok", sequenceNumber: 1 })));
    vi.mocked(ChatbotService.getChatbot).mockResolvedValue({
      getID: () => "web", getNickname: async () => null, getName: () => "Web",
    } as any);
  });

  const sent = async (terms: unknown) => {
    await (globalThis as any).chrome.storage.local.set({ [TERMS_KEY]: terms });
    await upload(await import("../src/TranscriptionModule"));
    expect(callApi).toHaveBeenCalledTimes(1);
    return vi.mocked(callApi).mock.calls[0][1]!.body as FormData;
  };

  it("sends the user's words, which survive the trip through the background", async () => {
    const body = await sent(["Cadogan", "Siobhán"]);
    expect(body.getAll("vocabulary")).toEqual(['["Cadogan","Siobhán"]']);
    body.delete("audio");
    expect(deserializeFormData(await serializeFormData(body)).get("vocabulary")).toBe('["Cadogan","Siobhán"]');
  });

  it("sends nothing for an empty dictionary", async () => {
    expect((await sent([])).has("vocabulary")).toBe(false);
  });
});
