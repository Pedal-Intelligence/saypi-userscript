import { afterEach, expect, it, vi } from "vitest";

const log = vi.hoisted(() => ({ log: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }));
vi.mock("../../src/LoggingModule.js", () => ({ logger: log }));
afterEach(() => vi.unstubAllGlobals());

it("never logs a dictionary change, which also reaches the offscreen page", async () => {
  const addListener = vi.fn();
  vi.stubGlobal("chrome", { runtime: { id: "ext", onMessage: { addListener }, sendMessage: vi.fn() } });
  const { setupMessageListener } = await import("../../src/offscreen/media_coordinator");
  setupMessageListener();
  expect(addListener).toHaveBeenCalled();
  for (const [listener] of addListener.mock.calls) {
    listener({ type: "saypi:dictionary-change", op: "add", terms: ["Siobhan"] }, { id: "ext" }, vi.fn());
  }
  expect(JSON.stringify(Object.values(log).map(level => level.mock.calls))).not.toContain("Siobhan");
});
