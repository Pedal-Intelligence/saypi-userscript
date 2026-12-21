import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Mock, MockInstance } from 'vitest';
vi.mock('wxt/browser', () => {
  const createMockFn = () => vi.fn();
  return {
    browser: {
      storage: {
        local: {
          get: createMockFn(),
          set: createMockFn(),
          remove: createMockFn(),
        },
      },
      cookies: {
        get: createMockFn(),
      },
      runtime: {
        getURL: createMockFn(),
        sendMessage: createMockFn(),
      },
    },
  };
});

import { browser } from 'wxt/browser';
import { JwtManager } from '../src/JwtManager';
import { logger } from '../src/LoggingModule';

vi.mock('../src/LoggingModule', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
import * as ApiRequestSerializer from '../src/utils/ApiRequestSerializer';

describe('JwtManager', () => {
  let jwtManager: JwtManager;
  let shouldRouteSpy: MockInstance<typeof ApiRequestSerializer.shouldRouteViaBackground>;
  let serializeRequestSpy: MockInstance<typeof ApiRequestSerializer.serializeApiRequest>;
  
  beforeEach(() => {
    // Reset browser mocks
    (browser.storage.local.get as unknown as Mock).mockReset().mockResolvedValue({});
    (browser.storage.local.set as unknown as Mock).mockReset().mockResolvedValue(undefined);
    (browser.storage.local.remove as unknown as Mock).mockReset().mockResolvedValue(undefined);
    (browser.cookies.get as unknown as Mock).mockReset().mockResolvedValue(null);
    (browser.runtime.getURL as unknown as Mock).mockReset().mockReturnValue('chrome-extension://id');
    (browser.runtime.sendMessage as unknown as Mock).mockReset().mockResolvedValue(undefined);

    // Provide chrome alias for legacy fallbacks
    (global as any).chrome = browser;

    // Mock fetch
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ token: 'test-token', expiresIn: '15m' })
    });

    // Mock config
    vi.mock('../src/ConfigModule', () => ({
      config: {
        authServerUrl: 'https://test.saypi.ai'
      }
    }));

    // Mock setTimeout
    vi.spyOn(global, 'setTimeout');

    // Reset timer mocks
    vi.useFakeTimers();

    shouldRouteSpy = vi.spyOn(ApiRequestSerializer, 'shouldRouteViaBackground').mockReturnValue(false);
    serializeRequestSpy = vi.spyOn(ApiRequestSerializer, 'serializeApiRequest').mockImplementation(async (url, options: RequestInit = {}) => ({ url, options } as any));
    
    jwtManager = new JwtManager();
  });

  afterEach(() => {
    vi.clearAllMocks();
    vi.clearAllTimers();
    shouldRouteSpy.mockRestore();
    serializeRequestSpy.mockRestore();
  });

  describe('parseDuration', () => {
    const testCases = [
      { input: '30s', expected: 30 * 1000 },
      { input: '15m', expected: 15 * 60 * 1000 },
      { input: '2h', expected: 2 * 60 * 60 * 1000 },
      { input: '1d', expected: 24 * 60 * 60 * 1000 }
    ];

    testCases.forEach(({ input, expected }) => {
      it(`correctly parses ${input}`, () => {
        // @ts-expect-error: accessing private method for testing
        expect(jwtManager.parseDuration(input)).toBe(expected);
      });
    });

    it('throws error for invalid format', () => {
      // @ts-expect-error: accessing private method for testing
      expect(() => jwtManager.parseDuration('invalid')).toThrow('Invalid duration format');
      // @ts-expect-error: accessing private method for testing
      expect(() => jwtManager.parseDuration('15x')).toThrow('Invalid duration format');
    });
  });

  describe('authentication diagnostics', () => {
    const sentinel = 'fake-private-value';

    function diagnostics() {
      const calls = [logger.debug, logger.info, logger.warn, logger.error].map(
        method => vi.mocked(method).mock.calls,
      );
      // JSON serialization normally drops Error.message, which can include
      // parser excerpts even when the response itself is no longer logged.
      return JSON.stringify(calls, (_, value) => value instanceof Error ? value.message : value);
    }

    it.each([
      { scenario: 'HTTP error', status: 500, body: sentinel },
      { scenario: 'invalid JSON', status: 200, body: sentinel },
      { scenario: 'missing token', status: 200, body: { refresh_token: sentinel } },
      { scenario: 'missing expiration', status: 200, body: { token: sentinel } },
      { scenario: 'invalid expiration', status: 200, body: { token: 'fake-token', expiresIn: sentinel } },
      { scenario: 'malformed expiration', status: 200, body: { token: 'fake-token', expiresIn: { token: sentinel } } },
    ])('omits sensitive response values for $scenario', async ({ status, body }) => {
      vi.mocked(fetch).mockResolvedValueOnce(new Response(JSON.stringify(body), { status }));

      await jwtManager.refresh(true);

      expect(logger.error).toHaveBeenCalled();
      expect(diagnostics()).not.toContain(sentinel);
    });

    it.each([
      { token: '', prior: false },
      { token: 42, prior: false },
      { token: ['fake-private-value'], prior: true },
      { token: { value: 'fake-private-value' }, prior: false },
      { token: '  ', prior: false },
      { token: 'fake-private-value ', prior: true },
      { token: 'fake-private-value\nextra', prior: false },
      { token: 'fake-private-value extra', prior: true },
    ])('rejects malformed token $token with a valid expiry', async ({ token, prior }) => {
      await jwtManager.ensureInitialized();
      if (prior) await jwtManager.refresh(true);
      const oldHeader = jwtManager.getAuthHeader();
      vi.mocked(fetch).mockResolvedValueOnce(Response.json({ token, expiresIn: '15m' }));

      const refreshed = await jwtManager.refresh(true);

      expect(jwtManager.getAuthHeader()).toBe(oldHeader);
      expect(jwtManager.isAuthenticated()).toBe(prior);
      expect(refreshed).toBe(false);
      expect(diagnostics()).not.toContain(sentinel);
    });

    it.each([
      { prior: false, expiresIn: 'invalid' },
      { prior: true, expiresIn: 'invalid' },
      { prior: true, expiresIn: '0s' },
      { prior: true, expiresIn: '999999999999999d' },
    ])('rejects $expiresIn before replacing credentials (prior session = $prior)', async ({ prior, expiresIn }) => {
      await jwtManager.ensureInitialized();
      if (prior) await jwtManager.refresh(true);
      const oldHeader = jwtManager.getAuthHeader();
      vi.mocked(fetch).mockResolvedValueOnce(Response.json({ token: sentinel, expiresIn }));

      const refreshed = await jwtManager.refresh(true);

      expect(jwtManager.getAuthHeader()).toBe(oldHeader);
      expect(jwtManager.isAuthenticated()).toBe(prior);
      expect(refreshed).toBe(false);
    });

    it.each([400, 200])('does not expose a server OAuth failure or parser excerpt (status %s)', async status => {
      await jwtManager.ensureInitialized();
      await jwtManager.setOAuthTokens('fake-access', 3600, 'fake-refresh');
      const body = status === 400 ? JSON.stringify({ error_description: sentinel }) : sentinel;
      vi.mocked(fetch).mockResolvedValueOnce(new Response(body, { status }));

      await expect(jwtManager.refreshWithOAuth()).rejects.toThrow('OAuth token refresh failed');
      expect(diagnostics()).not.toContain(sentinel);
    });

    it('does not log the decoded contents of malformed claims', () => {
      // @ts-expect-error: supplying a malformed token to the parser
      jwtManager.jwtToken = 'header.' + btoa(sentinel) + '.signature';
      expect(jwtManager.getClaims()).toBeNull();
      expect(diagnostics()).not.toContain(sentinel);
    });
  });

  it('keeps the web session available until onboarding finishes (#913)', async () => {
    await jwtManager.storeAuthCookieValue('local-only');
    const pending = { error: 'onboarding_incomplete', requiresOnboarding: true };
    for (let i = 0; i < 3; i++) {
      vi.mocked(fetch).mockResolvedValueOnce(Response.json(pending));
      expect(await jwtManager.refresh(true)).toBe(false);
    }
    expect(browser.storage.local.remove).not.toHaveBeenCalled();
    expect(logger.error).not.toHaveBeenCalled();
    expect(await jwtManager.refresh(true)).toBe(true);
    expect(jwtManager.isAuthenticated()).toBe(true);
  });

  it('shares pending signup recovery through the first upload, even with browser-managed cookies', async () => {
    await jwtManager.ensureInitialized();
    const pending = { error: 'onboarding_incomplete', requiresOnboarding: true };
    vi.mocked(fetch).mockResolvedValueOnce(Response.json(pending));
    await jwtManager.refresh(true);
    const pickup = jwtManager.resumeOnboarding();
    const upload = jwtManager.resumeOnboarding();
    await upload;
    expect(jwtManager.isAuthenticated()).toBe(true);
    await pickup;
    expect(fetch).toHaveBeenCalledTimes(2);
    await jwtManager.clear();
    await jwtManager.resumeOnboarding();
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('does not use a previous account when a different web session needs onboarding', async () => {
    await jwtManager.ensureInitialized();
    await jwtManager.storeAuthCookieValue('first');
    await jwtManager.setOAuthTokens('first-access', 3600, 'first-refresh');
    await jwtManager.storeAuthCookieValue('second', 'change');
    expect(jwtManager.getAuthHeader()).toBeNull();
    expect(jwtManager.hasOAuthRefreshToken()).toBe(false);
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({
      error: 'onboarding_incomplete', requiresOnboarding: true,
    }));
    await jwtManager.refresh();
    expect(await jwtManager.getTranscriptionAuthHeader()).toBe('Bearer test-token');
  });

  it('does not refresh per phrase while the signup wizard is still open', async () => {
    await jwtManager.ensureInitialized();
    const pending = { error: 'onboarding_incomplete', requiresOnboarding: true };
    vi.mocked(fetch).mockResolvedValueOnce(Response.json(pending)).mockResolvedValueOnce(Response.json(pending));
    await jwtManager.refresh();
    await jwtManager.resumeOnboarding();
    expect(await jwtManager.getTranscriptionAuthHeader()).toBeNull();
    expect(await jwtManager.getTranscriptionAuthHeader()).toBeNull();
    expect(fetch).toHaveBeenCalledTimes(2);
    await jwtManager.resumeOnboarding();
    expect(await jwtManager.getTranscriptionAuthHeader()).toBe('Bearer test-token');
  });

  it('does not drop the OAuth session when startup discovers an existing website cookie', async () => {
    await jwtManager.ensureInitialized();
    await jwtManager.setOAuthTokens('current', 3600, 'refresh');
    await jwtManager.storeAuthCookieValue('existing');
    expect(jwtManager.getAuthHeader()).toBe('Bearer current');
    expect(jwtManager.hasOAuthRefreshToken()).toBe(true);
  });

  it.each([
    ['pending', 'poll'], ['complete', 'poll'], ['unchanged', 'poll'],
    ['pending', 'renewal'], ['complete', 'renewal'], ['unchanged', 'renewal'],
  ])('reconciles a %s web profile when the %s finishes first', async (state, first) => {
    const token = (userId: string) => 'header.' + btoa(JSON.stringify({ userId })) + '.test';
    await jwtManager.ensureInitialized();
    await jwtManager.setOAuthTokens(token('A'), 3600, 'refresh-A');
    await jwtManager.storeAuthCookieValue('discovered', 'poll');
    let reply!: (response: Response) => void;
    vi.mocked(fetch).mockReturnValueOnce(new Promise(resolve => { reply = resolve; }));
    const later = first === 'poll' ? jwtManager.performRefresh() : jwtManager.refresh(true);
    const next = state === 'unchanged' ? 'A' : 'B';
    const web = Response.json(state === 'pending'
      ? { error: 'onboarding_incomplete', requiresOnboarding: true, userId: next }
      : { token: token(next), expiresIn: '15m' });
    const renewal = Response.json({ access_token: token('A'), expires_in: 3600, refresh_token: 'rotated-A' });
    vi.mocked(fetch).mockResolvedValueOnce(first === 'poll' ? web : renewal);
    if (first === 'poll') {
      await jwtManager.refresh(true);
    } else {
      await jwtManager.performRefresh();
      reply(web);
      await later;
    }
    if (state === 'pending') {
      expect(jwtManager.getAuthHeader()).toBeNull();
      vi.mocked(fetch).mockResolvedValueOnce(Response.json({ token: token(next), expiresIn: '15m' }));
      await jwtManager.resumeOnboarding();
    }
    expect(jwtManager.hasOAuthRefreshToken()).toBe(next === 'A');
    if (first === 'poll') {
      reply(renewal);
      await later;
    }
    expect(jwtManager.getClaims()?.userId).toBe(next);
    expect(jwtManager.hasOAuthRefreshToken()).toBe(next === 'A');
    if (next === 'B') {
      vi.mocked(fetch).mockResolvedValueOnce(Response.json({ token: token('B'), expiresIn: '15m' }));
      await jwtManager.refresh(true);
      expect(JSON.parse(String(vi.mocked(fetch).mock.calls.at(-1)?.[1]?.body))).toEqual({ auth_session: 'discovered' });
    }
  });

  it('does not attach a prior renewal to a new web account after a silent 401', async () => {
    const token = (userId: string) => 'header.' + btoa(JSON.stringify({ userId })) + '.test';
    await jwtManager.ensureInitialized();
    await jwtManager.setOAuthTokens(token('A'), 3600, 'refresh-A');
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({}, { status: 401 }));
    await jwtManager.refresh(true);
    expect(jwtManager.hasOAuthRefreshToken()).toBe(true);
    await jwtManager.storeAuthCookieValue('found', 'poll');
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({ token: token('B'), expiresIn: '15m' }));
    await jwtManager.refresh(true);
    expect(jwtManager.getClaims()?.userId).toBe('B');
    expect(jwtManager.hasOAuthRefreshToken()).toBe(false);
  });

  it('does not apply an older cookie-only snapshot after the login refresh succeeds', async () => {
    await jwtManager.ensureInitialized();
    await jwtManager.storeAuthCookieValue('login');
    let finish!: (value: object) => void;
    (browser.storage.local.get as unknown as Mock).mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    const reading = jwtManager.loadFromStorage('observe');
    expect(await jwtManager.refresh()).toBe(true);
    finish({ jwtToken: null, authCookieValue: 'login' });
    await reading;
    expect(jwtManager.getAuthHeader()).toBe('Bearer test-token');
  });

  it('joins initial recovery if the worker woke up for the first upload', async () => {
    await jwtManager.ensureInitialized();
    (browser.storage.local.get as unknown as Mock).mockResolvedValueOnce({ authCookieValue: 'local-only' });
    const restarted = new JwtManager();
    expect(await restarted.getTranscriptionAuthHeader()).toBe('Bearer test-token');
    expect(fetch).toHaveBeenCalledOnce();
  });

  it('keeps the first upload signed in across an OAuth renewal on wake', async () => {
    await jwtManager.ensureInitialized();
    (browser.storage.local.get as unknown as Mock).mockResolvedValueOnce({ oauthRefreshToken: 'existing' });
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({
      access_token: 'renewed', expires_in: 3600, refresh_token: 'rotated',
    }));
    const restarted = new JwtManager();
    expect(await restarted.getTranscriptionAuthHeader()).toBe('Bearer renewed');
    expect(fetch).toHaveBeenCalledOnce();
  });

  it.each(['same', 'other'])('handles recovery in another tab for the %s web session', async session => {
    await jwtManager.ensureInitialized();
    await jwtManager.storeAuthCookieValue('same');
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({
      error: 'onboarding_incomplete', requiresOnboarding: true,
    }));
    await jwtManager.refresh();
    let reply!: (response: Response) => void;
    vi.mocked(fetch).mockReturnValueOnce(new Promise(resolve => { reply = resolve; }));
    const upload = jwtManager.getTranscriptionAuthHeader();
    (browser.storage.local.get as unknown as Mock).mockResolvedValueOnce({
      authCookieValue: session, jwtToken: 'restored', tokenExpiresAt: Date.now() + 900_000,
    });
    await jwtManager.loadFromStorage('observe');
    reply(Response.json({ token: 'late', expiresIn: '15m' }));
    expect(await upload).toBe(session === 'same' ? 'Bearer restored' : null);
    expect(jwtManager.getAuthHeader()).toBe('Bearer restored');
  });

  it('never sends a pending phrase as the next account', async () => {
    await jwtManager.ensureInitialized();
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({
      error: 'onboarding_incomplete', requiresOnboarding: true,
    }));
    await jwtManager.refresh();
    let reply!: (response: Response) => void;
    vi.mocked(fetch).mockReturnValueOnce(new Promise(resolve => { reply = resolve; }));
    const upload = jwtManager.getTranscriptionAuthHeader();
    await jwtManager.clear();
    await jwtManager.setOAuthTokens('new-access', 3600, 'new-refresh');
    reply(Response.json({ token: 'old', expiresIn: '15m' }));
    expect(await upload).toBeNull();
    expect(jwtManager.getAuthHeader()).toBe('Bearer new-access');
  });

  describe('sign-out during refresh', () => {
    it.each(['cookie', 'oauth'])('ignores a delayed %s response after clear completes', async flow => {
      await jwtManager.ensureInitialized();
      if (flow === 'oauth') await jwtManager.setOAuthTokens('old-access', 3600, 'old-refresh');
      const body = flow === 'oauth'
        ? { access_token: 'late-access', expires_in: 3600, refresh_token: 'late-refresh' }
        : { token: 'late-access', expiresIn: '15m' };
      let reply!: (response: Response) => void;
      vi.mocked(fetch).mockReturnValueOnce(new Promise<Response>(resolve => { reply = resolve; }));
      const pending = jwtManager.performRefresh();
      expect(fetch).toHaveBeenCalledOnce();

      await jwtManager.clear();
      vi.mocked(browser.storage.local.set).mockClear();
      reply(Response.json(body));
      await pending;

      expect(jwtManager.isAuthenticated()).toBe(false);
      expect(jwtManager.hasOAuthRefreshToken()).toBe(false);
      expect(jwtManager.getAuthHeader()).toBeNull();
      expect(browser.storage.local.set).not.toHaveBeenCalled();
    });

    it('does not let an old unauthorized response clear a later sign-in', async () => {
      await jwtManager.ensureInitialized();
      let reply!: (response: Response) => void;
      vi.mocked(fetch).mockReturnValueOnce(new Promise<Response>(resolve => { reply = resolve; }));
      const pending = jwtManager.refresh(true);

      await jwtManager.clear();
      await jwtManager.setOAuthTokens('new-access', 3600, 'new-refresh');
      reply(Response.json({}, { status: 401 }));
      await pending;

      expect(jwtManager.getAuthHeader()).toBe('Bearer new-access');
    });

    it.each(['cookie', 'oauth'])('keeps the newer %s login when the previous session finishes late', async flow => {
      await jwtManager.ensureInitialized();
      await jwtManager.storeAuthCookieValue('first-session');
      let reply!: (response: Response) => void;
      vi.mocked(fetch).mockReturnValueOnce(new Promise<Response>(resolve => { reply = resolve; }));
      const pending = jwtManager.refresh(true);

      if (flow === 'cookie') {
        await jwtManager.storeAuthCookieValue('second-session');
        vi.mocked(fetch).mockResolvedValueOnce(Response.json({ token: 'new-access', expiresIn: '15m' }));
        expect(await jwtManager.refresh(true)).toBe(true);
      } else {
        await jwtManager.setOAuthTokens('new-access', 3600, 'new-refresh');
      }

      reply(Response.json({ token: 'late-access', expiresIn: '15m' }));
      expect(await pending).toBe(false);
      expect(jwtManager.getAuthHeader()).toBe('Bearer new-access');
    });

    it('ignores a storage read that completes after sign-out', async () => {
      await jwtManager.ensureInitialized();
      let finish!: (data: Record<string, unknown>) => void;
      (browser.storage.local.get as unknown as Mock).mockReturnValueOnce(
        new Promise(resolve => { finish = resolve; })
      );
      const pending = jwtManager.loadFromStorage();
      await jwtManager.clear();
      finish({ jwtToken: 'stale-access', tokenExpiresAt: Date.now() + 3600000, oauthRefreshToken: 'old-refresh' });
      await pending;
      expect(jwtManager.isAuthenticated()).toBe(false);
      expect(jwtManager.hasOAuthRefreshToken()).toBe(false);
    });

    it('ignores a cookie read that completes after sign-out', async () => {
      await jwtManager.ensureInitialized();
      let finish!: (data: { value: string }) => void;
      (browser.cookies.get as unknown as Mock).mockReturnValueOnce(
        new Promise(resolve => { finish = resolve; })
      );
      const pending = jwtManager.initialize();
      await jwtManager.clear();
      finish({ value: 'old-session' });
      await pending;
      expect(fetch).not.toHaveBeenCalled();
      expect(jwtManager.isAuthenticated()).toBe(false);
    });

    it('does not retry a queued cookie refresh after sign-out', async () => {
      await jwtManager.ensureInitialized();
      vi.mocked(fetch).mockResolvedValueOnce(Response.json({}, { status: 500 }));
      await jwtManager.refresh(true);
      await jwtManager.clear();

      await vi.advanceTimersByTimeAsync(60_000);

      expect(fetch).toHaveBeenCalledOnce();
      expect(jwtManager.isAuthenticated()).toBe(false);
    });
  });

  describe('refresh', () => {
    it('schedules next refresh correctly for 15m token', async () => {
      const now = new Date('2024-01-01T12:00:00Z').getTime();
      vi.setSystemTime(now);

      // Mock cookie existence
      (browser.cookies.get as any).mockResolvedValueOnce({ value: 'test-cookie' });

      expect(await jwtManager.refresh()).toBe(true);

      // Verify token was saved with correct expiration
      expect(browser.storage.local.set).toHaveBeenCalledWith({
        jwtToken: 'test-token',
        tokenExpiresAt: now + (15 * 60 * 1000), // 15 minutes in ms
        authCookieValue: null,
        oauthRefreshToken: null
      });

      // Verify next refresh is scheduled 1 minute before expiration
      const expectedRefreshDelay = (14 * 60 * 1000); // 14 minutes in ms
      expect(setTimeout).toHaveBeenCalledWith(expect.any(Function), expectedRefreshDelay);
    });

    it('skips refresh when token is still valid', async () => {
      const now = new Date('2024-01-01T12:00:00Z').getTime();
      vi.setSystemTime(now);

      // Setup initial token
      // @ts-expect-error: accessing private properties for testing
      jwtManager.jwtToken = 'existing-token';
      // @ts-expect-error: accessing private properties for testing
      jwtManager.expiresAt = now + (10 * 60 * 1000); // expires in 10 minutes

      await jwtManager.refresh();

      // Verify no API call was made
      expect(fetch).not.toHaveBeenCalled();
    });

    it('forces refresh when force=true, even with valid token', async () => {
      const now = new Date('2024-01-01T12:00:00Z').getTime();
      vi.setSystemTime(now);

      // Setup initial token
      // @ts-expect-error: accessing private properties for testing
      jwtManager.jwtToken = 'existing-token';
      // @ts-expect-error: accessing private properties for testing
      jwtManager.expiresAt = now + (10 * 60 * 1000); // expires in 10 minutes

      // Mock cookie existence
      (browser.cookies.get as any).mockResolvedValueOnce({ value: 'test-cookie' });

      await jwtManager.refresh(true);

      // Verify API call was made despite valid token
      expect(fetch).toHaveBeenCalled();
    });

    it('falls back to direct fetch in service worker context (Firefox background)', async () => {
      const hadSelf = typeof globalThis.self !== 'undefined';
      if (!hadSelf) {
        Object.defineProperty(globalThis, 'self', {
          configurable: true,
          value: globalThis
        });
      }

      const globalScope: any = (globalThis as any).self;
      const originalSkipWaiting = globalScope.skipWaiting;
      const originalClients = globalScope.clients;

      (fetch as any).mockClear();
      (browser.runtime.sendMessage as any).mockClear();

      globalScope.skipWaiting = vi.fn();
      globalScope.clients = {};
      shouldRouteSpy.mockReturnValue(true);

      try {
        await jwtManager.refresh(true);

        expect(browser.runtime.sendMessage).not.toHaveBeenCalled();
        expect(fetch).toHaveBeenCalledWith(
          expect.stringContaining('/api/auth/refresh'),
          expect.objectContaining({ method: 'POST' })
        );
      } finally {
        if (originalSkipWaiting === undefined) {
          delete globalScope.skipWaiting;
        } else {
          globalScope.skipWaiting = originalSkipWaiting;
        }

        if (originalClients === undefined) {
          delete globalScope.clients;
        } else {
          globalScope.clients = originalClients;
        }

        shouldRouteSpy.mockReturnValue(false);

        if (!hadSelf) {
          delete (globalThis as any).self;
        }
      }
    });
  });

  describe('storeAuthCookieValue', () => {
    it('stores the auth cookie value in memory and storage', async () => {
      const cookieValue = 'test-cookie-value';
      
      await jwtManager.storeAuthCookieValue(cookieValue);
      
      // Check it was saved to storage
      expect(browser.storage.local.set).toHaveBeenCalledWith(
        expect.objectContaining({
          authCookieValue: cookieValue
        })
      );
      
      // Verify cookie value is stored in memory
      // @ts-expect-error: accessing private property for testing
      expect(jwtManager.authCookieValue).toBe(cookieValue);
    });
  });

  describe('refresh with auth cookie value', () => {
    it('includes auth cookie value in request body when available', async () => {
      const cookieValue = 'test-cookie-value';
      // @ts-expect-error: accessing private property for testing
      jwtManager.authCookieValue = cookieValue;
      
      await jwtManager.refresh(true);
      
      // Verify fetch was called with the session token parameter in the body
      expect(fetch).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({ auth_session: cookieValue })
        })
      );
    });
  });

  describe('getQuotaDetails', () => {
    it('returns zero quotas when no token exists', () => {
      const quotaDetails = jwtManager.getTTSQuotaDetails();
      expect(quotaDetails).toEqual({
        remaining: 0,
        total: 0,
        hasQuota: false
      });
    });

    it('returns correct quota details from valid token', () => {
      // Create a test token with quota claims
      const claims = {
        userId: 'test-user',
        teamId: 'test-team',
        planId: 'test-plan',
        ttsQuotaRemaining: 50,
        ttsQuotaMonthly: 100,
        iat: Math.floor(Date.now() / 1000),
        exp: Math.floor(Date.now() / 1000) + 3600
      };
      
      const token = 'header.' + btoa(JSON.stringify(claims)) + '.signature';
      
      // @ts-expect-error: accessing private property for testing
      jwtManager.jwtToken = token;

      const quotaDetails = jwtManager.getTTSQuotaDetails();
      expect(quotaDetails).toEqual({
        remaining: 50,
        total: 100,
        hasQuota: true
      });
    });

    it('returns zero quotas for token with missing quota claims', () => {
      // Create a test token without quota claims
      const claims = {
        userId: 'test-user',
        teamId: 'test-team',
        planId: 'test-plan',
        iat: Math.floor(Date.now() / 1000),
        exp: Math.floor(Date.now() / 1000) + 3600
      };
      
      const token = 'header.' + btoa(JSON.stringify(claims)) + '.signature';
      
      // @ts-expect-error: accessing private property for testing
      jwtManager.jwtToken = token;

      const quotaDetails = jwtManager.getTTSQuotaDetails();
      expect(quotaDetails).toEqual({
        remaining: 0,
        total: 0,
        hasQuota: false
      });
    });

    it('indicates no quota when monthly quota is zero', () => {
      // Create a test token with zero quota
      const claims = {
        userId: 'test-user',
        teamId: 'test-team',
        planId: 'test-plan',
        ttsQuotaRemaining: 0,
        ttsQuotaMonthly: 0,
        iat: Math.floor(Date.now() / 1000),
        exp: Math.floor(Date.now() / 1000) + 3600
      };
      
      const token = 'header.' + btoa(JSON.stringify(claims)) + '.signature';
      
      // @ts-expect-error: accessing private property for testing
      jwtManager.jwtToken = token;

      const quotaDetails = jwtManager.getTTSQuotaDetails();
      expect(quotaDetails).toEqual({
        remaining: 0,
        total: 0,
        hasQuota: false
      });
    });
  });

  describe('clear', () => {
    it('clears token, authCookieValue, and expiresAt', async () => {
      const now = new Date('2024-01-01T12:00:00Z').getTime();
      vi.setSystemTime(now);

      // Setup initial values
      // @ts-expect-error: accessing private properties for testing
      jwtManager.jwtToken = 'test-token';
      // @ts-expect-error: accessing private properties for testing
      jwtManager.expiresAt = now + 3600000;
      // @ts-expect-error: accessing private properties for testing
      jwtManager.authCookieValue = 'test-cookie-value';

      await jwtManager.clear();

      // Check memory values are cleared
      // @ts-expect-error: accessing private properties for testing
      expect(jwtManager.jwtToken).toBeNull();
      // @ts-expect-error: accessing private properties for testing
      expect(jwtManager.expiresAt).toBeNull();
      // @ts-expect-error: accessing private properties for testing
      expect(jwtManager.authCookieValue).toBeNull();

      // Check storage values are cleared
      expect(browser.storage.local.remove).toHaveBeenCalledWith(['jwtToken', 'tokenExpiresAt', 'authCookieValue', 'oauthRefreshToken']);
    });
  });
}); 
