// The closed shadow root hides the note from host DOM queries. Focus sees
// the outer host as document.activeElement, never the individual controls.
let current: HTMLElement | null = null;

let closedAt = -Infinity;

// Cancel or Send may be directly over Retry or the handset in Focus.
// Ignore a rapid second tap on either pickup target, never a keyboard
// activation or a request to stop an existing call.
export function isReportFollowupTap(event: MouseEvent) {
  return event.detail > 0 && performance.now() - closedAt < 500;
}

export function reportHost() {
  return current?.isConnected ? current : null;
}

export function registerReport(host: HTMLElement) {
  current = host;
  return () => {
    if (current !== host) return;
    current = null;
    closedAt = performance.now();
  };
}
