import { expect, it, vi } from "vitest";
import EventBus from "../../src/events/EventBus";
import EventModule from "../../src/events/EventModule";

vi.mock("../../src/StateMachineService.js", () => ({ default: {} }));
vi.mock("../../src/NotificationsModule.ts", () => ({ TextualNotificationsModule: class {} }));

it("delivers a failed pickup and a fresh retry to the conversation actor (#869)", () => {
  const actor = { send: vi.fn() };
  EventModule.registerConversationEvents(actor);
  EventBus.emit("saypi:callFailed");
  EventBus.emit("saypi:callReady");
  expect(actor.send.mock.calls).toEqual([
    [{ type: "saypi:callFailed" }],
    [{ type: "saypi:callReady" }],
  ]);
});
