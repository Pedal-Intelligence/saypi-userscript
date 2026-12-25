import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { browser } from "wxt/browser";
import { installVoiceEdit } from "../../src/svc/voiceEditCommand";
import { EDIT_FIELD_SENSITIVE, EDIT_SELECTION } from "../../src/voice-edit/contract";

vi.mock("../../src/i18n", () => ({ default: (key: string) => key }));
const api = browser as any;
const before = { offscreen: api.offscreen, tabs: api.tabs, contextMenus: api.contextMenus, runtime: api.runtime };
let press: (tab?: object) => Promise<void>;
let activated: () => void;
const send = vi.fn(async (..._: unknown[]) => true);
const menus = { create: vi.fn(), update: vi.fn(async (..._: unknown[]) => {}) };

beforeEach(() => {
  send.mockClear();
  menus.create.mockClear();
  menus.update.mockClear();
  api.runtime = { id: "ext" };
  api.contextMenus = menus;
  api.tabs = {
    sendMessage: send, query: async () => [{ id: 9 }],
    onActivated: { addListener: (listener: () => void) => { activated = listener; } },
  };
});
afterEach(() => { Object.assign(api, before); });

const install = () => installVoiceEdit({
  on: (name, handler) => { expect(name).toBe("edit-selection"); press = handler as typeof press; },
});

it("sends the shortcut to the page in front and to no embedded frame", async () => {
  install();
  await press({ id: 4 });
  expect(send).toHaveBeenCalledWith(4, { type: EDIT_SELECTION, inFrame: false }, { frameId: 0 });
  await press();
  expect(send).toHaveBeenLastCalledWith(9, expect.anything(), { frameId: 0 });
});

it("says nothing on a page it can't run on", async () => {
  install();
  send.mockRejectedValueOnce(new Error("Receiving end does not exist"));
  await expect(press({ id: 4 })).resolves.toBeUndefined();
});

it("adds a menu item to text boxes only, and knows its own clicks", async () => {
  const edit = install();
  edit.addMenuItem();
  expect(menus.create).toHaveBeenCalledWith(expect.objectContaining({
    id: "edit-selection", title: "voiceEditTitle", contexts: ["editable"],
  }));
  expect(edit.menuClicked({ menuItemId: "start-dictation" } as any, { id: 4 } as any)).toBe(false);
  expect(send).not.toHaveBeenCalled();
  expect(edit.menuClicked({ menuItemId: "edit-selection", frameId: 3 } as any, { id: 4 } as any)).toBe(true);
  await vi.waitFor(() => expect(send).toHaveBeenCalledWith(4, { type: EDIT_SELECTION, inFrame: true }, { frameId: 0 }));
});

it("hides the item in sensitive fields of the tab in front, until another tab is", () => {
  const edit = install();
  const from = (active: boolean, id = "ext") => ({ id, tab: { active } }) as any;
  expect(edit.message({ type: EDIT_FIELD_SENSITIVE, sensitive: true }, from(false))).toBe(true);
  edit.message({ type: EDIT_FIELD_SENSITIVE, sensitive: true }, from(true, "another"));
  expect(menus.update).not.toHaveBeenCalled();
  edit.message({ type: EDIT_FIELD_SENSITIVE, sensitive: true }, from(true));
  expect(menus.update).toHaveBeenLastCalledWith("edit-selection", { visible: false });
  activated();
  expect(menus.update).toHaveBeenLastCalledWith("edit-selection", { visible: true });
  expect(edit.message({ type: "other" }, from(true))).toBe(false);
});

it("works where there is no context menu, as on phones", () => {
  delete api.contextMenus;
  const edit = install();
  expect(() => edit.addMenuItem()).not.toThrow();
});

it.each<[string, object | undefined, boolean]>([["denied", {}, true], ["prompt", {}, false], ["denied", undefined, false]])(
  "tells the page if our microphone is blocked (%s, offscreen %j)", async (state, offscreen, microphoneBlocked) => {
    install();
    api.offscreen = offscreen;
    vi.stubGlobal("navigator", { permissions: { query: async () => ({ state }) } });
    try {
      await press({ id: 4 });
      const message = { type: EDIT_SELECTION, inFrame: false, ...(microphoneBlocked && { microphoneBlocked }) };
      expect(send).toHaveBeenCalledWith(4, message, { frameId: 0 });
    } finally {
      vi.unstubAllGlobals();
    }
  });
