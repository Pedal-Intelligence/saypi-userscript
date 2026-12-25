import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { callApi } from "../../src/ApiClient";
import { requestEdit } from "../../src/voice-edit/editApi";

vi.mock("../../src/ApiClient", () => ({ callApi: vi.fn() }));
vi.mock("../../src/ConfigModule.js", () => ({ config: { apiServerUrl: "https://api.example.test" } }));
vi.mock("../../src/usage/UsageMetadata", () => ({
  buildUsageMetadata: async () => ({ app: "web", language: "de" }),
}));
const api = vi.mocked(callApi);
const reply = (status: number, body: unknown) => api.mockResolvedValue(new Response(JSON.stringify(body), { status }));

beforeEach(() => { api.mockReset(); });
afterEach(() => { vi.useRealTimers(); });

it("sends the text and instruction, with a language only for speech", async () => {
  reply(200, { text: "Short." });
  expect(await requestEdit({ text: "Long.", instruction: "kürzer", spoken: true })).toBe("Short.");
  const [url, options] = api.mock.calls[0] as [string, RequestInit];
  expect(url).toBe("https://api.example.test/edit");
  expect(options.method).toBe("POST");
  expect(JSON.parse(options.body as string)).toEqual({ text: "Long.", instruction: "kürzer", app: "web", language: "de" });
  reply(200, { text: "" });
  expect(await requestEdit({ text: "Long.", instruction: "Shorter", spoken: false })).toBe("");
  expect(JSON.parse(api.mock.calls[1][1]!.body as string)).toEqual({ text: "Long.", instruction: "Shorter", app: "web" });
});

it.each([
  [401, "signedOut"], [403, "signedOut"], [413, "failed"], [422, "failed"], [429, "limit"], [502, "failed"], [503, "failed"],
])("explains %i as %s", async (status, problem) => {
  reply(status, { detail: "no" });
  await expect(requestEdit({ text: "a", instruction: "b", spoken: false })).rejects.toMatchObject({ problem });
});

it("never treats an odd answer or a lost connection as an edit", async () => {
  reply(200, { result: "x" });
  await expect(requestEdit({ text: "a", instruction: "b", spoken: false })).rejects.toMatchObject({ problem: "failed" });
  api.mockRejectedValue(new TypeError("Failed to fetch"));
  await expect(requestEdit({ text: "a", instruction: "b", spoken: false })).rejects.toMatchObject({ problem: "failed" });
});

it("gives up on a server that never answers", async () => {
  vi.useFakeTimers();
  api.mockReturnValue(new Promise(() => {}));
  const request = expect(requestEdit({ text: "a", instruction: "b", spoken: false })).rejects.toMatchObject({ problem: "failed" });
  await vi.advanceTimersByTimeAsync(30_000);
  await request;
});
