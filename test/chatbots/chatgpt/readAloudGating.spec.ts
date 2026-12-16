import { describe, it, expect, beforeEach, vi } from "vitest";
import EventBus from "../../../src/events/EventBus";
import {
  captureMessagesPresentAtCallStart,
  clearMessagesPresentAtCallStart,
  isMessageNewSinceCallStart,
  initCallStartTracking,
  callLeftChatGPTThread,
  trackChatGPTSubmit,
} from "../../../src/chatbots/chatgpt/readAloudGating";

describe("ChatGPT read-aloud call-start gating", () => {
  beforeEach(() => {
    document.body.innerHTML = "";
    clearMessagesPresentAtCallStart();
  });

  it("treats nothing as new when no call snapshot is active", () => {
    // Outside a call there is no snapshot, so a message can never be "new" — this
    // is what keeps page-load decoration (#245) from marking existing messages.
    expect(isMessageNewSinceCallStart("turn-1")).toBe(false);
  });

  it("treats a message absent from the call-start snapshot as new (new chat → #408)", () => {
    captureMessagesPresentAtCallStart(); // empty: brand-new chat at call start
    expect(isMessageNewSinceCallStart("turn-new")).toBe(true);
  });

  it("treats a message present at call start as not new (#245)", () => {
    const existing = document.createElement("article");
    existing.setAttribute("data-turn-id", "turn-old");
    document.body.appendChild(existing);

    captureMessagesPresentAtCallStart();

    expect(isMessageNewSinceCallStart("turn-old")).toBe(false);
    expect(isMessageNewSinceCallStart("turn-new")).toBe(true);
  });

  it("is conservative when the message has no usable id", () => {
    captureMessagesPresentAtCallStart();
    expect(isMessageNewSinceCallStart(null)).toBe(false);
    expect(isMessageNewSinceCallStart(undefined)).toBe(false);
    expect(isMessageNewSinceCallStart("")).toBe(false);
    expect(isMessageNewSinceCallStart("   ")).toBe(false);
  });

  it("does not consider a thread navigated-to mid-call as new (avoids #245 on cross-thread nav)", () => {
    // Call starts in an existing thread A (its turns are snapshotted).
    const a = document.createElement("article");
    a.setAttribute("data-turn-id", "turn-A");
    document.body.appendChild(a);
    captureMessagesPresentAtCallStart(document, "/c/threadA");

    // Same thread: a freshly-arrived reply is still new.
    expect(isMessageNewSinceCallStart("turn-A-reply", "/c/threadA")).toBe(true);

    // Navigated to a DIFFERENT existing thread mid-call: its last message predates
    // this call and must not be treated as new (it would otherwise be re-read).
    expect(isMessageNewSinceCallStart("turn-B-last", "/c/threadB")).toBe(false);
  });

  it("still treats the first reply as new across the new-chat → /c/<id> route change (#408/#200)", () => {
    // Call starts on a brand-new chat (no thread id) → empty snapshot.
    captureMessagesPresentAtCallStart(document, "/");
    // The reply is decorated AFTER the SPA assigns the thread id; it must stay new.
    trackChatGPTSubmit(document.createElement("textarea"), "/")?.();
    expect(isMessageNewSinceCallStart("turn-first-reply", "/c/brand-new")).toBe(true);
    // Same for the project → thread route change in #200.
    captureMessagesPresentAtCallStart(document, "/g/g-p-abc/project");
    trackChatGPTSubmit(document.createElement("textarea"), "/g/g-p-abc/project")?.();
    expect(isMessageNewSinceCallStart("turn-first-reply", "/g/g-p-abc/c/xyz")).toBe(true);
  });

  it("clears the snapshot when the call ends so nothing is considered new again", () => {
    captureMessagesPresentAtCallStart();
    expect(isMessageNewSinceCallStart("x")).toBe(true);
    clearMessagesPresentAtCallStart();
    expect(isMessageNewSinceCallStart("x")).toBe(false);
  });

  it.each([
    ["/", "/uc/one", "/uc/two"],
    ["/", "/c/one", "/"],
    ["/g/project", "/g/project/c/one", "/c/two"],
  ])("keeps the first chat URL from %s but detects leaving %s (#799)", (start, first, next) => {
    captureMessagesPresentAtCallStart(document, start);
    trackChatGPTSubmit(document.createElement("textarea"), start)?.();
    expect(callLeftChatGPTThread(first)).toBe(false);
    expect(callLeftChatGPTThread(first + "/")).toBe(false);
    expect(callLeftChatGPTThread(next)).toBe(true);
  });

  it.each([
    ["/", "/?temporary-chat=true"],
    ["/?temporary-chat=true", "/"],
    ["/c/one?model=one", "/c/one?temporary-chat=true"],
    ["/c/one?temporary-chat=true", "/g/project/c/one"],
  ])("rejects speech and playback crossing from %s to %s (#834)", (start, next) => {
    const original = window.location.href;
    try {
      window.history.replaceState(null, "", start);
      captureMessagesPresentAtCallStart();
      window.history.replaceState(null, "", next);
      expect(callLeftChatGPTThread()).toBe(true);
      expect(isMessageNewSinceCallStart("other-session")).toBe(false);
    } finally {
      window.history.replaceState(null, "", original);
    }
  });

  it.each([
    ["/", "/c/other?temporary-chat=true"],
    ["/?temporary-chat=true", "/c/new?temporary-chat=false"],
  ])("pending Send from %s cannot switch privacy modes at %s (#834)", (start, first) => {
    captureMessagesPresentAtCallStart(document, start);
    trackChatGPTSubmit(document.createElement("textarea"), start)?.();
    expect(callLeftChatGPTThread(first)).toBe(true);
    expect(isMessageNewSinceCallStart("other-session", first)).toBe(false);
  });

  it.each([
    ["/", "/c/one?temporary-chat=false", "/c/one"],
    ["/?temporary-chat=true", "/c/new?temporary-chat=true", "/c/new?model=next&temporary-chat=true"],
    ["/?temporary-chat=true", "/c/new", "/c/new?temporary-chat=false"],
  ])("follows a compatible first URL from %s to %s (#834)", (start, first, next) => {
    captureMessagesPresentAtCallStart(document, start);
    trackChatGPTSubmit(document.createElement("textarea"), start)?.();
    expect(callLeftChatGPTThread(first)).toBe(false);
    expect(callLeftChatGPTThread(next)).toBe(false);
  });

  it("ignores model and hash changes, then follows only the verified first thread (#834)", () => {
    captureMessagesPresentAtCallStart(document, "/?model=first&temporary-chat=true");
    const route = "/?temporary-chat=true&model=next#tools";
    expect(callLeftChatGPTThread(route)).toBe(false);
    trackChatGPTSubmit(document.createElement("textarea"), route)?.();
    expect(callLeftChatGPTThread("/c/new")).toBe(false);
    expect(isMessageNewSinceCallStart("first", "/c/new?model=next")).toBe(true);
    expect(callLeftChatGPTThread("/c/new?temporary-chat=true")).toBe(true);
  });

  it("checks the current call when navigation and a restart race (#799)", () => {
    captureMessagesPresentAtCallStart(document, "/c/old");
    clearMessagesPresentAtCallStart();
    expect(callLeftChatGPTThread("/c/new")).toBe(false);
    captureMessagesPresentAtCallStart(document, "/c/new");
    expect(callLeftChatGPTThread("/g/project/c/new")).toBe(false);
    expect(callLeftChatGPTThread("/c/old")).toBe(true);
  });

  it.each(["/uc/previous", "/c/previous", "/codex", "/g/another/project"])(
    "leaves a new chat before the first send on navigation to %s (#801)", path => {
      captureMessagesPresentAtCallStart(document, "/");
      expect(callLeftChatGPTThread("/")).toBe(false);
      expect(isMessageNewSinceCallStart("old-reply", path)).toBe(false);
      expect(callLeftChatGPTThread(path)).toBe(true);
    },
  );

  it("does not give a new call the previous call’s send (#801)", () => {
    captureMessagesPresentAtCallStart(document, "/");
    const previous = trackChatGPTSubmit(document.createElement("textarea"), "/");
    captureMessagesPresentAtCallStart(document, "/");
    previous?.();
    expect(callLeftChatGPTThread("/c/old")).toBe(true);
  });

  it("does not keep a stale send after the assignment window (#801)", () => {
    const now = vi.spyOn(performance, "now").mockReturnValue(0);
    try {
      captureMessagesPresentAtCallStart(document, "/");
      trackChatGPTSubmit(document.createElement("textarea"), "/")?.();
      now.mockReturnValue(31_000);
      expect(callLeftChatGPTThread("/c/old")).toBe(true);
    } finally {
      now.mockRestore();
    }
  });

  it("captures on session:started and clears on session:ended", () => {
    const present = document.createElement("article");
    present.setAttribute("data-turn-id", "turn-present");
    document.body.appendChild(present);

    initCallStartTracking();

    EventBus.emit("session:started");
    expect(isMessageNewSinceCallStart("turn-present")).toBe(false);
    expect(isMessageNewSinceCallStart("turn-later")).toBe(true);

    EventBus.emit("session:ended");
    expect(isMessageNewSinceCallStart("turn-later")).toBe(false);
  });
});
