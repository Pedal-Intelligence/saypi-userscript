import { getJwtManager } from "../JwtManager";
import { logger } from "../LoggingModule.js";

/** This tab's copy of the session can be behind, for example after sleep. */
export async function isSignedIn(refresh = false): Promise<boolean> {
  const session = await getJwtManager();
  if (!refresh && session.isAuthenticated()) return true;
  await session.loadFromStorage("observe");
  return session.isAuthenticated();
}

/** For something the user just asked for, so show it even if they dismissed it before. */
export async function askToSignIn(): Promise<void> {
  try {
    const { getAuthPromptController } = await import("./AuthPromptController");
    await getAuthPromptController().forceShowPrompt("soft-modal");
  } catch (error) {
    logger.warn("[Auth] Could not show the sign-in prompt", error);
  }
}
