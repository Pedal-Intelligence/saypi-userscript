import { expect, it, vi } from "vitest";
import { returnToSettings } from "../../src/svc/settingsReturn";
const settings = "chrome-extension://example/settings.html";
const auth = "https://login.example.com";
function fixture() {
  return {
    query: vi.fn(async () => [
      { id: 1, url: settings, windowId: 7 },
      { id: 2, url: settings, windowId: 8 },
    ]),
    get: vi.fn(async (id: number) => ({ id, url: auth + "/auth/done" })),
    update: vi.fn(async () => {}),
    create: vi.fn(async () => {}),
    remove: vi.fn(async () => {}),
  };
}
it("focuses the originating Settings tab before closing only the login tab", async () => {
  const tabs = fixture();
  await returnToSettings(tabs, settings, auth, { settingsId: 2, loginId: 4 });
  expect(tabs.update).toHaveBeenCalledWith(2, { active: true });
  expect(tabs.query).toHaveBeenCalledWith({ url: settings });
  expect(tabs.remove.mock.calls).toEqual([[4]]);
  expect(tabs.update.mock.invocationCallOrder[0]).toBeLessThan(
    tabs.remove.mock.invocationCallOrder[0],
  );
});
it("reopens Account if Settings went away and leaves a repurposed login tab alone", async () => {
  const tabs = fixture();
  tabs.query.mockResolvedValue([]);
  tabs.get.mockResolvedValue({ id: 4, url: "https://another.example.com/" });
  await returnToSettings(tabs, settings, auth, { settingsId: 1, loginId: 4 });
  expect(tabs.create).toHaveBeenCalledWith({
    url: settings + "#account",
    active: true,
  });
  expect(tabs.remove).not.toHaveBeenCalled();
});
it("never guesses which tab to close on a legacy return", async () => {
  const tabs = fixture();
  await returnToSettings(tabs, settings, auth);
  expect(tabs.remove).not.toHaveBeenCalled();
});

it("focuses a replacement Settings window on Account and leaves a repurposed dashboard open", async () => {
  const tabs = fixture();
  const focus = vi.fn(async () => {});
  tabs.get.mockResolvedValue({ id: 4, url: auth + "/app/settings" });
  await returnToSettings(
    tabs,
    settings,
    auth,
    { settingsId: 10, loginId: 4 },
    focus,
  );
  expect(tabs.update).toHaveBeenCalledWith(1, {
    active: true,
    url: settings + "#account",
  });
  expect(focus).toHaveBeenCalledWith(7);
  expect(tabs.remove).not.toHaveBeenCalled();
});
