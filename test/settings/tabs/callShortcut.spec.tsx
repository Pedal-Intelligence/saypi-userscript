import { cleanup, render } from "@testing-library/preact";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { browser } from "wxt/browser";
import { GeneralPanel } from "../../../entrypoints/settings/tabs/general/GeneralPanel";
import { setupCallShortcut } from "../../../entrypoints/settings/tabs/general/callShortcut";
import { mockUserAgent, restoreUserAgent } from "../setup";

const api = browser as any;
const CHROME = "Mozilla/5.0 (Windows NT 10.0) AppleWebKit/537.36 Chrome/140.0 Safari/537.36";
let create: any;

beforeEach(() => {
  create = vi.fn(async () => ({}));
  api.tabs.create = create;
  mockUserAgent(CHROME);
});
afterEach(() => { cleanup(); delete api.commands; delete api.tabs.create; restoreUserAgent(); });

async function show(commands: object | undefined) {
  if (commands) api.commands = commands;
  const { container } = render(<GeneralPanel />);
  await setupCallShortcut(container as HTMLElement);
  const find = (id: string) => container.querySelector<HTMLElement>(`#${id}`)!;
  return { row: find("call-shortcut-preference"), keys: find("call-shortcut-keys"),
    change: find("call-shortcut-change"), help: find("call-shortcut-firefox") };
}
const assigned = (shortcut: string) => ({ getAll: vi.fn(async () => [{ name: "toggle-call", shortcut }]) });

it("shows the keys the browser assigned and refreshes them on return", async () => {
  const commands = assigned("Alt+Shift+M");
  const { row, keys } = await show(commands);
  expect(row.hidden).toBe(false);
  expect(keys.textContent).toBe("Alt+Shift+M");
  expect(keys.hasAttribute("data-i18n")).toBe(false);
  commands.getAll.mockResolvedValue([{ name: "toggle-call", shortcut: "Ctrl+Shift+9" }]);
  document.dispatchEvent(new window.Event("visibilitychange"));
  await vi.waitFor(() => expect(keys.textContent).toBe("Ctrl+Shift+9"));
});

it("lists the voice edit shortcut where the browser has it", async () => {
  const { row } = await show({ getAll: async () => [
    { name: "toggle-call", shortcut: "Alt+Shift+M" }, { name: "edit-selection", shortcut: "Alt+Shift+E" },
  ] });
  const edit = row.querySelector<HTMLElement>("#edit-shortcut")!;
  expect(edit.hidden).toBe(false);
  expect(edit.querySelector("kbd")!.textContent).toBe("Alt+Shift+E");
  cleanup();
  const without = await show(assigned("Alt+Shift+M"));
  expect(without.row.querySelector<HTMLElement>("#edit-shortcut")!.hidden).toBe(true);
});

it("lists the Listen shortcut too", async () => {
  const { row } = await show({ getAll: async () => [
    { name: "toggle-call", shortcut: "Alt+Shift+M" }, { name: "listen", shortcut: "" },
  ] });
  const listen = row.querySelector<HTMLElement>("#listen-shortcut")!;
  expect(listen.hidden).toBe(false);
  expect(listen.querySelector("kbd")!.textContent).toBe("shortcutNotSet");
  expect(row.querySelector<HTMLElement>("#edit-shortcut")!.hidden).toBe(true);
});

it("says when nothing is assigned", async () => {
  const { keys } = await show(assigned(""));
  expect(keys.textContent).toBe("shortcutNotSet");
});

it.each([
  [CHROME, "chrome://extensions/shortcuts"],
  [`${CHROME} Edg/140.0`, "edge://extensions/shortcuts"],
])("opens the browser's own shortcuts page", async (agent, url) => {
  mockUserAgent(agent);
  const { change, help } = await show(assigned("Alt+Shift+M"));
  change.click();
  expect(create).toHaveBeenCalledWith({ url });
  expect(help.hidden).toBe(true);
});

it("uses Firefox's shortcuts page where it can be opened, and explains the way where it can't", async () => {
  mockUserAgent("Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0");
  const openShortcutSettings = vi.fn(async () => {});
  const recent = await show({ ...assigned("Alt+Shift+M"), openShortcutSettings });
  recent.change.click();
  expect(openShortcutSettings).toHaveBeenCalledOnce();
  expect(recent.help.hidden).toBe(true);
  cleanup();
  const older = await show(assigned("Alt+Shift+M"));
  expect(older.change.hidden).toBe(true);
  expect(older.help.hidden).toBe(false);
  expect(create).not.toHaveBeenCalled();
});

it("stays hidden where there are no extension shortcuts", async () => {
  expect((await show(undefined)).row.hidden).toBe(true);
});
