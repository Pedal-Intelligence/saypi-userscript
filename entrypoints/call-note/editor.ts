import { CHAT_APP_HOSTNAMES } from "../../src/chatbots/ChatbotIdentifier";
import getMessage from "../../src/i18n";

// This document only edits one note. It has no network or submission logic.
// The opening message hands over a private port. No text goes to window.
const hosts = new Set(CHAT_APP_HOSTNAMES.map(host => "https://" + host));

export function attachNoteEditor(child: Window) {
  const { location, document } = child;
  const nonce = location.hash.slice(1);
  const field = document.querySelector("textarea")!;

  function openNote(event: MessageEvent) {
    if (!event.isTrusted || child.parent !== child.top || child.parent === child ||
        event.source !== child.parent || !hosts.has(event.origin) ||
        !/^[a-f0-9-]{36}$/.test(nonce) || event.data?.type !== "open-call-note" ||
        event.data.nonce !== nonce || event.ports.length !== 1) return;
    child.removeEventListener("message", openNote);
    const channel = event.ports[0];
    const title = getMessage("callProblemNote") + " " + getMessage("callProblemOptional");
    document.title = title;
    document.documentElement.classList.toggle("dark", event.data.dark === true);
    field.setAttribute("aria-label", title);
    field.placeholder = getMessage("callProblemExample");
    document.getElementById("hint")!.textContent = getMessage("callProblemHint");
    field.value = "";
    field.disabled = false;
    field.oninput = () => channel.postMessage({ type: "length", length: field.value.length });
    field.onkeydown = key => {
      if (key.isTrusted && key.key === "Escape" && !key.isComposing) {
        key.preventDefault();
        channel.postMessage({ type: "escape" });
      }
    };
    channel.onmessage = ({ data }) => {
      if (data !== "read" || field.disabled) return;
      field.disabled = true;
      channel.postMessage({ type: "note", text: field.value });
    };
    child.addEventListener("pagehide", () => {
      field.value = "";
      field.disabled = true;
      channel.close();
    }, { once: true });
    channel.postMessage({ type: "ready" });
  }

  child.addEventListener("message", openNote);
}
