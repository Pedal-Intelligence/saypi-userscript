import { describe, it, expect, vi, beforeEach } from "vitest";

// Mock the heavy module-level dependencies so CallButton imports cleanly in jsdom.
vi.mock("../../src/i18n", () => ({
  default: (key: string, sub?: string) => (sub ? `${key}:${sub}` : key),
}));
vi.mock("../../src/AnimationModule", () => ({
  default: { startAnimation: vi.fn(), stopAnimation: vi.fn() },
}));
vi.mock("../../src/StateMachineService", () => ({ default: { actor: null } }));

import { registerReport } from "../../src/ui/reportFocus";
import { CallButton } from "../../src/buttons/CallButton";

/**
 * #593 — the call button must be in the DOM before createButton yields.
 *
 * createButton used to `await this.callInactive(button)` — a chrome.storage
 * round-trip for the user's nickname — BEFORE addChild(). That left a window in
 * which a create was in flight but `document.getElementById("saypi-callButton")`
 * still returned null, which is exactly the guard every recovery path wants to
 * use. Worse, if the await rejected (e.g. "Extension context invalidated") the
 * button was never inserted at all, and nobody was listening for the rejection.
 *
 * The nickname only refines the button's LABEL. The icon, the click handler and
 * the element itself do not depend on it, so none of them should wait for it.
 */
function buildCallButton(overrides: Record<string, any> = {}) {
  const cb: any = Object.create(CallButton.prototype);
  cb.sayPiActor = { send: vi.fn(), getSnapshot: () => ({ matches: () => false }) };
  cb.segments = [];
  cb.currentSegment = null;
  cb.callIsActive = false;
  cb.element = null;
  cb.chatbot = {
    getName: () => "Pi",
    getID: () => "pi",
    getNickname: async () => "Pi",
    getExtraCallButtonClasses: () => [],
    ...overrides,
  };
  return cb;
}

