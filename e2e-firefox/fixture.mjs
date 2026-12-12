/** Inspect the document Selenium is driving, even if another tab is in front. */
export function probeFixture(driver) {
  return driver.executeScript(() => {
    const btn = document.querySelector(".saypi-dictation-button");
    return {
      present: !!btn,
      display: btn ? getComputedStyle(btn).display : null,
      activeElementId: document.activeElement?.id ?? null,
      visibilityState: document.visibilityState,
      hasFocus: document.hasFocus(),
    };
  });
}

function inFront(state) {
  return state.visibilityState === "visible" && state.hasFocus;
}

export function isDecorated(state) {
  return inFront(state) && state.activeElementId === "smoke-input" &&
    state.present && state.display !== "none";
}

export async function pollFixture(driver, fixtureHandle) {
  const state = await probeFixture(driver);
  // The install welcome tab can take focus without changing Selenium's handle.
  // Firefox retains activeElement in a background tab, where focus() is a no-op.
  // Wait for the next poll to observe the result of either action.
  if (!inFront(state)) {
    await driver.switchTo().window(fixtureHandle);
  } else if (state.activeElementId !== "smoke-input") {
    await driver.executeScript(() => document.getElementById("smoke-input")?.focus());
  }
  return state;
}
