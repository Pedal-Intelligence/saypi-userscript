import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, it } from "vitest";

const root = resolve(__dirname, "../../_locales");
const read = (locale: string) => JSON.parse(readFileSync(resolve(root, locale, "messages.json"), "utf8"));
const en = read("en");
const KEYS: Record<string, string | undefined> = {
  commandToggleCall: undefined, shortcutNotSet: undefined, shortcutChange: undefined, shortcutHelp: undefined,
  shortcutChangeFirefox: undefined, micLiveTitle: "site", micLiveTitlePrivate: undefined,
  callForgottenTitle: undefined, callForgottenHint: "minutes", callForgottenResume: undefined,
  callShortcutReady: "shortcut", callShortcutReadyNoKeys: undefined,
  commandEditSelection: undefined, ...Object.fromEntries([
    "Title", "Starting", "Listening", "Working", "Quick", "Shorter", "Friendlier", "Grammar", "Cancel", "Done", "Undo",
    "Undone", "Unchanged", "Copy", "NotReplaced", "NotUndone", "Retry", "NoSelection", "Sensitive", "Unreachable", "ChatBusy",
    "NoMicrophone", "NoSpeech", "LongInstruction", "Limit", "Failed",
  ].map(name => [`voiceEdit${name}`, undefined])), voiceEditTooMuchText: "limit",
  commandListen: undefined, ...Object.fromEntries([
    "Title", "Play", "Pause", "Progress", "Loading", "Waiting", "Finished", "Nothing", "Failed", "NoVoice", "VoiceLabel", "VoiceAuto",
  ].map(name => [`listen${name}`, undefined])), listenOffer: "minutes", listenCapped: "minutes",
};
const locales = readdirSync(root, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name);

// The microphone notices matter most to someone who can't read the English ones.
it.each(locales)("%s has every call control, voice edit and Listen string, translated, with its value", locale => {
  const messages = read(locale);
  for (const [key, placeholder] of Object.entries(KEYS)) {
    const entry = messages[key];
    expect(entry?.message, key).toBeTruthy();
    if (locale !== "en") expect(entry.message, key).not.toBe(en[key].message);
    if (!placeholder) continue;
    expect(entry.message, key).toContain(`$${placeholder}$`);
    expect(entry.placeholders[placeholder].content).toBe("$1");
  }
});
