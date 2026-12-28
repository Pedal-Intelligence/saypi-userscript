import { afterEach, expect, it, vi } from "vitest";
import { browser } from "wxt/browser";
import { MIC_PORT } from "../../src/commands/contract";
import { LISTEN_PORT } from "../../src/listen/contract";
import { installCallControls } from "../../src/svc/callControls";

const api = browser as any;
const before = { runtime: api.runtime, tabs: api.tabs };
afterEach(() => { Object.assign(api, before); });

function port(name: string) {
  let gone = () => {};
  return {
    name, sender: { tab: { id: 1 } }, postMessage: vi.fn(), disconnect: vi.fn(), drop: () => gone(),
    onDisconnect: { addListener: (listener: () => void) => { gone = listener; } }, onMessage: { addListener: vi.fn() },
  } as any;
}

it("answers a page that wants to read aloud at once, then follows the microphone until it leaves", () => {
  api.runtime = { ...before.runtime, getURL: (path: string) => path, getManifest: () => ({}) };
  api.tabs = { get: async () => ({}) };
  const { connect } = installCallControls();
  const page = port(LISTEN_PORT), mic = port(MIC_PORT);
  expect(connect(page)).toBe(true);
  expect(page.postMessage.mock.calls).toEqual([[{ micOpen: false }]]);
  connect(mic);
  expect(page.postMessage).toHaveBeenLastCalledWith({ micOpen: true });
  mic.drop();
  expect(page.postMessage).toHaveBeenLastCalledWith({ micOpen: false });
  page.drop();
  connect(port(MIC_PORT));
  expect(page.postMessage).toHaveBeenCalledTimes(3);
  expect(connect(port("vad-content-script-connection"))).toBe(false);
});