describe("CallButton.createButton — synchronous mount (#593)", () => {
  let container: HTMLElement;

  beforeEach(() => {
    document.body.innerHTML = "";
    container = document.createElement("div");
    document.body.appendChild(container);
  });

  // JSDOM cannot generate trusted input. Real browser actions are covered
  // in call-ribbon.e2e.ts. Exercise the installed handler here.
  function activate(button: HTMLButtonElement) {
    type Click = Parameters<NonNullable<HTMLButtonElement["onclick"]>>[0];
    button.onclick?.call(button, { isTrusted: true, button: 0 } as Click);
  }

  it("does not pick up a second tap through a closing report in Focus", async () => {
    const cb = buildCallButton();
    const transition = watchCall(cb);
    const button: HTMLButtonElement = await cb.createButton(container);
    const clock = vi.spyOn(performance, "now").mockReturnValue(2000);
    const tap = () => button.onclick?.call(button, { isTrusted: true, button: 0, detail: 1 } as PointerEvent);
    try {
      const close = registerReport(container);
      close();
      tap();
      expect(cb.sayPiActor.send).not.toHaveBeenCalled();
      activate(button); // keyboard activation is still available
      expect(cb.sayPiActor.send).toHaveBeenCalledWith({ type: "saypi:call" });
      transition("listening");
      tap(); // never block hang-up
      expect(cb.sayPiActor.send).toHaveBeenCalledWith({ type: "saypi:hangup" });
      transition("inactive");
      clock.mockReturnValue(2600);
      tap();
      expect(cb.sayPiActor.send).toHaveBeenCalledTimes(3);
    } finally { clock.mockRestore(); }
  });

  it("ignores page clicks on idle and active handsets (#861)", async () => {
    const cb = buildCallButton();
    const transition = watchCall(cb);
    const button = await cb.createButton(container);
    for (const phase of ["inactive", "listening"]) {
      transition(phase);
      button.click();
      button.querySelector("svg")!.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
    }
    expect(cb.sayPiActor.send).not.toHaveBeenCalled();
  });

  function watchCall(cb: ReturnType<typeof buildCallButton>) {
    let report!: (state: { matches: (name: string) => boolean }) => void;
    let current = "inactive";
    const snapshot = { matches: (name: string) => name === current };
    cb.sayPiActor.subscribe = (listener: typeof report) => { report = listener; };
    cb.sayPiActor.getSnapshot = () => snapshot;
    cb.ribbon = { setSpeaking: vi.fn() };
    cb.registerOtherEvents();
    return (state: string) => {
      current = state;
      report(snapshot);
    };
  }

  it("keeps starting focusable but inert even if the nickname arrives late", async () => {
    let finish!: (name: string) => void;
    const cb = buildCallButton({
      getNickname: () => new Promise<string>(resolve => { finish = resolve; }),
    });
    const transition = watchCall(cb);
    const created = cb.createButton(container);
    const button = container.querySelector("button")!;
    button.focus();
    activate(button);
    transition("callStarting");
    expect(button.disabled).toBe(false);
    expect(button.getAttribute("aria-disabled")).toBe("true");
    activate(button);
    finish("Sunshine");
    await created;
    expect(button.dataset.callState).toBe("starting");
    activate(button);
    expect(cb.sayPiActor.send.mock.calls).toEqual([[{ type: "saypi:call" }]]);
    transition("listening");
    expect(button.hasAttribute("aria-disabled")).toBe(false);
    activate(button);
    expect(cb.sayPiActor.send).toHaveBeenLastCalledWith({ type: "saypi:hangup" });
  });

  it("suppresses a Space press that begins during setup without intercepting Tab", async () => {
    const cb = buildCallButton();
    const transition = watchCall(cb);
    const button = await cb.createButton(container);
    const keydown = (key: string) => button.dispatchEvent(
      new window.KeyboardEvent("keydown", { key, cancelable: true })
    );
    transition("callStarting");
    expect(keydown(" ")).toBe(false);
    expect(keydown("Tab")).toBe(true);
    transition("listening");
    expect(keydown(" ")).toBe(true);
  });

  it("keeps a replacement handset inert while the same call connects", async () => {
    const cb = buildCallButton();
    const transition = watchCall(cb);
    const first = await cb.createButton(container);
    transition("callStarting");
    first.remove();
    const replacement = await cb.createButton(container);
    expect(replacement.dataset.callState).toBe("starting");
    activate(replacement);
    expect(cb.sayPiActor.send).not.toHaveBeenCalled();
  });

  it("does not restore the start action if a nickname arrives during a call", async () => {
    let finish!: (name: string) => void;
    const cb = buildCallButton({
      getNickname: () => new Promise<string>(resolve => { finish = resolve; }),
    });
    const transition = watchCall(cb);
    const created = cb.createButton(container);
    transition("callStarting");
    transition("listening");
    finish("Sunshine");
    const button = await created;
    expect(button.dataset.callState).toBe("active");
    activate(button);
    expect(cb.sayPiActor.send).toHaveBeenLastCalledWith({ type: "saypi:hangup" });
  });

  it("leaves keyboard focus where the user moved it during setup", async () => {
    const cb = buildCallButton();
    const transition = watchCall(cb);
    const button = await cb.createButton(container);
    const other = container.appendChild(document.createElement("input"));
    button.focus();
    transition("callStarting");
    other.focus();
    transition("listening");
    expect(document.activeElement).toBe(other);
  });

  it("still blocks starting a new call during an ordinary assistant reply", async () => {
    const cb = buildCallButton();
    const transition = watchCall(cb);
    const button = await cb.createButton(container);
    transition("responding");
    expect(button.disabled).toBe(true);
    button.click();
    expect(cb.sayPiActor.send).not.toHaveBeenCalled();
  });

  it("attaches the button before awaiting the nickname", () => {
    // A nickname lookup that never settles — the pathological cold-start case.
    const cb = buildCallButton({ getNickname: () => new Promise<string>(() => {}) });

    void cb.createButton(container, 0);

    // No awaits here on purpose: the button must be in the document already.
    const button = document.getElementById("saypi-callButton");
    expect(button).not.toBeNull();
    expect(button!.isConnected).toBe(true);
    expect(container.contains(button)).toBe(true);
  });

  it("is clickable before the nickname resolves", () => {
    const cb = buildCallButton({ getNickname: () => new Promise<string>(() => {}) });

    void cb.createButton(container, 0);

    const button = document.getElementById("saypi-callButton") as HTMLButtonElement;
    activate(button);
    expect(cb.sayPiActor.send).toHaveBeenCalledWith({ type: "saypi:call" });
  });

  it("refines the label once the nickname resolves", async () => {
    let resolveNickname: (value: string) => void = () => {};
    const cb = buildCallButton({
      getNickname: () => new Promise<string>((resolve) => { resolveNickname = resolve; }),
    });

    const created = cb.createButton(container, 0);
    const button = document.getElementById("saypi-callButton") as HTMLButtonElement;
    expect(button.getAttribute("aria-label")).toBe("callNotStarted:Pi");

    resolveNickname("Sunshine");
    await created;
    await Promise.resolve();

    expect(button.getAttribute("aria-label")).toBe("callNotStarted:Sunshine");
  });

  it("leaves exactly one connected button when the nickname lookup rejects", async () => {
    const cb = buildCallButton({
      getNickname: () => Promise.reject(new Error("Extension context invalidated")),
    });

    await expect(cb.createButton(container, 0)).resolves.toBeInstanceOf(HTMLButtonElement);

    const buttons = document.querySelectorAll("#saypi-callButton");
    expect(buttons.length).toBe(1);
    expect((buttons[0] as HTMLElement).isConnected).toBe(true);
    expect(buttons[0].querySelector("svg")).not.toBeNull();
  });
});
