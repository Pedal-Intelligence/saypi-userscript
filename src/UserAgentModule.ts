export function isSafari(): boolean {
  return /^((?!chrome|android).)*safari/i.test(navigator.userAgent);
}

export function isFirefox(): boolean {
  return /Firefox/.test(navigator.userAgent);
}

/**
 * Check if the browser is Firefox on Android
 * Used for mobile-specific auth and UI handling
 */
export function isFirefoxAndroid(): boolean {
  return isFirefox() && /Android/.test(navigator.userAgent);
}

/**
 * Check if the browser is Kiwi Browser (Android Chromium with extension support)
 */
export function isKiwiBrowser(): boolean {
  return /Kiwi/.test(navigator.userAgent) && /Android/.test(navigator.userAgent);
}

export function isMobileDevice(): boolean {
  const userAgent =
    typeof navigator !== "undefined" && typeof navigator.userAgent === "string"
      ? navigator.userAgent
      : "";

  if (/Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini/i.test(userAgent)) {
    return true;
  }

  const matchMediaFn = typeof globalThis.matchMedia === "function" ? globalThis.matchMedia : null;
  try {
    return Boolean(matchMediaFn?.("(max-width: 820px)")?.matches);
  } catch {
    return false;
  }
}

/**
 * Check if the browser is a mobile Chromium browser that may lack full offscreen support
 * This includes browsers like Kiwi Browser on Android
 */
export function isMobileChromium(): boolean {
  const userAgent = navigator.userAgent;
  return (
    /Android/.test(userAgent) && 
    /Chrome/.test(userAgent) && 
    !isFirefox() && 
    !isSafari()
  );
}

/**
 * Get detailed browser information for debugging and compatibility checks
 */
export function getBrowserInfo(): {
  name: string;
  isMobile: boolean;
  supportsOffscreen: boolean;
  userAgent: string;
} {
  const userAgent = navigator.userAgent;
  let name = 'Unknown';
  
  if (isFirefox()) {
    name = 'Firefox';
  } else if (isSafari()) {
    name = 'Safari';
  } else if (isMobileChromium()) {
    name = 'Mobile Chromium';
  } else if (/Chrome/.test(userAgent)) {
    name = 'Chrome';
  } else if (/Edge/.test(userAgent)) {
    name = 'Edge';
  }
  
  return {
    name,
    isMobile: isMobileDevice(),
    supportsOffscreen: likelySupportsOffscreen(),
    userAgent
  };
}

/**
 * Check if the browser likely supports offscreen documents
 * This is a heuristic check based on known browser capabilities
 */
export function likelySupportsOffscreen(): boolean {
  // Quick fail for known unsupported browsers
  if (isFirefox() || isSafari()) {
    return false;
  }
  
  // Mobile Chromium browsers may have limited or no offscreen support
  if (isMobileChromium()) {
    return false;
  }
  
  // Desktop Chrome/Edge should support offscreen (Chrome 116+)
  return true;
}

/**
 * Firefox (desktop and Android) has no offscreen documents. Its MV2 background page
 * is a real document, though, so speech can play there instead.
 */
export function playsSpeechInBackgroundPage(): boolean {
  return isFirefox();
}

/**
 * Chat sites whose CSP stops the page loading audio from api.saypi.ai:
 * - Claude.ai: `media-src` lists no Say, Pi origin
 * - ChatGPT: has native "Read Aloud" (works on all browsers), so not listed
 * - Pi.ai: permissive CSP, works on all browsers
 */
export function hostBlocksSpeechMedia(chatbotType: string | null | undefined): boolean {
  return chatbotType === "claude";
}

/**
 * Check if current browser/chatbot combination has known TTS compatibility issues
 * @param chatbotType - The chatbot identifier (e.g., 'claude', 'pi', 'chatgpt')
 * @returns Object with incompatibility info, or null if no issues
 */
export function getTTSCompatibilityIssue(chatbotType: string): {
  hasIssue: boolean;
  browserName: string;
  reason: string;
} | null {
  const browserInfo = getBrowserInfo();

  if (!hostBlocksSpeechMedia(chatbotType)) {
    return null;
  }

  // Any browser that can only play inside the page will fail TTS on these sites
  // (but VAD/STT continues to work)
  if (!browserInfo.supportsOffscreen && !playsSpeechInBackgroundPage()) {
    return {
      hasIssue: true,
      browserName: browserInfo.name + (browserInfo.isMobile ? ' Mobile' : ''),
      reason: 'no-offscreen-csp-blocked'
    };
  }

  return null;
}

export function addUserAgentFlags(): void {
  const element: HTMLElement = document.documentElement;

  if (isFirefoxAndroid()) {
    element.classList.add("firefox-android");
  }

  addDeviceFlags(element);
  //addViewFlags(element); // redundant, as this is called in initMode
}

export function addDeviceFlags(element: HTMLElement): void {
  if (isMobileDevice()) {
    element.classList.add("mobile-device");
  }
}
