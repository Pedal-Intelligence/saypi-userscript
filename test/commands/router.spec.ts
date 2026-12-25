import { expect, it, vi } from "vitest";
import { createCommandRouter } from "../../src/svc/commands/router";

function setup(commands: Array<{ name: string; shortcut: string }> = []) {
  let press!: (name: string) => void;
  const router = createCommandRouter({
    onCommand: { addListener: listener => { press = listener; } },
    getAll: async () => commands,
  });
  return { router, press };
}

it("listens at once, before any handler exists, so the key press that wakes the worker counts", () => {
  const addListener = vi.fn();
  createCommandRouter({ onCommand: { addListener } });
  expect(addListener).toHaveBeenCalledOnce();
});

it("ignores a held key until the first press is finished, then accepts another", async () => {
  const { router, press } = setup();
  let finish!: () => void;
  const handler = vi.fn(() => new Promise<void>(resolve => { finish = resolve; }));
  router.on("toggle-call", handler);
  press("toggle-call");
  press("toggle-call");
  expect(handler).toHaveBeenCalledOnce();
  finish();
  await vi.waitFor(() => {
    press("toggle-call");
    expect(handler).toHaveBeenCalledTimes(2);
  });
});

it("keeps working after a handler fails, and ignores unknown commands", async () => {
  const { router, press } = setup();
  const handler = vi.fn().mockRejectedValueOnce(new Error("tab gone")).mockResolvedValue(undefined);
  router.on("toggle-call", handler);
  press("something-else");
  expect(handler).not.toHaveBeenCalled();
  press("toggle-call");
  await vi.waitFor(() => {
    press("toggle-call");
    expect(handler).toHaveBeenCalledTimes(2);
  });
});

it("reports the keys the browser assigned, and nothing without the API", async () => {
  expect(await setup([{ name: "toggle-call", shortcut: "Alt+Shift+M" }]).router.keys("toggle-call")).toBe("Alt+Shift+M");
  expect(await setup([{ name: "toggle-call", shortcut: "" }]).router.keys("toggle-call")).toBe("");
  expect(await createCommandRouter(undefined).keys("toggle-call")).toBe("");
});

it("refuses a second handler for one command", () => {
  const { router } = setup();
  router.on("toggle-call", vi.fn());
  expect(() => router.on("toggle-call", vi.fn())).toThrow();
});
