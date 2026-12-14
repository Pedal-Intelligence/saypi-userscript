import { browser } from 'wxt/browser';
import { config } from '../ConfigModule';

// auth-shared.js - Shared authentication functionality for popup UI

// Track auth button state
let isAuthInProgress = false;

function accountStatus(key) {
  const result = document.getElementById('account-result');
  if (result) result.textContent = key ? chrome.i18n.getMessage(key) : '';
}

/**
 * Sets the auth button to loading state
 * @param {boolean} loading - Whether to show loading state
 */
function setAuthButtonLoading(loading) {
  const authButton = document.getElementById('auth-button');
  if (!authButton) return;

  isAuthInProgress = loading;

  if (loading) {
    accountStatus('studioConnecting');
    authButton.disabled = true;
    authButton.classList.add('auth-loading');
    // Store original text
    authButton.dataset.originalText = authButton.textContent;
    authButton.innerHTML = `
      <span class="auth-spinner"></span>
      <span>${chrome.i18n.getMessage('signingIn') || 'Signing in...'}</span>
    `;
  } else {
    authButton.disabled = false;
    authButton.classList.remove('auth-loading');
    // Restore original text if available
    if (authButton.dataset.originalText) {
      authButton.textContent = authButton.dataset.originalText;
      delete authButton.dataset.originalText;
    }
  }
}

/**
 * Shows a brief success message on the auth button
 */
function showAuthSuccess() {
  const authButton = document.getElementById('auth-button');
  if (!authButton) return;

  accountStatus('studioSignedIn');
  authButton.classList.add('auth-success');
  authButton.innerHTML = `
    <span>✓</span>
    <span>${chrome.i18n.getMessage('signedIn') || 'Signed in!'}</span>
  `;

  // The UI will be properly updated by refreshAuthUI shortly after
}

/**
 * Updates the authentication UI elements based on the current authentication state
 * @param {boolean} isAuthenticated - Whether the user is authenticated
 * @param {Object} userData - User data from JWT claims (if authenticated)
 */
function updateAuthUI(isAuthenticated, userData = null) {
  const profileStatus = document.getElementById('profile-status');
  const profileName = document.getElementById('profile-name');
  const authButton = document.getElementById('auth-button');
  const unauthenticatedMessage = document.getElementById('unauthenticated-message');

  // A deep link can open Account before its first storage read finishes.
  // Keep the action disabled until it has the right label and click handler.
  const initializing = authButton.disabled && !isAuthInProgress;

  // Clear loading state
  if (isAuthInProgress) {
    setAuthButtonLoading(false);
  }

  // First, remove any existing click handlers to prevent duplicates
  authButton.removeEventListener('click', handleSignIn);
  authButton.removeEventListener('click', handleSignOut);

  // Clear any success/loading classes
  authButton.classList.remove('auth-loading', 'auth-success');

  const signedIn = Boolean(isAuthenticated && userData?.name);
  document.getElementById('account-link')?.classList.toggle('connected', signedIn);
  accountStatus(signedIn ? 'studioSignedIn' : null);

  if (signedIn) {
    // User is signed in
    profileStatus.classList.add('hidden');
    profileName.classList.remove('hidden');
    // Update button to show Sign Out
    authButton.setAttribute('data-i18n', 'signOut');
    authButton.textContent = chrome.i18n.getMessage('signOut');
    // Use i18n for greeting with name
    profileName.textContent = chrome.i18n.getMessage('greeting', [userData.name]);
    // Add sign out handler
    authButton.addEventListener('click', handleSignOut);
    // Hide unauthenticated inline message if present
    if (unauthenticatedMessage) {
      unauthenticatedMessage.classList.add('hidden');
    }
    // Restore quota display when available
    if (typeof window.restoreAuthenticatedDisplay === 'function') {
      window.restoreAuthenticatedDisplay();
    } else if (typeof window.updateQuotaDisplayForAuthState === 'function') {
      window.updateQuotaDisplayForAuthState();
    }
  } else {
    // User is not signed in
    profileStatus.classList.remove('hidden');
    profileName.classList.add('hidden');
    // Update button to show Sign In
    authButton.setAttribute('data-i18n', 'signIn');
    authButton.textContent = chrome.i18n.getMessage('signIn');
    // Add sign in handler
    authButton.addEventListener('click', handleSignIn);
    if (unauthenticatedMessage) {
      unauthenticatedMessage.classList.remove('hidden');
    }
  }

  if (initializing) {
    authButton.disabled = false;
    // showModal focuses Close while the primary action is disabled. Leave
    // focus alone if the user has moved on or already dismissed Account.
    const account = authButton.closest('#account-dialog[open]');
    if (account && document.activeElement === account.querySelector('.close-sheet')) {
      authButton.focus();
    }
  }
}

