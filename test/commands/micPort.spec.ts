import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createMicPort } from "../../src/commands/micPort";

let ports: any[];
let connect: any;
beforeEach(() => {
  vi.useFakeTimers();
  ports = [];
  connect = chrome.runtime.connect = vi.fn((): any => {
    const port: any = {
      postMessage: vi.fn(), disconnect: vi.fn(),
      onDisconnect: { addListener: (fn: () => void) => { port.drop = fn; } },
      onMessage: { addListener: (fn: (message: unknown) => void) => { port.receive = fn; } },
    };
    ports.push(port);
    return port;
  });
});
const original = chrome.runtime.connect;
afterEach(() => { vi.useRealTimers(); chrome.runtime.connect = original; });

it("is open for exactly as long as the microphone", () => {
  const mic = createMicPort();
  expect(connect).not.toHaveBeenCalled();
  mic.hold(4);
  mic.hold(4);
  expect(connect).toHaveBeenCalledOnce();
  expect(ports[0].postMessage).toHaveBeenCalledWith({ tabId: 4 });
  mic.release();
  expect(ports[0].disconnect).toHaveBeenCalledOnce();
});

it("moves to the tab that takes over", () => {
  const mic = createMicPort();
  mic.hold(4);
  mic.hold(5);
  expect(ports[0].disconnect).toHaveBeenCalledOnce();
  expect(ports[1].postMessage).toHaveBeenCalledWith({ tabId: 5 });
});

it("tells a restarted worker about a microphone that is still open", () => {
  const mic = createMicPort();
  mic.hold(4);
  ports[0].drop();
  vi.advanceTimersByTime(1000);
  expect(ports[1].postMessage).toHaveBeenCalledWith({ tabId: 4 });
});

it("does not reconnect once the microphone has closed", () => {
  const mic = createMicPort();
  mic.hold(4);
  ports[0].drop();
  mic.release();
  vi.advanceTimersByTime(5000);
  expect(connect).toHaveBeenCalledOnce();
});

it("lets the worker close the microphone, but not through a port already given up", () => {
  const close = vi.fn();
  const mic = createMicPort(close);
  mic.hold(4);
  mic.hold(5);
  ports[0].receive({ release: true });
  ports[1].receive({});
  expect(close).not.toHaveBeenCalled();
  ports[1].receive({ release: true });
  expect(close).toHaveBeenCalledOnce();
});

it("wakes a stopped worker so it can clear its badge", () => {
  createMicPort().refresh();
  expect(ports[0].disconnect).toHaveBeenCalledOnce();
});

it("survives an extension update under the page", () => {
  connect.mockImplementation(() => { throw new Error("Extension context invalidated."); });
  const mic = createMicPort();
  expect(() => { mic.hold(); mic.refresh(); mic.release(); mic.refresh(); }).not.toThrow();
});
