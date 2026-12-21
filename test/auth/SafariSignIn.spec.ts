import { afterEach, expect, it, vi } from 'vitest';
import { createMockStorage } from '../settings/setup';

vi.mock('../../src/ConfigModule', () => ({
  config: { authServerUrl: 'https://auth.example.test' },
}));
vi.mock('../../src/offscreen/offscreen_manager', () => ({
  offscreenManager: {}, OFFSCREEN_DOCUMENT_PATH: 'offscreen.html',
}));
vi.mock('../../src/LoggingModule', () => ({ logger: console }));

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.doUnmock('wxt/browser');
  vi.doUnmock('../../src/JwtManager');
  vi.resetModules();
});

const settings = 'safari-web-extension://test-id/settings.html';
const cookie = { name: 'auth_session', domain: 'auth.example.test', value: 'fake-cookie' };
function pending() {
  return { url: settings, settingsId: 7, loginId: 8, started: Date.now() };
}

async function bootWorker(events: boolean, restart = false, base = 'safari-web-extension://test-id/') {
  vi.useFakeTimers();
  vi.stubGlobal('self', {});
  vi.stubEnv('DEV', false);
  const event = () => ({ addListener: vi.fn() });
  const onChanged = events ? event() : undefined;
  const local = createMockStorage();
  if (restart) local._setState({ authReturnUrl: pending() });
  const browser = {
    runtime: {
      getURL: (path: string) => base + path,
      onInstalled: event(), onMessage: event(), onConnect: event(),
    },
    cookies: { onChanged, get: vi.fn().mockResolvedValue(restart ? cookie : null) },
    alarms: { onAlarm: event() },
    tabs: {
      onRemoved: event(), create: vi.fn(), update: vi.fn(),
      query: vi.fn(async (filter) => filter.url ? [{ id: 7 }] : []),
      get: vi.fn().mockResolvedValue({ url: 'https://auth.example.test/auth/login' }),
      remove: vi.fn().mockResolvedValue(undefined),
    },
    storage: { local, onChanged: event() },
  };
  const refresh = vi.fn().mockResolvedValue(true);
  const jwt = {
    refresh, clear: vi.fn(), storeAuthCookieValue: vi.fn(),
    isAuthenticated: vi.fn().mockReturnValue(true),
    initialize() { return this.refresh(); },
  };
  vi.doMock('../../src/JwtManager', () => ({ getJwtManagerSync: () => jwt }));
  vi.doMock('wxt/browser', () => ({ browser }));
  await import('../../src/svc/background');
  await vi.advanceTimersByTimeAsync(0);
  return { browser, refresh, jwt, local, tabs: browser.tabs };
}

it.each([false, true])('uses the existing Settings login on Safari with cookie events = %s', async (events) => {
  const { browser } = await bootWorker(events);
  const { onChanged } = browser.cookies;
  if (onChanged) expect(onChanged.addListener).toHaveBeenCalledOnce();
  const respond = vi.fn();
  const [[receive]] = browser.runtime.onMessage.addListener.mock.calls;
  receive({ type: 'AUTHENTICATE_WITH_PKCE' }, {}, respond);
  expect(respond).toHaveBeenCalledWith({
    success: false, error: 'pkce_not_supported', useFallback: true,
  });
  expect(browser.tabs.create).not.toHaveBeenCalled();
});

it('refreshes after a session change without logging the cookie value', async () => {
  const logs = (['debug', 'info', 'log', 'warn', 'error'] as const).map(method =>
    vi.spyOn(console, method).mockImplementation(() => {}),
  );
  const { browser, refresh, jwt } = await bootWorker(false);
  const value = 'fake-cookie-for-polling-test';
  browser.cookies.get.mockResolvedValue({ name: 'auth_session', value });

  await vi.advanceTimersByTimeAsync(60_000);

  expect(jwt.storeAuthCookieValue).toHaveBeenCalledWith(value, 'poll');
  expect(refresh).toHaveBeenCalledOnce();
  expect(JSON.stringify(logs.map(log => log.mock.calls))).not.toContain(value);
});

it.each([false, true])('returns exactly once after a successful session refresh (worker restart = %s)', async (restart) => {
  const { browser, local, tabs } = await bootWorker(false, restart);
  if (!restart) {
    local._setState({ authReturnUrl: pending() });
    browser.cookies.get.mockResolvedValue(cookie);
    await vi.advanceTimersByTimeAsync(60_000);
  }

  expect(tabs.update).toHaveBeenCalledWith(7, { active: true });
  expect(tabs.remove).toHaveBeenCalledWith(8);
  expect(local._getState()).not.toHaveProperty('authReturnUrl');
  await vi.advanceTimersByTimeAsync(120_000);
  expect(tabs.update).toHaveBeenCalledOnce();
  expect(tabs.remove).toHaveBeenCalledOnce();
});

