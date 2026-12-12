import { describe, expect, it, vi } from "vitest";
import { isDecorated, pollFixture } from "../../e2e-firefox/fixture.mjs";

const ready = {
  visibilityState: "visible", hasFocus: true, activeElementId: "smoke-input",
  present: true, display: "flex",
};

describe("Firefox smoke fixture focus (#683)", () => {
  it("brings the original tab forward even when Firefox retained its active input", async () => {
    let state = { ...ready, visibilityState: "hidden", hasFocus: false, display: "none" };
    const select = vi.fn(async (handle: string) => {
      if (handle === "fixture") state = ready;
    });
    const driver = { executeScript: async () => state, switchTo: () => ({ window: select }) };
    await pollFixture(driver, "fixture");
    expect(select).toHaveBeenCalledWith("fixture");
    expect(isDecorated(await pollFixture(driver, "fixture"))).toBe(true);
    expect(select).toHaveBeenCalledTimes(1);
  });

  it.each([
    { visibilityState: "hidden" },
    { hasFocus: false },
    { activeElementId: "other" },
    { present: false, display: null },
    { display: "none" },
  ])("rejects a partial match %o", (overrides) => {
    expect(isDecorated({ ...ready, ...overrides })).toBe(false);
  });

  it("leaves a hidden microphone on a focused foreground field observable", async () => {
    const hidden = { ...ready, display: "none" };
    const driver = { executeScript: vi.fn(async () => hidden), switchTo: vi.fn() };
    const state = await pollFixture(driver, "fixture");
    expect(isDecorated(state)).toBe(false);
    expect(driver.switchTo).not.toHaveBeenCalled();
    expect(driver.executeScript).toHaveBeenCalledTimes(1);
  });

  it("only requests input focus when the foreground fixture lost it", async () => {
    const state = { ...ready, activeElementId: "" };
    const driver = { executeScript: vi.fn(async () => state), switchTo: vi.fn() };
    expect(isDecorated(await pollFixture(driver, "fixture"))).toBe(false);
    expect(driver.switchTo).not.toHaveBeenCalled();
    expect(driver.executeScript).toHaveBeenCalledTimes(2);
  });
});
