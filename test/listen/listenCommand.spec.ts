import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { browser } from "wxt/browser";
import { LISTEN } from "../../src/listen/contract";
import { installListen } from "../../src/svc/listenCommand";
import { mockUserAgent, restoreUserAgent } from "../settings/setup";

vi.mock("../../src/i18n", () => ({ default: (key: string) => key }));
const api = browser as any;
const before = { tabs: api.tabs, contextMenus: api.contextMenus };
const send = vi.fn(async (..._: unknown[]) => true);
const create = vi.fn();
let pressed: (tab?: object) => Promise<void>;

beforeEach(() => {
  send.mockClear();
  create.mockClear();
  api.contextMenus = { create };
  api.tabs = { sendMessage: send, query: async () => [{ id: 9 }] };
});
afterEach(() => { Object.assign(api, before); restoreUserAgent(); });
const install = () => installListen({
  on: (name, handler) => { expect(name).toBe("listen"); pressed = handler as typeof pressed; },
});

it("passes the shortcut to the page in front, and to no embedded frame", async () => {
  install();
  await pressed({ id: 4 });
  expect(send).toHaveBeenCalledWith(4, { type: LISTEN }, { frameId: 0 });
  await pressed();
  expect(send).toHaveBeenLastCalledWith(9, { type: LISTEN }, { frameId: 0 });
  send.mockRejectedValueOnce(new Error("Receiving end does not exist"));
  await expect(pressed({ id: 4 })).resolves.toBeUndefined();
});

it("adds its menu item to selected text, and passes on what the browser says is selected", async () => {
  const listen = install();
  listen.addMenuItem();
  expect(create).toHaveBeenCalledWith(expect.objectContaining({ id: "listen", title: "listenTitle", contexts: ["selection"] }));
  expect(listen.menuClicked({ menuItemId: "start-dictation" } as any, { id: 4 } as any)).toBe(false);
  expect(listen.menuClicked({ menuItemId: "listen", selectionText: "words", frameId: 3 } as any, { id: 4 } as any)).toBe(true);
  await vi.waitFor(() => expect(send).toHaveBeenCalledWith(4, { type: LISTEN, fromMenu: true, selection: "words" }, { frameId: 0 }));
});

it("offers nothing in Safari, which has no player outside the page", () => {
  mockUserAgent("Mozilla/5.0 (Macintosh) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15");
  install().addMenuItem();
  expect(create).not.toHaveBeenCalled();
});