/**
 * Redirects user to login by opening a new tab with the login URL
 * @param {string} loginUrl - The full URL to the login page
 * @param {string} returnUrl - The URL to return to after login
 */
async function redirectToLogin(loginUrl, returnUrl) {
  // Save the two tab IDs before the provider can complete a fast sign-in.
  // Never claim a dashboard tab that the user already had open.
  let loginId;
  async function forgetReturn() {
    const { authReturnUrl } = await browser.storage.local.get('authReturnUrl');
    if (authReturnUrl?.loginId === loginId) {
      await browser.storage.local.remove('authReturnUrl');
    }
  }
  async function closed(tabId) {
    if (loginId !== tabId) return;
    browser.tabs.onRemoved.removeListener(closed);
    // Another Settings tab may own the next return. Always release our own
    // pending button, but only clear a return record belonging to this tab.
    await forgetReturn().catch(() => {});
    if (isAuthInProgress) {
      setAuthButtonLoading(false);
      accountStatus('studioCancelled');
      document.getElementById('auth-button')?.focus();
    }
  }
  try {
    const origin = await browser.tabs.getCurrent();
    const login = await browser.tabs.create({ url: 'about:blank', active: false });
    loginId = login.id;
    browser.tabs.onRemoved.addListener(closed);
    await browser.storage.local.set({
      authReturnUrl: { url: returnUrl, settingsId: origin?.id, loginId, started: Date.now() },
    });
    await browser.tabs.update(loginId, { url: loginUrl, active: true });
  } catch {
    browser.tabs.onRemoved.removeListener(closed);
    if (loginId !== undefined) {
      await forgetReturn().catch(() => {});
      const tab = await browser.tabs.get(loginId).catch(() => undefined);
      if (tab?.url === 'about:blank') await browser.tabs.remove(loginId).catch(() => {});
    }
    setAuthButtonLoading(false);
    accountStatus('studioLoginError');
  }
}

/**
 * Handler for sign in button click
 * Attempts PKCE authentication first (Chrome), falls back to tab-based flow (Firefox)
 */
function handleSignIn() {
  // Show loading state immediately for user feedback
  setAuthButtonLoading(true);

  // Try PKCE authentication first (works on Chrome with identity API)
  chrome.runtime.sendMessage({ type: 'AUTHENTICATE_WITH_PKCE' }, function(response) {
    if (chrome.runtime.lastError) {
      console.error('PKCE auth message failed:', chrome.runtime.lastError);
      fallbackToTabAuth();
      return;
    }

    if (response && response.success) {
      // PKCE authentication succeeded
      console.log('PKCE authentication successful');
      showAuthSuccess();
      setTimeout(() => refreshAuthUI(), 500);
    } else if (response && response.useFallback) {
      // PKCE not supported (Firefox), use tab-based flow
      console.log('PKCE not supported, using tab flow');
      fallbackToTabAuth();
    } else if (response && response.error === 'auth_cancelled') {
      // User cancelled - just reset the button
      setAuthButtonLoading(false);
      accountStatus('studioCancelled');
      document.getElementById('auth-button')?.focus();
    } else {
      // PKCE failed for another reason, try tab flow as backup
      console.warn('PKCE auth failed:', response?.error, response?.errorDescription);
      fallbackToTabAuth();
    }
  });
}

