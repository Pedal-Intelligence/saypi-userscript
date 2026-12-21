import { getJwtManagerSync } from "./JwtManager";
import EventBus from "./events/EventBus";

/**
 * Notifications can arrive late. Read the stored session before notifying
 * synchronous voice menu listeners. Never clear another tab's session or
 * start a second refresh in response to a storage notification.
 */
export async function handleAuthStatusUpdate(_isAuthenticated: boolean): Promise<void> {
  const jwtManager = getJwtManagerSync();
  await jwtManager.loadFromStorage("observe");
  EventBus.emit("saypi:auth:status-changed", jwtManager.isAuthenticated());
}
