import { CHAT_APP_HOSTNAMES } from "../chatbots/ChatbotIdentifier";
import { validProblem } from "./CallProblem";

function trusted(sender: chrome.runtime.MessageSender | undefined, id: string) {
  if (!id || sender?.id !== id || sender.frameId !== 0 || !sender.url ||
    typeof sender.tab?.id !== "number" || sender.tab.incognito !== false) return false;
  try {
    const { origin } = new URL(sender.url);
    return CHAT_APP_HOSTNAMES.some(host => origin === "https://" + host);
  } catch {
    return false;
  }
}

// A dedicated port avoids broadcasting the free-text note to audio, logging,
// analytics or the general JWT-authenticated API transport.
export function receiveProblem(port: chrome.runtime.Port, id: string,
  allowed: () => Promise<boolean>, post: typeof fetch = fetch) {
  if (!trusted(port.sender, id)) {
    port.disconnect();
    return;
  }
  let used = false;
  port.onMessage.addListener(async (data: unknown) => {
    if (used) return;
    used = true;
    let accepted = false;
    try {
      if (validProblem(data) && await allowed()) {
        const response = await post("https://www.saypi.ai/api/call-problems", {
          method: "POST", cache: "no-store", credentials: "omit", redirect: "error",
          referrerPolicy: "no-referrer", headers: { "Content-Type": "application/json" },
          body: JSON.stringify(data), signal: AbortSignal.timeout(6000),
        });
        accepted = response.status === 204;
      }
    } catch {
      // Delivery is uncertain. Don't log the error payload, queue or retry.
    }
    try { port.postMessage(accepted); } catch { /* The tab closed. */ }
  });
}
