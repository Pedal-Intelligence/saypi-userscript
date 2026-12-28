import { cleanup, render } from "@testing-library/preact";
import { options } from "preact";
import { afterEach, expect, it, vi } from "vitest";

vi.mock("../../src/i18n", () => ({ default: (key: string, value?: string) => value ? `${key}:${value}` : key }));
import { ListenPlayer, clock, type PlayerView } from "../../src/listen/ListenPlayer";

const before = options.event;
afterEach(() => { options.event = before; cleanup(); });
const actions = () => ({ play: vi.fn(), pause: vi.fn(), stop: vi.fn(), close: vi.fn(), setSpeed: vi.fn() });
const show = (view: PlayerView, given = actions()) => ({
  given, ...render(<ListenPlayer view={view} speed={1.2} actions={given} />),
});

it("writes times the way players do", () => {
  expect([0, 9.7, 61, 754].map(clock)).toEqual(["0:00", "0:10", "1:01", "12:34"]);
});

it("names its controls for a screen reader, and announces only its state", () => {
  const { container } = show({ kind: "playing", elapsed: 5, total: 65 });
  const progress = container.querySelector("progress")!;
  expect(progress.getAttribute("aria-label")).toBe("listenProgress");
  expect(progress.getAttribute("aria-valuetext")).toBe("0:05 / 1:05");
  expect(container.querySelector("select")!.getAttribute("aria-label")).toBe("ttsPlaybackRateLabel");
  // Otherwise the time would be read out every second.
  expect(progress.closest("[aria-live], [role=status], [role=alert]")).toBeNull();
  expect(container.querySelector("[role=status]")).not.toBeNull();
});

it("only listens to real clicks, because the page can click too", () => {
  const { container, given } = show({ kind: "playing", elapsed: 0, total: 1 });
  container.querySelectorAll("button").forEach(button => button.click());
  for (const action of Object.values(given)) expect(action).not.toHaveBeenCalled();
});
