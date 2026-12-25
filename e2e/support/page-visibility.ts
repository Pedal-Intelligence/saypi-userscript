import type { Page } from "@playwright/test";

/**
 * Let a page be hidden when another tab is in front, as it is for a user.
 *
 * Playwright keeps every page focused and visible, which hides any bug about
 * the user being taken to another tab. There is no option for it, and another
 * CDP session can't undo it, so this reaches for Playwright's own session. If
 * an upgrade moves it, this throws instead of passing quietly.
 */
export async function useRealVisibility(page: Page): Promise<void> {
  const client = (page as any)._connection?.toImpl?.(page)?.delegate?._mainFrameSession?._client;
  if (typeof client?.send !== "function") throw new Error("Playwright moved its page session: update useRealVisibility");
  await client.send("Emulation.setFocusEmulationEnabled", { enabled: false });
}
