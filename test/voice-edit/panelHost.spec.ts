import { expect, it } from "vitest";
import { panelPosition } from "../../src/voice-edit/panelHost";

const size = { width: 340, height: 150 };
const view = { width: 1000, height: 600 };
it.each([
  ["below the text", { top: 100, bottom: 200, left: 50 }, { left: 50, top: 208 }],
  ["above it when there is no room below", { top: 400, bottom: 580, left: 50 }, { left: 50, top: 242 }],
  ["inside the window at its right edge", { top: 100, bottom: 200, left: 900 }, { left: 652, top: 208 }],
  ["in the corner when the text fills the window", { top: 10, bottom: 590, left: 0 }, { left: 652, top: 442 }],
  ["in the corner without any text", undefined, { left: 652, top: 442 }],
])("goes %s", (_, anchor, position) => {
  expect(panelPosition(anchor, size, view)).toEqual(position);
});
it("keeps its top on screen in a tiny window", () => {
  expect(panelPosition(undefined, size, { width: 200, height: 100 })).toEqual({ left: 8, top: 8 });
});
