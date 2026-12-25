import { describe, expect, it } from "vitest";
import { isSpeechUrl } from "../../src/audio/speechUrl";

const API = "https://api.saypi.ai";

describe("isSpeechUrl", () => {
  it.each([
    `${API}/speak/5dbec6ff-9ee8-43fa-a9c1-e6bd51e9dfc6/stream?voice_id=x&lang=en-GB`,
    `${API}/speak/5dbec6ff/stream?voice_id=x&attempt=2`,
    `${API}/speak/5dbec6ff`,
    `${API}/voices/nova/sample?v=0a1b`,
  ])("accepts %s", url => expect(isSpeechUrl(url, API)).toBe(true));

  it.each([
    ["another host", "https://evil.example/speak/1/stream"],
    ["a lookalike host", "https://api.saypi.ai.evil.example/speak/1/stream"],
    ["credentials that disguise the host", "https://api.saypi.ai@evil.example/speak/1/stream"],
    ["embedded credentials", "https://user:pass@api.saypi.ai/speak/1/stream"],
    ["plain HTTP", "http://api.saypi.ai/speak/1/stream"],
    ["another port", "https://api.saypi.ai:8443/speak/1/stream"],
    ["another endpoint", `${API}/voices`],
    ["a path that climbs out", `${API}/speak/../status`],
    ["Pi's own speech", "https://pi.ai/api/chat/voice?messageSid=1"],
    ["a data URL", "data:audio/mpeg;base64,AAAA"],
    ["nonsense", "not a url"],
    ["nothing", undefined],
  ])("refuses %s", (_, url) => expect(isSpeechUrl(url, API)).toBe(false));

  it("follows the configured API, and accepts nothing without one", () => {
    expect(isSpeechUrl("https://localhost:5001/speak/1/stream", "https://localhost:5001/")).toBe(true);
    expect(isSpeechUrl(`${API}/speak/1/stream`, "https://localhost:5001")).toBe(false);
    expect(isSpeechUrl(`${API}/speak/1/stream`, undefined)).toBe(false);
  });
});
