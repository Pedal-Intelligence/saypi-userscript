import { afterEach, beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ signedIn: true, call: vi.fn() }));
vi.mock("../../src/ApiClient", () => ({ callApi: mocks.call }));
vi.mock("../../src/ConfigModule", () => ({ config: { apiServerUrl: "https://api.saypi.ai" } }));
vi.mock("../../src/auth/signedIn", () => ({ isSignedIn: async () => mocks.signedIn }));

import { createSpeechSource } from "../../src/listen/speech";

const VOICES = [{ id: "nova", name: "Nova", lang: "en", section: "everyday", recommended: true, price: 1, powered_by: "OpenAI" }];
let answers: Record<string, number>;
const reply = (status: number, body: unknown = {}) => ({
  ok: status < 400, status, statusText: "", json: async () => body, headers: new Headers(),
});
const requests = (method: string) => mocks.call.mock.calls.filter(([, init]) => init?.method === method)
  .map(([url, init]) => ({ url, body: JSON.parse(init.body) }));

beforeEach(() => {
  vi.useFakeTimers();
  mocks.signedIn = true;
  answers = { POST: 200, PUT: 200 };
  mocks.call.mockReset().mockImplementation(async (url: string, init?: RequestInit) =>
    init?.method ? reply(answers[init.method] ?? 200) : reply(url.includes("/voices") ? 200 : 404, VOICES));
  vi.spyOn(chrome.storage.local, "get").mockImplementation((async () => ({})) as any);
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

it("uses the existing stream endpoints: one POST with the text, one PUT to say that is all", async () => {
  const source = createSpeechSource(["One.", "Two."], "en-IE");
  const url = await source.prepare(0);
  expect(url).toMatch(/^https:\/\/api\.saypi\.ai\/speak\/[\da-f-]{36}\/stream/);
  const id = /speak\/([\da-f-]{36})/.exec(url)![1];
  const [post] = requests("POST"), [put] = requests("PUT");
  expect(post).toMatchObject({ url: expect.stringContaining(`/speak/${id}/stream`), body: { text: "One.", voice: "nova", lang: "en-IE" } });
  expect(put).toMatchObject({ url: expect.stringContaining(`/speak/${id}/stream`), body: { text: "" } });
  expect(requests("POST")).toHaveLength(1);
});

it("reuses a part it has, until the server has let go of it", async () => {
  const source = createSpeechSource(["One.", "Two."], "en");
  const [first, same] = await Promise.all([source.prepare(0), source.prepare(0)]);
  expect(same).toBe(first);
  await vi.advanceTimersByTimeAsync(26 * 60_000);
  expect(await source.prepare(0)).not.toBe(first);
  source.forget(0);
  await source.prepare(0);
  expect(requests("POST")).toHaveLength(3);
});

it("tells no allowance, no session and no luck apart, and can be asked again", async () => {
  const source = createSpeechSource(["One."], "en");
  answers.POST = 429;
  await expect(source.prepare(0)).rejects.toMatchObject({ problem: "outOfCredit" });
  answers.POST = 500;
  await expect(source.prepare(0)).rejects.toMatchObject({ problem: "failed" });
  mocks.signedIn = false;
  await expect(source.prepare(0)).rejects.toMatchObject({ problem: "signedOut" });
  answers.POST = 200;
  await expect(source.prepare(0)).resolves.toContain("/speak/");
});
