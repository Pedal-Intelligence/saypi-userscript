import { browser } from 'wxt/browser';
import { config } from './ConfigModule';
import { serializeApiRequest, shouldRouteViaBackground } from './utils/ApiRequestSerializer';
import { isFirefox as isFirefoxBrowser } from './UserAgentModule';
import EventBus from './events/EventBus';
import { logger } from './LoggingModule';

interface JwtClaims {
  userId: string;
  name: string;
  teamId: string;
  planId: string;
  ttsQuotaRemaining: number;
  ttsQuotaMonthly: number;
  sttQuotaRemaining: number;
  sttQuotaMonthly: number;
  nextQuotaReset: number; // Unix timestamp for quota reset date
  features?: string[]; // Array of feature codes the user is entitled to
  iat: number;
  exp: number;
}

export interface QuotaDetails {
  remaining: number;
  total: number;
  hasQuota: boolean;
  resetDate?: number; // Unix timestamp for quota reset date
}

// Alarm name for JWT refresh scheduling
const JWT_REFRESH_ALARM = 'saypi-jwt-refresh';

// Maximum consecutive refresh failures before clearing auth
const MAX_REFRESH_FAILURES = 3;

// Base retry delay for exponential backoff (1 minute)
const BASE_RETRY_DELAY_MS = 60 * 1000;

// Export the class for testing
export class JwtManager {
  // The JWT token used for API authorization
  private jwtToken: string | null = null;
  // When the JWT token expires (in milliseconds since epoch)
  private expiresAt: number | null = null;
  // Value of the auth_session cookie - used as fallback when cookies can't be sent
  private authCookieValue: string | null = null;
  // OAuth refresh token for PKCE flow
  private oauthRefreshToken: string | null = null;
  // Promise that resolves when initialization is complete
  private initializationPromise: Promise<void>;
  // Track if initialization has completed
  private isInitialized: boolean = false;
  // Track consecutive refresh failures for exponential backoff
  private refreshFailureCount: number = 0;
  // Flag to prevent race conditions during sign-out
  private isClearing: boolean = false;
  // isClearing resets when storage removal completes. A later network reply
  // or timer from the old session must still be ignored.
  private sessionRevision = 0;
  // Token rotation supersedes stale writes, but it doesn't change which
  // account owns a phrase that is waiting for its first authorization.
  private accountRevision = 0;
  private storageRead = 0;
  private onboarding: 'pending' | Promise<boolean> | undefined;
  private nextUploadCheck = 0;

  constructor() {
    // Load token from storage on initialization
    this.initializationPromise = this.loadFromStorage().then(() => {
      this.isInitialized = true;
      logger.debug('[status] JwtManager initialized');
    });
  }

  /**
   * Ensures the JwtManager is fully initialized before proceeding
   * @returns Promise that resolves when initialization is complete
   */
  public async ensureInitialized(): Promise<void> {
    if (this.isInitialized) {
      return Promise.resolve();
    }
    return this.initializationPromise;
  }

  /**
   * Check if the JwtManager has completed initialization
   * @returns true if initialization is complete, false otherwise
   */
  public isReady(): boolean {
    return this.isInitialized;
  }

  // Completing the web wizard doesn't emit another cookie event. Start
  // recovery alongside mic setup. The first upload can join the same request
  // or start it on browsers that handle mic permission in the tab.
  public resumeOnboarding(source: 'pickup' | 'upload' = 'pickup'): Promise<boolean> | undefined {
    if (this.isAuthenticated() || !this.onboarding) return;
    if (this.onboarding === 'pending') {
      // A call can span several phrases before onboarding is finished.
      if (source === 'upload' && Date.now() < this.nextUploadCheck) return;
      this.nextUploadCheck = Date.now() + 30_000;
      const attempt = this.refresh();
      this.onboarding = attempt;
      void attempt.finally(() => {
        if (this.onboarding === attempt) this.onboarding = undefined;
      });
    }
    return this.onboarding;
  }