/**
 * Fallback to tab-based authentication (for Firefox or when PKCE fails)
 */
function fallbackToTabAuth() {
  if (config.authServerUrl) {
    const loginUrl = `${config.authServerUrl}/auth/login`;
    // Return to the extension's settings page after login
    // This enables the return-to-context flow where the auth tab closes
    // and the settings page reopens automatically
    const returnUrl = chrome.runtime.getURL('settings.html');
    redirectToLogin(loginUrl, returnUrl);
  } else {
    // Fallback to using the message API
    chrome.runtime.sendMessage({ type: 'REDIRECT_TO_LOGIN' }, function(response) {
      if (response && response.authenticated) {
        // Token was refreshed successfully, update the UI
        showAuthSuccess();
        setTimeout(() => refreshAuthUI(), 500);
      } else {
        setAuthButtonLoading(false);
        accountStatus('studioLoginError');
      }
    });
  }
}

/**
 * Updates UI after signing out
 * This function handles both auth UI and quota display updates
 */
function updateUIAfterSignOut() {
  // Update auth UI
  updateAuthUI(false);
  
  // Also update quota display if the function is available
  if (typeof window.updateUnauthenticatedDisplay === 'function') {
    window.updateUnauthenticatedDisplay();
  }
}

/**
 * Performs local sign out operations
 * @returns {Promise<void>}
 */
async function performLocalSignOut() {
  if (typeof window.signOut === 'function') {
    await window.signOut();
  } else {
    // Use message API as fallback
    await new Promise(resolve => {
      chrome.runtime.sendMessage({ type: 'SIGN_OUT' }, resolve);
    });
  }
  updateUIAfterSignOut();
}

/**
 * Handler for sign out button click
 */
function handleSignOut() {
  // First, call the SaaS logout endpoint to invalidate the server session
  logoutFromSaas()
    .then(() => performLocalSignOut())
    .catch(error => {
      console.error('Error during logout:', error);
      // Continue with local logout even if server logout fails
      performLocalSignOut();
    });
}

/**
 * Calls the SaaS server logout endpoint to invalidate the session
 * @returns {Promise<boolean>} Whether the logout was successful
 */
async function logoutFromSaas() {
  try {
    // Use configured auth host when available, otherwise fall back to production
    const baseUrl = config.authServerUrl || 'https://www.saypi.ai';
    
    const logoutUrl = `${baseUrl}/api/auth/logout`;
    
    const response = await fetch(logoutUrl, {
      method: 'POST',
      credentials: 'include', // Important: This sends cookies with the request
    });
    
    const result = await response.json();
    console.log('Logout result:', result);
    
    return result.success;
  } catch (error) {
    console.error('Logout failed:', error);
    return false;
  }
}

/**
 * Refreshes the authentication UI by fetching the latest JWT claims
 */
function refreshAuthUI() {
  chrome.runtime.sendMessage({ type: 'GET_JWT_CLAIMS' }, function(response) {
    if (response && response.claims && response.claims.name) {
      updateAuthUI(true, response.claims);
    } else {
      updateAuthUI(false);
    }
  });
}

// Export functions to global scope for use in other scripts
window.updateAuthUI = updateAuthUI;
window.handleSignIn = handleSignIn;
window.handleSignOut = handleSignOut;
window.refreshAuthUI = refreshAuthUI;
window.logoutFromSaas = logoutFromSaas;
window.updateUIAfterSignOut = updateUIAfterSignOut;
window.performLocalSignOut = performLocalSignOut;
window.setAuthButtonLoading = setAuthButtonLoading;
window.showAuthSuccess = showAuthSuccess;
window.fallbackToTabAuth = fallbackToTabAuth;

export {};