it('does not consume a pending login when refresh fails despite a previous authenticated session', async () => {
  const { browser, refresh, local, tabs } = await bootWorker(false);
  const context = pending();
  local._setState({ authReturnUrl: context });
  refresh.mockResolvedValueOnce(false);
  browser.cookies.get.mockResolvedValue(cookie);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(tabs.update).not.toHaveBeenCalled();
  expect(tabs.remove).not.toHaveBeenCalled();
  expect(local._getState()).toEqual({ authReturnUrl: context });
});

it.each(['cancelled', 'replaced'])('leaves a login %s during refresh alone', async (action) => {
  const { browser, refresh, local, tabs } = await bootWorker(false);
  local._setState({ authReturnUrl: pending() });
  const replacement = action === 'cancelled' ? {} : { authReturnUrl: { ...pending(), loginId: 9 } };
  refresh.mockImplementationOnce(async () => {
    local._setState(replacement);
    return true;
  });
  browser.cookies.get.mockResolvedValue(cookie);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(tabs.update).not.toHaveBeenCalled();
  expect(tabs.remove).not.toHaveBeenCalled();
  expect(local._getState()).toEqual(replacement);
});

it.each(['stale', 'foreign', 'pkce', 'signed out', 'changed domain'])('does not return on a %s poll', async (scenario) => {
  const { browser, jwt, local, tabs } = await bootWorker(false);
  const context = pending();
  if (scenario === 'stale') context.started -= 15 * 60_000;
  if (scenario === 'foreign') context.url = 'https://other.example.test/settings.html';
  if (scenario === 'signed out') jwt.isAuthenticated.mockReturnValue(false);
  if (scenario === 'pkce') {
    const oauth = await import('../../src/auth/OAuthService');
    vi.spyOn(oauth, 'isPKCESupported').mockReturnValue(true);
    vi.spyOn(oauth, 'authenticate').mockImplementation(() => new Promise(() => {}));
    const [[receive]] = browser.runtime.onMessage.addListener.mock.calls;
    receive({ type: 'AUTHENTICATE_WITH_PKCE' }, {}, vi.fn());
  }
  local._setState({ authReturnUrl: context });
  browser.cookies.get.mockResolvedValue(scenario === 'changed domain' ? { ...cookie, domain: '.example.test' } : cookie);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(tabs.update).not.toHaveBeenCalled();
  expect(tabs.remove).not.toHaveBeenCalled();
});

async function cookieNotifications(base?: string) {
  const worker = await bootWorker(true, false, base);
  const [[notify]] = worker.browser.cookies.onChanged!.addListener.mock.calls;
  return { ...worker, changed: () => notify({ cookie, removed: false, cause: 'explicit' }) };
}

it.each(['cancelled', 'replaced', 'started'])('ignores a login %s during a cookie notification', async action => {
  const { local, refresh, jwt, changed, tabs } = await cookieNotifications();
  if (action !== 'started') local._setState({ authReturnUrl: pending() });
  const next = action === 'cancelled' ? {} : { authReturnUrl: { ...pending(), loginId: 9 } };
  jwt.isAuthenticated.mockReturnValue(false);
  refresh.mockImplementationOnce(async () => {
    local._setState(next);
    jwt.isAuthenticated.mockReturnValue(true);
    return true;
  });

  await changed();

  expect(refresh).toHaveBeenCalledOnce();
  expect(tabs.update).not.toHaveBeenCalled();
  expect(tabs.remove).not.toHaveBeenCalled();
  expect(local._getState()).toEqual(next);
});

it('does not count the previous session as proof of the new login', async () => {
  const { local, refresh, changed, tabs } = await cookieNotifications();
  const context = pending();
  local._setState({ authReturnUrl: context });
  refresh.mockResolvedValueOnce(false);

  await changed();

  expect(refresh).toHaveBeenCalledOnce();
  expect(tabs.update).not.toHaveBeenCalled();
  expect(tabs.remove).not.toHaveBeenCalled();
  expect(local._getState()).toEqual({ authReturnUrl: context });
});

it.each(['safari-web-extension', 'chrome-extension', 'moz-extension'])('only refreshes for a pending signed-in %s login', async scheme => {
  const base = scheme + '://test-id/';
  const { local, refresh, changed, tabs } = await cookieNotifications(base);
  await changed();
  expect(refresh).not.toHaveBeenCalled();

  local._setState({ authReturnUrl: { ...pending(), url: base + 'settings.html' } });
  await changed();
  await changed();

  expect(refresh).toHaveBeenCalledOnce();
  expect(tabs.update).toHaveBeenCalledOnce();
  expect(tabs.update).toHaveBeenCalledWith(7, { active: true });
  expect(tabs.remove).toHaveBeenCalledWith(8);
});

it('preserves a desktop URL-only login without inferring which tab to close', async () => {
  const base = 'chrome-extension://test-id/';
  const { local, changed, tabs } = await cookieNotifications(base);
  local._setState({ authReturnUrl: base + 'settings.html' });
  await changed();
  expect(tabs.update).toHaveBeenCalledWith(7, { active: true, url: base + 'settings.html#account' });
  expect(tabs.remove).not.toHaveBeenCalled();
});
