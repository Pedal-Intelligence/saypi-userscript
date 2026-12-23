// The closed shadow root hides the note from host DOM queries. Focus sees
// the outer host as document.activeElement, never the individual controls.
let current: HTMLElement | null = null;

export function reportHost() {
  return current?.isConnected ? current : null;
}

export function registerReport(host: HTMLElement) {
  current = host;
  return () => { if (current === host) current = null; };
}
