import { cleanup, render } from "@testing-library/preact";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { GeneralPanel } from "../../../entrypoints/settings/tabs/general/GeneralPanel";
import { setupListenVoice } from "../../../entrypoints/settings/tabs/general/listenVoice";

const mocks = vi.hoisted(() => ({
  voices: [] as any[], signedIn: true, stored: {} as Record<string, unknown>, failing: false, changed: () => {},
}));
vi.mock("../../../src/listen/speech", () => ({ getListenVoices: async () => mocks.voices }));
vi.mock("../../../entrypoints/settings/shared/auth-sync", () => ({
  isSettingsAuthenticated: () => mocks.signedIn,
  onSettingsAuthChange: (listener: () => void) => { mocks.changed = listener; },
}));
vi.mock("../../../entrypoints/settings/shared/storage", () => ({
  getStoredValue: async (key: string, fallback: unknown) => mocks.stored[key] ?? fallback,
  setStoredValue: async (key: string, value: unknown) => {
    if (mocks.failing) throw new Error("full");
    mocks.stored[key] = value;
  },
}));

beforeEach(() => {
  Object.assign(mocks, { signedIn: true, stored: {}, failing: false, voices: [
    { id: "paola", name: "Paola", section: "hd", recommended: true },
    { id: "nova", name: "Nova", section: "everyday" },
    { id: "old", name: "Old", section: "everyday", deprecated: true },
  ] });
});
afterEach(cleanup);

async function show() {
  const { container } = render(<GeneralPanel />);
  await setupListenVoice(container as HTMLElement);
  await new Promise(resolve => setTimeout(resolve));
  const row = container.querySelector<HTMLElement>("#listen-voice-preference")!;
  const select = row.querySelector("select")!;
  return {
    row, select, note: row.querySelector<HTMLElement>("#listen-voice-note")!,
    choose: async (id: string) => {
      select.value = id;
      select.dispatchEvent(new window.Event("change"));
      await new Promise(resolve => setTimeout(resolve));
    },
  };
}

it("starts with the recommended everyday voice and keeps HD voices apart", async () => {
  const { row, select, note } = await show();
  expect(row.hidden).toBe(false);
  expect(select.value).toBe("");
  expect([...select.querySelectorAll("optgroup")].map(group => [group.label, [...group.children].map(o => o.textContent)]))
    .toEqual([["voicesShelfEveryday", ["Nova"]], ["voicesShelfHd", ["Paola"]]]);
  expect(note.hidden).toBe(true);
});

it("saves a choice, and says what an HD voice costs", async () => {
  const { note, choose } = await show();
  await choose("paola");
  expect(mocks.stored.listenVoiceId).toBe("paola");
  expect(note.hidden).toBe(false);
  await choose("");
  expect(mocks.stored.listenVoiceId).toBe("");
  expect(note.hidden).toBe(true);
});

it("counts a costly voice as HD whatever shelf it is on", async () => {
  mocks.voices.push({ id: "maeve", name: "Maeve", section: "language", price_per_thousand_chars_in_credits: 2000 });
  const { select, note, choose } = await show();
  expect([...select.querySelectorAll("optgroup")].map(group => group.childElementCount)).toEqual([1, 2]);
  await choose("maeve");
  expect(note.hidden).toBe(false);
});

it("goes back if the choice couldn't be saved", async () => {
  const { select, choose } = await show();
  mocks.failing = true;
  await choose("nova");
  expect(select.value).toBe("");
});

it("shows the default once a chosen voice is gone", async () => {
  mocks.stored.listenVoiceId = "vanished";
  expect((await show()).select.value).toBe("");
});

it("follows signing in and out", async () => {
  mocks.stored.listenVoiceId = "nova";
  mocks.signedIn = false;
  const { select } = await show();
  expect(select.disabled).toBe(true);
  mocks.signedIn = true;
  mocks.changed();
  await vi.waitFor(() => expect(select.value).toBe("nova"));
  expect(select.disabled).toBe(false);
});
