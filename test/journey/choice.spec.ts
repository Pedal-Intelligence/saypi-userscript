import { beforeEach, afterEach, expect, it, vi } from "vitest";
import { mountJourneyChoice, retireJourney } from "../../src/journey/choice";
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

const button = () => document.querySelector<HTMLButtonElement>("#journey-delete")!;
const note = () => document.querySelector<HTMLElement>("#journey-status")!;

it("shows a stopped report as off, says it still exists and offers to delete it", async () => {
  send.mockResolvedValueOnce("stopped");
  dispose = mountJourneyChoice(document.body);
  const input = document.querySelector<HTMLInputElement>("#journey-share")!;
  await vi.waitFor(() => expect(input.disabled).toBe(false));
  expect(input.checked).toBe(false);
  expect(note().getAttribute("role")).toBe("status");
  expect(note().textContent).toBe("journeyStopped");
  expect(button().hidden).toBe(false);
  button().focus();
  send.mockResolvedValueOnce(false);
  button().click();
  await vi.waitFor(() => expect(button().hidden).toBe(true));
  expect(send).toHaveBeenLastCalledWith({ type: JOURNEY_MESSAGE, action: "revoke" });
  expect(note().textContent).toBe("");
  // Focus moves somewhere useful when the button it was on goes away.
  expect(document.activeElement).toBe(input);
});

it("says that a withdrawal is still waiting and lets the person try again", async () => {
  send.mockResolvedValueOnce(true);
  dispose = mountJourneyChoice(document.body);
  const input = document.querySelector<HTMLInputElement>("#journey-share")!;
  await vi.waitFor(() => expect(input.checked).toBe(true));
  expect(button().hidden).toBe(true);
  send.mockResolvedValueOnce(null).mockResolvedValueOnce("deleting");
  input.click();
  await vi.waitFor(() => expect(note().textContent).toBe("journeyDeleting"));
  expect(input.checked).toBe(false);
  expect(button().hidden).toBe(false);
  // "Couldn't save your choice" would suggest that sharing is still on.
  expect(document.querySelector<HTMLElement>("[role=alert]")!.hidden).toBe(true);
  send.mockResolvedValueOnce(false);
  button().click();
  await vi.waitFor(() => expect(button().hidden).toBe(true));
  expect(send).toHaveBeenLastCalledWith({ type: JOURNEY_MESSAGE, action: "revoke" });
});

it("never leaves a withdrawal looking active when its result is unknown", async () => {
  send.mockResolvedValueOnce(true);
  dispose = mountJourneyChoice(document.body);
  const input = document.querySelector<HTMLInputElement>("#journey-share")!;
  await vi.waitFor(() => expect(input.checked).toBe(true));
  send.mockRejectedValueOnce(Error("gone")).mockRejectedValueOnce(Error("gone"));
  input.click();
  await vi.waitFor(() => expect(document.querySelector<HTMLElement>("[role=alert]")!.hidden).toBe(false));
  expect(input.checked).toBe(false);
  expect(input.indeterminate).toBe(true);
});

it("notices a deadline or another tab's change while the page stays open", async () => {
  vi.useFakeTimers();
  try {
    send.mockResolvedValueOnce(true);
    dispose = mountJourneyChoice(document.body);
    await vi.advanceTimersByTimeAsync(0);
    const input = document.querySelector<HTMLInputElement>("#journey-share")!;
    expect(input.checked).toBe(true);
    send.mockResolvedValueOnce("stopped");
    await vi.advanceTimersByTimeAsync(60000);
    expect(input.checked).toBe(false);
    const calls = send.mock.calls.length;
    await vi.advanceTimersByTimeAsync(300000);
    expect(send).toHaveBeenCalledTimes(calls);
  } finally {
    dispose?.();
    vi.useRealTimers();
  }
});

it("reports a failed deletion with collection closed, without offering the choice", async () => {
  send.mockResolvedValueOnce(null);
  await retireJourney(document.body);
  expect(document.querySelector("#journey-share")).toBeNull();
  expect(note().textContent).toBe("journeyDeleting");
  send.mockResolvedValueOnce(false);
  button().click();
  await vi.waitFor(() => expect(document.querySelector("#journey-delete")).toBeNull());
  expect(send).toHaveBeenCalledTimes(2);
  expect(send).toHaveBeenLastCalledWith({ type: JOURNEY_MESSAGE, action: "revoke" });
});

it("stays silent when a closed build deletes an old report at once", async () => {
  send.mockResolvedValueOnce(false);
  await retireJourney(document.body);
  expect(document.body.childElementCount).toBe(0);
});
