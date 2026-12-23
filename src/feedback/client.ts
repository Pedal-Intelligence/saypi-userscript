import { REPORT_PORT, validProblem, type CallProblem } from "./CallProblem";

export function sendProblem(report: CallProblem,
  connect = () => chrome.runtime.connect({name: REPORT_PORT})): Promise<boolean> {
  if (!validProblem(report)) return Promise.resolve(false);
  return new Promise(resolve => {
    let port: chrome.runtime.Port | undefined;
    let done = false;
    function finish(accepted: boolean) {
      if (done) return;
      done = true;
      clearTimeout(timeout);
      try { port?.disconnect(); } catch { /* The extension was reloaded. */ }
      resolve(accepted);
    }
    const timeout = setTimeout(() => finish(false), 8000);
    try {
      port = connect();
      port.onMessage.addListener(result => finish(result === true));
      port.onDisconnect.addListener(() => {
        void chrome.runtime.lastError;
        finish(false);
      });
      port.postMessage(report);
    } catch { finish(false); }
  });
}
