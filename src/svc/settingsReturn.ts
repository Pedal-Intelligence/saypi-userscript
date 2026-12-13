// The login provider can share an origin with dashboard, billing or support
// pages. An origin match alone never tells us which tab belongs to this flow.
interface ReturnTabs {
  query(filter: { url: string }): Promise<{ id?: number; windowId?: number }[]>;
  get(id: number): Promise<{ url?: string }>;
  update(
    id: number,
    options: { active: boolean; url?: string },
  ): Promise<unknown>;
  create(options: { url: string; active: boolean }): Promise<unknown>;
  remove(id: number): Promise<unknown>;
}
export type LoginContext = { loginId?: number; settingsId?: number };

export async function returnToSettings(
  tabs: ReturnTabs,
  settings: string,
  authServer?: string,
  context: LoginContext = {},
  focusWindow?: (id: number) => Promise<unknown>,
) {
  const matches = await tabs.query({ url: settings });
  const target =
    matches.find((tab) => tab.id === context.settingsId) ?? matches[0];
  if (target?.id !== undefined) {
    const action =
      target.id === context.settingsId
        ? { active: true }
        : { active: true, url: settings + "#account" };
    await tabs.update(target.id, action);
    if (target.windowId !== undefined) await focusWindow?.(target.windowId);
  } else {
    await tabs.create({ url: settings + "#account", active: true });
  }
  if (
    !authServer ||
    context.loginId === undefined ||
    context.loginId === target?.id
  )
    return;
  // The user might already have closed the login tab or navigated elsewhere.
  const login = await tabs.get(context.loginId).catch(() => undefined);
  if (!login?.url) return;
  const url = new URL(login.url);
  if (
    url.origin === new URL(authServer).origin &&
    url.pathname.startsWith("/auth/")
  ) {
    await tabs.remove(context.loginId).catch(() => undefined);
  }
}