  public async getTranscriptionAuthHeader(): Promise<string | null> {
    const revision = this.accountRevision;
    // The first upload can wake a worker that lost the in-memory pending flag.
    const recovery = this.isInitialized ? this.resumeOnboarding('upload') : this.initializationPromise;
    if (!recovery) return this.getAuthHeader();

    // A stalled login must not block speech indefinitely or charge a phrase
    // to an account that signed in while the request was waiting.
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([recovery, new Promise<void>(resolve => {
        timer = setTimeout(resolve, 2_000);
      })]);
      return revision === this.accountRevision ? this.getAuthHeader() : null;
    } finally {
      clearTimeout(timer);
    }
  }

  public async loadFromStorage(mode: 'recover' | 'observe' = 'recover'): Promise<void> {
    const read = ++this.storageRead;
    const revision = this.sessionRevision;
    try {
      logger.debug('[status] Loading token from storage');
      const { jwtToken, tokenExpiresAt, authCookieValue, oauthRefreshToken } = await browser.storage.local.get(['jwtToken', 'tokenExpiresAt', 'authCookieValue', 'oauthRefreshToken']);

      if (revision !== this.sessionRevision || read !== this.storageRead || this.isClearing) return;

      if (mode === 'observe') {
        // A notification can follow a newer login or a logout. Mirror the
        // latest snapshot without exchanging or writing back any credentials.
        const valid = jwtToken && tokenExpiresAt > Date.now();
        const token = valid ? jwtToken : null;
        const expires = valid ? tokenExpiresAt : null;
        if (this.jwtToken === token && this.expiresAt === expires &&
            this.authCookieValue === (authCookieValue ?? null) &&
            this.oauthRefreshToken === (oauthRefreshToken ?? null)) return;

        const sameWebSession = !!token && !!authCookieValue && this.authCookieValue === authCookieValue;
        this.forgetLocalSession(sameWebSession);
        this.jwtToken = token;
        this.expiresAt = expires;
        this.authCookieValue = authCookieValue ?? null;
        this.oauthRefreshToken = oauthRefreshToken ?? null;
        if (expires && expires > Date.now() + 60_000) void this.scheduleRefresh();
        return;
      }

      // Always load authCookieValue if present
      if (authCookieValue) {
        this.authCookieValue = authCookieValue;
      }

      // Load OAuth refresh token if present
      if (oauthRefreshToken) {
        this.oauthRefreshToken = oauthRefreshToken;
      }

      if (jwtToken && tokenExpiresAt) {
        logger.debug('[status] Token loaded from storage');
        this.jwtToken = jwtToken;
        this.expiresAt = tokenExpiresAt;
        this.scheduleRefresh();
      } else {
        logger.debug('[status] No token found in storage');

        // If we have OAuth refresh token but no JWT, attempt OAuth refresh
        if (oauthRefreshToken) {
          logger.debug('[status] Found OAuth refresh token but no JWT - attempting OAuth refresh');
          try {
            await this.refreshWithOAuth();
            if (this.isAuthenticated()) {
              logger.debug('[status] Successfully recovered authentication state from OAuth refresh token');
              return;
            }
          } catch (error) {
            logger.debug('[status] Failed to refresh using OAuth refresh token:', error);
          }
        }

        if (revision !== this.sessionRevision) return;
        // If we have authCookieValue but no JWT token, attempt to refresh
        // This handles extension reload scenarios where JWT data is lost but auth cookie remains
        if (authCookieValue) {
          logger.debug('[status] Found auth cookie but no JWT token - attempting refresh to recover authentication');
          try {
            await this.refresh(true, true); // Force refresh with silent 401 handling
            if (this.isAuthenticated()) {
              logger.debug('[status] Successfully recovered authentication state from auth cookie');
            } else {
              logger.debug('[status] Failed to recover authentication - auth cookie may be invalid');
            }
          } catch (error) {
            logger.debug('[status] Failed to refresh token using stored auth cookie:', error);
            // Don't throw here - we want initialization to complete even if refresh fails
          }
        }
      }
    } catch (error) {
      if (mode === 'observe' && read === this.storageRead && revision === this.sessionRevision) {
        this.forgetLocalSession();
      }
      logger.error('[status] Failed to load token from storage:', error);
    }
  }

  private async saveToStorage(): Promise<void> {
    // A snapshot requested before this write can still contain the empty
    // token from verification, even after fallback sign-in has succeeded.
    this.storageRead++;
    try {
      await browser.storage.local.set({
        jwtToken: this.jwtToken,
        tokenExpiresAt: this.expiresAt,
        authCookieValue: this.authCookieValue,
        oauthRefreshToken: this.oauthRefreshToken
      });
    } catch (error) {
      logger.error('Failed to save token to storage:', error);
    }
  }

  private scheduleForSession(revision: number, delay: number, run: () => void): void {
    setTimeout(() => {
      if (revision === this.sessionRevision) run();
    }, delay);
  }

  private async scheduleRefresh(): Promise<void> {
    const revision = this.sessionRevision;
    // Clear any existing alarm
    await this.clearRefreshAlarm();

    if (revision !== this.sessionRevision || !this.expiresAt) return;

    // Schedule refresh 1 minute before expiration
    const refreshTime = this.expiresAt - Date.now() - 60000;
    if (refreshTime <= 0) {
      this.performRefresh();
      return;
    }

    // Use browser.alarms which survives service worker suspension
    // delayInMinutes must be at least 1 minute in production, but can be less in dev
    const delayInMinutes = Math.max(refreshTime / 60000, 0.5);

    try {
      await browser.alarms.create(JWT_REFRESH_ALARM, {
        delayInMinutes
      });
      logger.debug(`[JwtManager] Scheduled token refresh in ${delayInMinutes.toFixed(1)} minutes`);
    } catch (error) {
      // Fallback to setTimeout if alarms API is not available (e.g., content script context)
      logger.debug('[JwtManager] Alarms API not available, using setTimeout fallback');
      this.scheduleForSession(revision, refreshTime, () => this.performRefresh());
    }
  }

  /**
   * Perform token refresh using the appropriate method
   * Prefers OAuth refresh token over cookie-based refresh
   */
  public async performRefresh(): Promise<void> {
    // Don't refresh if we're in the middle of clearing auth state
    if (this.isClearing) {
      logger.debug('[JwtManager] Skipping refresh - auth is being cleared');
      return;
    }

    if (this.oauthRefreshToken) {
      logger.debug('[JwtManager] Using OAuth refresh token');
      await this.refreshWithOAuth();
    } else {
      logger.debug('[JwtManager] Using cookie-based refresh');
      await this.refresh();
    }
  }

  /**
   * Clear the JWT refresh alarm
   */
  private async clearRefreshAlarm(): Promise<void> {
    try {
      await browser.alarms.clear(JWT_REFRESH_ALARM);
    } catch (error) {
      // Alarms API may not be available in all contexts
    }
  }

  /**
   * Get the alarm name for external handlers
   */
  public static getRefreshAlarmName(): string {
    return JWT_REFRESH_ALARM;
  }

  /**
   * Stores the value of the auth_session cookie
   * This is used as a fallback authentication method when cookies can't be sent
   * due to browser security restrictions
   */
  public async storeAuthCookieValue(cookieValue: string, source: 'change' | 'poll' | 'startup' = 'startup'): Promise<void> {
    logger.debug('Storing auth cookie value for fallback authentication');
    // A login can replace the cookie without a preceding sign-out event.
    if (cookieValue !== this.authCookieValue) {
      // A worker wake can rediscover the website cookie after PKCE cleared
      // our fallback. Only a replacement or an explicit login supersedes it.
      if (this.authCookieValue || source === 'change') {
        this.forgetLocalSession();
      } else {
        this.sessionRevision++;
        this.refreshFailureCount = 0;
      }
    }
    this.authCookieValue = cookieValue;
    await this.saveToStorage();
  }

  private parseDuration(duration: string): number {
    if (duration === undefined || duration === null) {
      logger.error('Auth server error: parseDuration called with undefined/null duration', {
        durationType: typeof duration
      });
      throw new Error('Invalid duration: undefined or null value received from auth server');
    }
    
    if (typeof duration !== 'string') {
      logger.error('Auth server error: parseDuration called with non-string duration', {
        durationType: typeof duration
      });
      throw new Error(`Invalid duration type: expected string, got ${typeof duration}`);
    }
    
    const match = duration.match(/^(\d+)(m|h|d|s)$/);
    if (!match) {
      logger.error('Auth server error: Invalid duration format from server', {
        expectedFormat: 'number + unit (s/m/h/d), e.g. "1h", "30m"'
      });
      throw new Error('Invalid duration format from auth server (expected e.g. "1h" or "30m")');
    }
    
    const value = parseInt(match[1]);
    const unit = match[2];
    
    switch (unit) {
      case 's': return value * 1000;
      case 'm': return value * 60 * 1000;
      case 'h': return value * 60 * 60 * 1000;
      case 'd': return value * 24 * 60 * 60 * 1000;
      default: throw new Error(`Unknown duration unit: ${unit}`);
    }
  }

  public async initialize(): Promise<void> {
    // Check if the user is already authenticated with the auth server
    // by verifying if the auth_session cookie exists
    try {
      if (browser.cookies && config.authServerUrl) {
        const revision = this.sessionRevision;
        const cookie = await browser.cookies.get({
          name: 'auth_session',
          url: config.authServerUrl
        });
        
        if (cookie && revision === this.sessionRevision) {
          // Store the cookie value for fallback authentication
          await this.storeAuthCookieValue(cookie.value);
          
          if (this.authCookieValue === cookie.value) await this.refresh();
        }
      }
    } catch (error) {
      logger.error('Failed to check auth cookie during initialization:', error);
    }
  }

  // A poll can discover a new website login after the browser missed the
  // cookie notification. Never pair its JWT with the old user's OAuth renewal.
  private reconcileWebIdentity(previous: JwtClaims | null, userId: unknown): boolean {
    if (typeof userId !== 'string' || !userId || userId === previous?.userId) return false;
    // A silent 401 can leave a renewable login with no claims. Only retain
    // that renewal if we can establish it belongs to the confirmed user.
    if (!previous?.userId && !this.oauthRefreshToken) return false;
    const cookie = this.authCookieValue;
    this.forgetLocalSession();
    this.authCookieValue = cookie;
    return true;
  }

  /**
   * Refreshes the JWT token using the auth_session cookie. Returns true only
   * when this attempt installed a fresh token. A previous token can remain valid.
   * Uses a dual approach:
   * 1. Sends the cookie via credentials: 'include' (primary)
   * 2. Sends the cookie value in the request body (fallback)
   */
  public async refresh(force: boolean = false, silent401: boolean = true): Promise<boolean> {
    // Don't refresh if we're in the middle of clearing auth state
    if (this.isClearing) {
      logger.debug('[JwtManager] Skipping refresh - auth is being cleared');
      return false;
    }

    if (!config.authServerUrl) {
      logger.warn('Auth server URL not configured');
      return false;
    }

    // Skip refresh if we have a valid token and this isn't a forced refresh
    if (!force && this.isAuthenticated() && this.expiresAt && this.expiresAt > Date.now() + 60000) {
      logger.debug('Skipping token refresh - current token still valid');
      return false;
    }

    let revision = this.sessionRevision;
    const account = this.accountRevision;
    const cookie = this.authCookieValue;
    try {
      // The correct endpoint path is /api/auth/refresh
      const refreshUrl = `${config.authServerUrl}/api/auth/refresh`;
      logger.debug(`Refreshing token from ${refreshUrl}`);
      
      // Build the request options
      const requestOptions: RequestInit = {
        method: 'POST',
        credentials: 'include', // Primary: Send cookies automatically
        headers: {
          'Content-Type': 'application/json',
          // Use extension origin if available, otherwise fallback to a safe default
          // This avoids issues with window.location.origin in service worker contexts
          'Origin': this.getExtensionOrigin(),
        }
      };
      
      // Add auth cookie value to request body as fallback alongside credentials-based auth
      const isFirefoxBrowser = this.isFirefoxBrowser();
      if (isFirefoxBrowser) {
        logger.debug('Firefox detected: relying on credentials:include for cookie transmission');
      }

      const refreshPayload: Record<string, string> = {};

      if (this.authCookieValue) {
        logger.debug('Including auth cookie value in request body as fallback');
        refreshPayload.auth_session = this.authCookieValue; // Server expects 'auth_session' parameter
      }

      requestOptions.body = JSON.stringify(refreshPayload);
      
      // Decide whether to route via background to avoid CSP issues
      let respOk = false;
      let respStatus = 0;
      let respBody: any = null;

      const shouldProxy = this.shouldUseBackgroundProxy(refreshUrl);
      let proxyHandled = false;

      let proxyError: unknown = null;

      if (shouldProxy) {
        try {
          const serialized = await serializeApiRequest(
            refreshUrl,
            { ...(requestOptions as any), responseType: 'json' as const }
          );
          const bg = await browser.runtime.sendMessage({ type: 'API_REQUEST', ...serialized });
          if (!bg?.success) {
            throw new Error(bg?.error || 'Background API request failed');
          }
          const data = bg.response;
          respOk = !!data.ok;
          respStatus = data.status;
          respBody = data.body;
          proxyHandled = true;
        } catch (error) {
          proxyError = error;
          if (this.isMissingProxyReceiverError(error)) {
            logger.warn('Background proxy unavailable in this context, falling back to direct fetch');
          } else {
            logger.warn('Background proxy refresh request failed, falling back to direct fetch', error);
          }
        }
      }

      if (!proxyHandled) {
        if (proxyError && !this.isMissingProxyReceiverError(proxyError)) {
          logger.debug('Retrying token refresh with direct fetch after proxy failure');
        }
        const response = await fetch(refreshUrl, requestOptions);
        respOk = response.ok;
        respStatus = response.status;
        try {
          respBody = await response.json();
        } catch {
          respBody = null;
        }
      }

      if (revision !== this.sessionRevision) {
        // Rotation can finish before a poll discovers a different website
        // identity. Accept that lookup only for the same login and cookie.
        // Never replay an error or cross a sign-out or a new login.
        if (!respOk || account !== this.accountRevision || !cookie ||
            cookie !== this.authCookieValue || !this.oauthRefreshToken) return false;
        revision = this.sessionRevision;
      }
      if (!respOk) {
        // Special handling for 403 responses during onboarding
        if (respStatus === 403) {
          logger.info('User has a valid session but profile is not fully populated yet (likely during onboarding)');

          // Don't clear the authentication state
          // Schedule another refresh attempt after 1 minute
          this.scheduleForSession(revision, 60000, () => this.refresh());

          return false; // Exit without throwing an error
        }

        // Special handling for 401 responses during polling
        if (respStatus === 401 && silent401) {
          logger.debug('Auth check during polling: not authenticated (expected)');

          // Clear the token but don't log an error
          this.jwtToken = null;
          this.expiresAt = null;
          await this.saveToStorage();

          return false; // Exit without throwing an error
        }

        throw new Error(`Failed to refresh token: HTTP ${respStatus}`);
      }

      // Response bodies and JSON parser errors can contain credentials.
      // Keep failure messages diagnostic without echoing any payload.
      if (!respBody) {
        throw new Error('Token refresh failed: empty response from auth server');
      }

      let parsedBody = respBody;
      if (typeof respBody === 'string') {
        try {
          parsedBody = JSON.parse(respBody);
        } catch {
          throw new Error('Token refresh failed: invalid JSON response from auth server');
        }
      }

      // Verification issues the session cookie before the web wizard creates
      // a team. Keep the cookie for the next tab or normal worker poll.
      if (parsedBody?.requiresOnboarding === true && parsedBody.error === 'onboarding_incomplete') {
        const switched = this.reconcileWebIdentity(this.getClaims(), parsedBody.userId);
        this.onboarding = 'pending';
        if (switched) await this.saveToStorage();
        return false;
      }
      const { token, expiresIn } = parsedBody || {};
      if (typeof token !== 'string' || !token || /\s/.test(token)) {
        throw new Error('Token refresh failed: invalid token returned by auth server');
      }
      if (!expiresIn) {
        throw new Error('Token refresh failed: no expiration time returned by auth server');
      }

      // Get the old claims to compare
      const oldClaims = this.getClaims();
      
      // Parse before replacing either half of a previously valid session.
      const now = Date.now();
      const expiresAt = now + this.parseDuration(expiresIn);
      if (!Number.isSafeInteger(expiresAt) || expiresAt <= now) {
        throw new Error('Token refresh failed: invalid expiration time');
      }
      const newClaims = this.readClaims(token);
      if (this.reconcileWebIdentity(oldClaims, newClaims?.userId)) revision = this.sessionRevision;
      this.jwtToken = token;
      this.expiresAt = expiresAt;
      this.onboarding = undefined;
      
      await this.saveToStorage();
      if (revision !== this.sessionRevision) return false;

      // Reset failure count on successful refresh
      this.refreshFailureCount = 0;

      this.scheduleRefresh();

      // Check if features have changed
      if (this.haveClaimsChanged(oldClaims, newClaims)) {
        logger.debug('JWT claims have changed, emitting event');
        EventBus.emit('jwt:claims:changed', { newClaims });
      }
      return true;
    } catch (error) {
      if (revision !== this.sessionRevision) return false;
      this.refreshFailureCount++;
      logger.error(`Failed to refresh token (attempt ${this.refreshFailureCount}/${MAX_REFRESH_FAILURES}):`, error);

      if (this.refreshFailureCount >= MAX_REFRESH_FAILURES) {
        logger.warn('[JwtManager] Max refresh failures reached, clearing auth state');
        this.clear();
        // Emit event so UI can prompt user to re-login
        EventBus.emit('jwt:auth:failed', { reason: 'max_refresh_failures' });
      } else {
        // Schedule retry with exponential backoff
        const retryDelayMs = BASE_RETRY_DELAY_MS * Math.pow(2, this.refreshFailureCount - 1);
        const retryDelayMinutes = retryDelayMs / 60000;
        logger.debug(`[JwtManager] Scheduling retry in ${retryDelayMinutes.toFixed(1)} minutes`);

        try {
          await browser.alarms.create(JWT_REFRESH_ALARM, {
            delayInMinutes: Math.max(retryDelayMinutes, 0.5)
          });
        } catch (alarmError) {
          // Fallback to setTimeout if alarms API not available
          this.scheduleForSession(revision, retryDelayMs, () => this.refresh());
        }
      }
      return false;
    }
  }

  /**
   * Compare old and new claims to detect changes, especially in features
   */
  private haveClaimsChanged(oldClaims: JwtClaims | null, newClaims: JwtClaims | null): boolean {
    // If either is null, consider it a change
    if (!oldClaims || !newClaims) return true;
    
    // Check if features have changed
    const oldFeatures = oldClaims.features || [];
    const newFeatures = newClaims.features || [];
    
    // Different features length indicates a change
    if (oldFeatures.length !== newFeatures.length) return true;
    
    // Check if any feature is different
    return oldFeatures.some(feature => !newFeatures.includes(feature)) ||
           newFeatures.some(feature => !oldFeatures.includes(feature));
  }

  public getAuthHeader(): string | null {
    logger.debug('[status] Getting auth header');
    if (!this.jwtToken) return null;
    return `Bearer ${this.jwtToken}`;
  }

  public getClaims(): JwtClaims | null {
    return this.jwtToken ? this.readClaims(this.jwtToken) : null;
  }

  private readClaims(token: string): JwtClaims | null {
    try {
      const base64Url = token.split('.')[1];
      const base64 = base64Url.replace(/-/g, '+').replace(/_/g, '/');
      const jsonPayload = decodeURIComponent(atob(base64).split('').map(c => 
        '%' + ('00' + c.charCodeAt(0).toString(16)).slice(-2)
      ).join(''));
      
      return JSON.parse(jsonPayload);
    } catch {
      logger.error('Failed to parse JWT claims');
      return null;
    }
  }

  public isTokenExpired(): boolean {
    return !!this.expiresAt && this.expiresAt < Date.now();
  }

  /**
   * Do we have a valid JWT token?
   * @returns true if we have obtained a valid JWT token from the auth server, and it is not expired
   */
  public isAuthenticated(): boolean {
    return !!this.jwtToken && !this.isTokenExpired();
  }

  private forgetLocalSession(sameWebSession = false): void {
    this.sessionRevision++;
    if (!sameWebSession) this.accountRevision++;
    this.nextUploadCheck = 0;
    this.onboarding = undefined;
    this.jwtToken = null;
    this.expiresAt = null;
    this.authCookieValue = null;
    this.oauthRefreshToken = null;
    this.refreshFailureCount = 0;
  }

  public async clear(): Promise<void> {
    // Set flag to prevent in-flight refreshes from re-authenticating
    this.isClearing = true;
    this.forgetLocalSession();

    try {
      await this.clearRefreshAlarm();
      await browser.storage.local.remove(['jwtToken', 'tokenExpiresAt', 'authCookieValue', 'oauthRefreshToken']);
      logger.debug('[JwtManager] Auth state cleared successfully');
    } catch (error) {
      logger.error('Failed to clear token from storage:', error);
    } finally {
      this.isClearing = false;
    }
  }

  /**
   * Set tokens from OAuth 2.1 + PKCE flow
   * @param accessToken The JWT access token
   * @param expiresIn Token lifetime in seconds
   * @param refreshToken The OAuth refresh token for token renewal
   */
  public async setOAuthTokens(accessToken: string, expiresIn: number, refreshToken: string): Promise<void> {
    this.accountRevision++;
    // Only an explicit sign-in replaces the website session. A background
    // rotation must not discard a newly discovered cookie during a poll.
    this.authCookieValue = null;
    await this.applyOAuthTokens(accessToken, expiresIn, refreshToken);
  }

  private async applyOAuthTokens(accessToken: string, expiresIn: number, refreshToken: string): Promise<void> {
    // Get the old claims to compare
    const oldClaims = this.getClaims();

    const revision = ++this.sessionRevision;
    this.onboarding = undefined;
    this.jwtToken = accessToken;
    this.expiresAt = Date.now() + (expiresIn * 1000);
    this.oauthRefreshToken = refreshToken;

    await this.saveToStorage();
    if (revision !== this.sessionRevision) return;

    // Reset failure count on successful token set
    this.refreshFailureCount = 0;

    this.scheduleRefresh();

    // Get the new claims
    const newClaims = this.getClaims();

    // Check if features have changed
    if (this.haveClaimsChanged(oldClaims, newClaims)) {
      logger.debug('JWT claims have changed, emitting event');
      EventBus.emit('jwt:claims:changed', { newClaims });
    }

    logger.info('[JwtManager] OAuth tokens set successfully');
  }

  /**
   * Check if we have an OAuth refresh token
   */
  public hasOAuthRefreshToken(): boolean {
    return !!this.oauthRefreshToken;
  }

  /**
   * Refresh tokens using OAuth refresh token
   */
  public async refreshWithOAuth(): Promise<void> {
    // Don't refresh if we're in the middle of clearing auth state
    if (this.isClearing) {
      logger.debug('[JwtManager] Skipping OAuth refresh - auth is being cleared');
      return;
    }

    if (!this.oauthRefreshToken) {
      throw new Error('No OAuth refresh token available');
    }

    if (!config.authServerUrl) {
      throw new Error('Auth server URL not configured');
    }

    const revision = this.sessionRevision;
    const tokenUrl = `${config.authServerUrl}/api/oauth/token`;

    logger.debug('[JwtManager] Refreshing token using OAuth refresh token');

    try {
      const response = await fetch(tokenUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams({
          grant_type: 'refresh_token',
          refresh_token: this.oauthRefreshToken,
          client_id: 'saypi-extension',
        }),
      });

      if (!response.ok) {
        throw new Error(`OAuth token refresh failed: HTTP ${response.status}`);
      }

      const tokens = await response.json().catch(() => {
        throw new Error('OAuth token refresh failed: invalid JSON response');
      });

      if (revision !== this.sessionRevision) return;
      await this.applyOAuthTokens(
        tokens.access_token,
        tokens.expires_in,
        tokens.refresh_token
      );

      logger.info('[JwtManager] OAuth token refresh successful');
    } catch (error) {
      if (revision !== this.sessionRevision) return;
      this.refreshFailureCount++;
      logger.error(`[JwtManager] OAuth refresh failed (attempt ${this.refreshFailureCount}/${MAX_REFRESH_FAILURES}):`, error);

      if (this.refreshFailureCount >= MAX_REFRESH_FAILURES) {
        logger.warn('[JwtManager] Max OAuth refresh failures reached, clearing auth state');
        this.clear();
        EventBus.emit('jwt:auth:failed', { reason: 'max_refresh_failures' });
      } else {
        // Schedule retry with exponential backoff
        const retryDelayMs = BASE_RETRY_DELAY_MS * Math.pow(2, this.refreshFailureCount - 1);
        const retryDelayMinutes = retryDelayMs / 60000;
        logger.debug(`[JwtManager] Scheduling OAuth retry in ${retryDelayMinutes.toFixed(1)} minutes`);

        try {
          await browser.alarms.create(JWT_REFRESH_ALARM, {
            delayInMinutes: Math.max(retryDelayMinutes, 0.5)
          });
        } catch (alarmError) {
          this.scheduleForSession(revision, retryDelayMs, () => this.refreshWithOAuth());
        }
      }

      throw error;
    }
  }

  public getTTSQuotaDetails(): QuotaDetails {
    const claims = this.getClaims();
    if (!claims || typeof claims.ttsQuotaRemaining !== 'number' || typeof claims.ttsQuotaMonthly !== 'number') {
      return {
        remaining: 0,
        total: 0,
        hasQuota: false
      };
    }

    return {
      remaining: claims.ttsQuotaRemaining,
      total: claims.ttsQuotaMonthly,
      hasQuota: claims.ttsQuotaMonthly > 0,
      resetDate: claims.nextQuotaReset
    };
  }

  public getSTTQuotaDetails(): QuotaDetails {
    const claims = this.getClaims();
    if (!claims || typeof claims.sttQuotaRemaining !== 'number' || typeof claims.sttQuotaMonthly !== 'number') {
      return {
        remaining: 0,
        total: 0,
        hasQuota: false
      };
    }

    return {
      remaining: claims.sttQuotaRemaining,
      total: claims.sttQuotaMonthly,
      hasQuota: claims.sttQuotaMonthly > 0,
      resetDate: claims.nextQuotaReset
    };
  }

  /**
   * Gets a safe extension origin value that works in both content scripts and service workers
   */
  private getExtensionOrigin(): string {
    // First try to use the extension's URL
    if (browser?.runtime?.getURL) {
      return new URL(browser.runtime.getURL('')).origin;
    }

    if (typeof chrome !== 'undefined' && chrome.runtime?.getURL) {
      return new URL(chrome.runtime.getURL('')).origin;
    }
    
    // Fallback for content scripts if chrome API is not available
    if (typeof window !== 'undefined' && window.location) {
      return window.location.origin;
    }
    
    // Final fallback - use null which is a valid Origin value
    // This indicates "no particular origin" to the server
    return 'null';
  }

  /**
   * Safely detects if the browser is Firefox, works in both content scripts and service workers
   */
  private isFirefoxBrowser(): boolean {
    try {
      // Try to use the imported function first
      return isFirefoxBrowser();
    } catch (error) {
      // If that fails (e.g., in service worker where navigator might be unavailable),
      // use our fallback detection
      
      // Check if we're in a context with navigator
      if (typeof navigator !== 'undefined' && navigator.userAgent) {
        if (navigator.userAgent.includes('Firefox')) {
          return true;
        }
      }
      
      // Check for browser object (Firefox-specific)
      if (typeof window !== 'undefined' && (window as any).browser !== undefined) {
        return true;
      }
      
      // In service worker context, we can't reliably detect Firefox without navigator
      // If we can't determine, default to false
      // This means we'll include the auth cookie in the body, which is the safer approach
      return false;
    }
  }

  /**
   * Checks if the user is entitled to a specific feature
   * @param featureCode The feature code to check for entitlement
   * @returns boolean True if the user is entitled to the feature, false otherwise
   */
  public hasFeatureEntitlement(featureCode: string): boolean {
    const claims = this.getClaims();
    if (!claims || !claims.features) {
      return false;
    }
    return claims.features.includes(featureCode);
  }

  /**
   * Determines if API requests should be proxied through the background worker
   */
  private shouldUseBackgroundProxy(url: string): boolean {
    if (!shouldRouteViaBackground(url)) {
      return false;
    }
    if (this.isServiceWorkerContext()) {
      return false;
    }
    return Boolean(browser?.runtime?.sendMessage);
  }

  /**
   * Detects whether we're running in the extension's background service worker
   */
  private isServiceWorkerContext(): boolean {
    if (typeof self === 'undefined') {
      return false;
    }

    const globalSelf = self as any;

    return (
      typeof globalSelf === 'object' &&
      typeof globalSelf.skipWaiting === 'function' &&
      typeof globalSelf.clients === 'object'
    );
  }

  private isMissingProxyReceiverError(error: unknown): boolean {
    if (typeof error !== 'object' || error === null) {
      return false;
    }

    const message = (error as any).message;
    if (typeof message !== 'string') {
      return false;
    }

    return message.includes('Receiving end does not exist') || message.includes('Could not establish connection');
  }
}

// Create the singleton instance (private to this module)
const jwtManagerInstance = new JwtManager();

/**
 * Factory function that returns a fully initialized JwtManager instance
 * This is the recommended way to access the JWT manager
 * @returns Promise that resolves to the initialized JwtManager instance
 */
export async function getJwtManager(): Promise<JwtManager> {
  await jwtManagerInstance.ensureInitialized();
  return jwtManagerInstance;
}

/**
 * Synchronous access to JWT manager (use only when you're sure it's initialized)
 * Prefer getJwtManager() for most use cases
 * @returns The JwtManager instance (may not be fully initialized)
 */
export function getJwtManagerSync(): JwtManager {
  return jwtManagerInstance;
}

export default getJwtManager; 
