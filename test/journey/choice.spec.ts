import { beforeEach, afterEach, expect, it, vi } from "vitest";
import { mountJourneyChoice } from "../../src/journey/choice";
import { JOURNEY_MESSAGE } from "../../src/journey/contract";
vi.mock("../../src/journey/contract", async (original) => ({
  ...(await original<typeof import("../../src/journey/contract")>()),
  JOURNEY_ENABLED: true,
}));
const send = vi.mocked(chrome.runtime.sendMessage);
let dispose: (() => void) | undefined;
beforeEach(() => {
  vi.clearAllMocks();
  document.body.replaceChildren();
});
afterEach(() => dispose?.());

it("requires a fresh checked choice and preserves keyboard focus on withdrawal", async () => {
  send.mockResolvedValueOnce(false);
  dispose = mountJourneyChoice(document.body);
  const input = document.querySelector<HTMLInputElement>("#journey-share")!;
  await vi.waitFor(() => expect(input.disabled).toBe(false));
  expect(input.checked).toBe(false);
  expect(input.labels![0].textContent).toBeTruthy();
  expect(document.getElementById(input.getAttribute("aria-describedby")!)).toBeTruthy();
  expect(send).toHaveBeenCalledExactlyOnceWith({ type: JOURNEY_MESSAGE, action: "status" });
  input.focus();
  send.mockResolvedValueOnce(true);
  input.click();
  input.click();
  await vi.waitFor(() => expect(input.getAttribute("aria-busy")).toBeNull());
  expect(input.checked).toBe(true);
  expect(send).toHaveBeenLastCalledWith({ type: JOURNEY_MESSAGE, action: "start" });
  send.mockResolvedValueOnce(false);
  input.click();
  await vi.waitFor(() => expect(input.getAttribute("aria-busy")).toBeNull());
  expect(send).toHaveBeenLastCalledWith({ type: JOURNEY_MESSAGE, action: "revoke" });
  expect(input.checked).toBe(false);
  expect(document.activeElement).toBe(input);
});
it("never displays a successful opt-in on a failed request", async () => {
  send.mockResolvedValueOnce(false);
  dispose = mountJourneyChoice(document.body);
  const input = document.querySelector<HTMLInputElement>("#journey-share")!;
  await vi.waitFor(() => expect(input.disabled).toBe(false));
  send.mockResolvedValueOnce(null);
  input.click();
  await vi.waitFor(() => expect(document.querySelector<HTMLElement>("[role=alert]")!.hidden).toBe(false));
  expect(input.checked).toBe(false);
});
