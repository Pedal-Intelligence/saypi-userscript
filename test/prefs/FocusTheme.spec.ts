import { afterEach, expect, it, vi } from "vitest";

type Stored = Record<string, unknown>;
type ReadTheme = (done: (items: Stored) => void) => void;

async function startPreferences(readTheme?: ReadTheme) {
  const values: Stored = { prefs_migration_completed: true };
  vi.stubGlobal("chrome", {
    storage: {
      local: {
        get: (keys: string[], done: (items: Stored) => void) => {
          if (keys[0] === "theme" && readTheme) readTheme(done);
          else done({ ...values });
        },
        set: (items: Stored, done: () => void) => { Object.assign(values, items); done(); },
      },
      onChanged: { addListener: vi.fn() },
    },
    runtime: { onMessage: { addListener: vi.fn() } },
  });
  const { UserPreferenceModule } = await import("../../src/prefs/PreferenceModule");
  const prefs = UserPreferenceModule.getInstance();
  await new Promise((resolve) => setTimeout(resolve, 0));
  return prefs;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

it("keeps the default separate from a saved light theme after cache priming (#685)", async () => {
  const prefs = await startPreferences();
  expect(await prefs.getTheme()).toBe("light");
  expect(await prefs.getTheme("system")).toBe("system");
  await prefs.setTheme("light");
  expect(await prefs.getTheme("system")).toBe("light");
});

it("keeps a user's newer choice when startup reads finish late", async () => {
  const reads: ((items: Stored) => void)[] = [];
  const prefs = await startPreferences((done) => reads.push(done));
  const pending = prefs.getTheme("system");
  await prefs.setTheme("light");
  expect(reads.length).toBeGreaterThan(0);
  for (const done of reads) done({ theme: "dark" });
  expect(await pending).toBe("light");
  expect(await prefs.getTheme("system")).toBe("light");
});
