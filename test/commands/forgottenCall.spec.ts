import { afterEach, beforeEach, expect, it, vi } from "vitest";
import EventBus from "../../src/events/EventBus";
import { bindForgottenCallGuard, FORGOTTEN_CALL_MS } from "../../src/commands/forgottenCall";

const MINUTE = 60_000;
let state: string;
let publish: () => void;
let release: () => void;
const send = vi.fn(() => { go("inactive"); });
const snapshot = () => ({ matches: (name: string) => state === name, context: { lastState: "listening" } });
function go(next: string) { state = next; publish(); }

beforeEach(() => {
  vi.useFakeTimers();
  state = "inactive";
  release = bindForgottenCallGuard({
    send, getSnapshot: snapshot,
    subscribe: (fn: any) => { publish = () => fn(snapshot()); return { unsubscribe: vi.fn() }; },
  } as any);
});
afterEach(() => { release(); vi.useRealTimers(); vi.clearAllMocks(); });

it("ends a call nobody has spoken in, once, after ten minutes", () => {
  go("listening");
  vi.advanceTimersByTime(FORGOTTEN_CALL_MS - MINUTE);
  expect(send).not.toHaveBeenCalled();
  vi.advanceTimersByTime(MINUTE);
  expect(send).toHaveBeenCalledExactlyOnceWith({ type: "saypi:callForgotten" });
  vi.advanceTimersByTime(60 * MINUTE);
  expect(send).toHaveBeenCalledOnce();
});

it.each(["saypi:transcription:completed", "saypi:transcription:failed"])("%s keeps the call going", event => {
  go("listening");
  vi.advanceTimersByTime(9 * MINUTE);
  EventBus.emit(event);
  vi.advanceTimersByTime(9 * MINUTE);
  expect(send).not.toHaveBeenCalled();
  vi.advanceTimersByTime(MINUTE);
  expect(send).toHaveBeenCalledOnce();
});

it("background noise does not: detected sound and empty transcripts are not words", () => {
  go("listening");
  for (let i = 0; i < 10; i++) {
    vi.advanceTimersByTime(MINUTE);
    publish(); // speech start, misfire
    EventBus.emit("saypi:transcription:received", { sequenceNumber: i });
    EventBus.emit("saypi:transcription:empty", { sequenceNumber: i });
  }
  expect(send).toHaveBeenCalledOnce();
});

it("a long answer is not a quiet call, and the wait starts again after it", () => {
  go("listening");
  vi.advanceTimersByTime(MINUTE);
  go("responding");
  vi.advanceTimersByTime(30 * MINUTE);
  go("listening");
  vi.advanceTimersByTime(9 * MINUTE);
  expect(send).not.toHaveBeenCalled();
  vi.advanceTimersByTime(MINUTE);
  expect(send).toHaveBeenCalledOnce();
});

it("ends the call soon after a laptop wakes from a long sleep", () => {
  go("listening");
  vi.setSystemTime(Date.now() + 8 * 60 * MINUTE);
  vi.advanceTimersByTime(20_000);
  expect(send).toHaveBeenCalledOnce();
});

it("measures each call afresh", () => {
  go("listening");
  vi.advanceTimersByTime(9 * MINUTE);
  go("inactive");
  vi.advanceTimersByTime(60 * MINUTE);
  go("callStarting");
  go("listening");
  vi.advanceTimersByTime(9 * MINUTE);
  expect(send).not.toHaveBeenCalled();
});
