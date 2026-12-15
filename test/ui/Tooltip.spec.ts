import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import { computeTooltipPosition, initTooltip } from "../../src/ui/Tooltip";

const rect = (left: number, top: number, width: number, height: number) => ({
  left,
  top,
  width,
  height,
  right: left + width,
  bottom: top + height,
});

describe("computeTooltipPosition", () => {
  const viewport = { width: 1000, height: 800 };

  it("centres above the button when there is room", () => {
    const r = computeTooltipPosition(rect(400, 300, 40, 40), { width: 120, height: 30 }, viewport);
    expect(r.placement).toBe("above");
    expect(r.left).toBe(420); // 400 + 40/2
    expect(r.top).toBe(262); // top - gap(8) - height(30)
  });

  it("flips below when there is no room above (button near the top)", () => {
    const r = computeTooltipPosition(rect(400, 4, 40, 40), { width: 120, height: 30 }, viewport);
    expect(r.placement).toBe("below");
    expect(r.top).toBe(52); // bottom(44) + gap(8)
  });

  it("clamps the centre so a wide tooltip near the left edge stays on-screen", () => {
    const r = computeTooltipPosition(rect(10, 300, 40, 40), { width: 200, height: 30 }, viewport);
    expect(r.left).toBe(108); // margin(8) + half(100)
  });

  it("clamps the centre so a wide tooltip near the right edge stays on-screen", () => {
    const r = computeTooltipPosition(rect(960, 300, 40, 40), { width: 200, height: 30 }, viewport);
    expect(r.left).toBe(892); // viewport(1000) - margin(8) - half(100)
  });
});

describe("Tooltip activation (#787)", () => {
  let button: HTMLButtonElement;
  let paint: FrameRequestCallback;
  const hover = () => button.dispatchEvent(new Event("pointerover", { bubbles: true }));
  const shown = () => document.querySelector(".saypi-tooltip.visible")?.textContent;

  beforeEach(() => {
    initTooltip();
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => { paint = callback; });
    button = document.createElement("button");
    button.className = "tooltip";
    button.setAttribute("aria-label", "Start call");
    button.innerHTML = "<svg><path /></svg>";
    document.body.append(button);
    button.focus();
    hover();
  });

  afterEach(() => {
    button.blur();
    button.remove();
    vi.unstubAllGlobals();
  });

  it.each(["pointer", "keyboard"])("dismisses on %s activation and reads the new action on fresh hover", (input) => {
    paint(0);
    expect(shown()).toBe("Start call");
    button.onclick = event => {
      event.stopPropagation();
      button.replaceChildren();
      button.setAttribute("aria-label", "End call");
    };
    if (input === "keyboard") button.click();
    else button.querySelector("path")!.dispatchEvent(new window.MouseEvent("click", { bubbles: true, detail: 1 }));

    expect(shown()).toBeUndefined();
    expect(document.activeElement).toBe(button);
    expect(button.getAttribute("aria-label")).toBe("End call");
    button.dispatchEvent(new Event("pointerout", { bubbles: true }));
    hover();
    paint(16);
    expect(shown()).toBe("End call");
  });

  it("does not paint an idle hint if activation beats the first frame", () => {
    button.click();
    paint(0);
    expect(shown()).toBeUndefined();
  });

  it("does not reopen from an icon swap under a stationary pointer during call setup", () => {
    paint(0);
    button.click();
    button.innerHTML = "<svg><circle /></svg>";
    // Chromium reports another pointerover before the label changes.
    button.querySelector("circle")!.dispatchEvent(
      new window.MouseEvent("pointerover", { bubbles: true, relatedTarget: button })
    );
    paint(16);
    expect(shown()).toBeUndefined();
  });

  it("keeps the hint when another control is activated", () => {
    paint(0);
    document.body.click();
    expect(shown()).toBe("Start call");
  });
});
