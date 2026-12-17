import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

/**
 * Regression test for issue #502: on chat.mistral.ai the ProseMirror composer is
 * inserted into the DOM as a single, already-complete `[contenteditable="true"]`
 * root node (not nested inside a wrapper that itself gets added). The
 * MutationObserver hands that node straight to `findAndDecorateInputs()`, which
 * only ran `searchRoot.querySelectorAll(...)` — a query that by definition matches
 * *descendants* of `searchRoot`, never `searchRoot` itself. So a matching root
 * node was never decorated and no `.saypi-dictation-button` ever appeared.
 *
 * These tests drive the *real* module (not a re-implementation) through the real
 * MutationObserver so the decoration path exercised is production's.
 */

// Return real SVG nodes so createDictationButton's clone/setAttribute/appendChild work.
const makeSvg = () =>
  document.createElementNS("http://www.w3.org/2000/svg", "svg") as SVGElement;

// Mock the machine layer: this test only exercises the decoration path
// (findAndDecorateInputs → decorateInput → createDictationButton), never
// startDictation. Mocking it here also severs the heavy transitive import chain
// (DictationMachine → TranscriptionModule → StateMachineService → ThemeManager).
vi.mock("../src/state-machines/DictationMachine", () => ({
  createDictationMachine: vi.fn(),
}));

vi.mock("../src/events/EventBus.js", () => ({
  default: { emit: vi.fn(), on: vi.fn(), off: vi.fn() },
}));

vi.mock("../src/icons/IconModule", () => ({
  IconModule: {
    bubbleBw: { cloneNode: vi.fn(() => makeSvg()) },
    bubble: vi.fn(() => makeSvg()),
  },
}));

vi.mock("../src/i18n", () => ({
  default: vi.fn((key: string) => `mocked-${key}`),
}));

import { UniversalDictationModule } from "../src/UniversalDictationModule";

// JSDOM lacks these; positionButton() uses them during decoration. Stub minimally
// so full decoration (including button creation) runs without throwing.
class NoopObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

const flushMutations = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("UniversalDictationModule — root-node decoration (issue #502)", () => {
  let module: UniversalDictationModule;

  beforeEach(() => {
    vi.clearAllMocks();
    document.body.innerHTML = "";

    (global as any).ResizeObserver = NoopObserver;
    (global as any).IntersectionObserver = NoopObserver;
    // isPositionOccupied() calls this; jsdom doesn't implement it.
    (document as any).elementsFromPoint = () => [];

    // Fresh singleton per test.
    (UniversalDictationModule as any).instance = undefined;
    module = UniversalDictationModule.getInstance();
    module.initialize(); // starts observing document.body + scans existing elements
  });

  afterEach(() => {
    module.destroy();
    (UniversalDictationModule as any).instance = undefined;
    document.body.innerHTML = "";
  });

  it("decorates a contenteditable composer inserted as a bare root node (Mistral Le Chat)", async () => {
    // Mirrors Mistral: the composer arrives as a single already-complete node,
    // added directly to <body> with no matching descendants of its own.
    const composer = document.createElement("div");
    composer.setAttribute("contenteditable", "true");
    composer.className = "ProseMirror";
    document.body.appendChild(composer);

    await flushMutations();

    expect(document.querySelectorAll(".saypi-dictation-button").length).toBe(1);
  });

  it("still decorates a field nested inside an added wrapper (descendant path unchanged)", async () => {
    const wrapper = document.createElement("div");
    const textarea = document.createElement("textarea");
    wrapper.appendChild(textarea);
    document.body.appendChild(wrapper);

    await flushMutations();

    expect(document.querySelectorAll(".saypi-dictation-button").length).toBe(1);
  });

  it("decorates an element that BECOMES contenteditable via an attribute mutation (Mistral's real mechanism)", async () => {
    // A Layer-4 DOM probe (3/3 runs) showed Mistral's ProseMirror composer div is
    // present early (no childList insertion) and gets contenteditable="true" set on
    // it later via an ATTRIBUTES mutation. A childList-only observer never re-checks
    // that node, so it's only decorated if it happened to be editable at the initial
    // scan — a race that leaves the button missing on the slow path (#502).
    const composer = document.createElement("div");
    composer.className = "ProseMirror";
    document.body.appendChild(composer); // not contenteditable yet
    await flushMutations();
    // Not decoratable while it lacks contenteditable="true".
    expect(document.querySelectorAll(".saypi-dictation-button").length).toBe(0);

    // ProseMirror turns the existing node into an editor.
    composer.setAttribute("contenteditable", "true");
    await flushMutations();

    expect(document.querySelectorAll(".saypi-dictation-button").length).toBe(1);
  });

  it.each(["", "plaintext-only", "PLAINTEXT-ONLY", "TrUe"])(
    "decorates explicit editable mode %j and removes the button on lock",
    async (mode) => {
      const field = document.createElement("div");
      field.innerHTML = "<span>inherited text</span><span contenteditable='false'>locked</span>";
      field.setAttribute("contenteditable", mode);
      document.body.append(field);
      const buttons = () => document.querySelectorAll(".saypi-dictation-button");
      await flushMutations();
      expect(buttons()).toHaveLength(1);
      field.setAttribute("contenteditable", "false");
      await flushMutations();
      expect(buttons()).toHaveLength(0);
      field.setAttribute("contenteditable", mode);
      await flushMutations();
      expect(buttons()).toHaveLength(1);
      field.setAttribute("aria-readonly", "true");
      await flushMutations();
      expect(buttons()).toHaveLength(0);
    }
  );

  it("only decorates writable text fields, including after a fieldset is unlocked", async () => {
    document.body.innerHTML = `
      <fieldset disabled><input><textarea></textarea></fieldset>
      <input readonly><textarea readonly></textarea><input type="password">
      <div contenteditable="true" aria-readonly="true"></div>
      <div contenteditable="true" aria-disabled="true"></div>`;
    await flushMutations();
    expect(document.querySelectorAll(".saypi-dictation-button")).toHaveLength(0);
    document.querySelector("fieldset")!.disabled = false;
    await flushMutations();
    expect(document.querySelectorAll(".saypi-dictation-button")).toHaveLength(2);
    document.querySelector("fieldset")!.disabled = true;
    await flushMutations();
    expect(document.querySelectorAll(".saypi-dictation-button")).toHaveLength(0);
  });

  it("removes a stale button on lock or type change and restores just one on unlock", async () => {
    const field = document.createElement("input");
    document.body.appendChild(field);
    field.focus();
    await flushMutations();
    const button = () => document.querySelector<HTMLButtonElement>(".saypi-dictation-button");
    expect(button()?.style.display).toBe("flex");
    field.readOnly = true;
    await flushMutations();
    expect(button()).toBeNull();
    field.readOnly = false;
    await flushMutations();
    expect(button()?.style.display).toBe("flex");
    field.type = "password";
    await flushMutations();
    expect(button()).toBeNull();
    field.type = "text";
    await flushMutations();
    expect(document.querySelectorAll(".saypi-dictation-button")).toHaveLength(1);
  });

  it("retires the microphone when an editable becomes a preview", async () => {
    const editor = document.createElement("div");
    editor.setAttribute("contenteditable", "true");
    document.body.appendChild(editor);
    await flushMutations();
    editor.setAttribute("contenteditable", "false");
    await flushMutations();
    expect(document.querySelectorAll(".saypi-dictation-button")).toHaveLength(0);
  });

  it("allows drag selection inside formatting in the same form, but not links, locked widgets or other forms (#795)", () => {
    document.body.innerHTML = `
      <form><textarea></textarea><div contenteditable="true">
        <p><strong><em>Friday</em></strong></p><a href="#"><b>link</b></a>
        <span contenteditable="false"><i>locked</i></span>
      </div></form>
      <form><div contenteditable="true"><u>other</u></div></form>`;
    const stop = vi.spyOn(module as any, "stopDictation").mockImplementation(() => {});
    (module as any).currentActiveTarget = { element: document.querySelector("textarea") };
    const press = (selector: string, button = 0) =>
      document.querySelector(selector)!.dispatchEvent(new window.MouseEvent("mousedown", { bubbles: true, button }));
    press("em", 2);
    expect(stop).toHaveBeenCalledOnce();
    stop.mockClear();
    press("em");
    expect(stop).not.toHaveBeenCalled();
    for (const selector of ["b", "i", "u"]) {
      stop.mockClear();
      press(selector);
      expect(stop).toHaveBeenCalledOnce();
    }
    (module as any).currentActiveTarget = null;
  });

  it("keeps the active field while tabbing through same-form controls", async () => {
    document.body.innerHTML = '<form><input><input type="checkbox"><input type="radio"><input type="button"></form>';
    await flushMutations();
    const [field, ...others] = document.querySelectorAll("input");
    const stop = vi.spyOn(module as any, "stopDictation").mockImplementation(() => {});
    (module as any).currentActiveTarget = { element: field };
    for (const control of others) control.focus();
    expect(stop).not.toHaveBeenCalled();
    (module as any).currentActiveTarget = null;
  });

  it("retires the prior field on lock while another field owns the mic", async () => {
    document.body.innerHTML = "<form><input><input></form>";
    await flushMutations();
    const [a, b] = document.querySelectorAll("input");
    const machine = { send: vi.fn(), getSnapshot: () => ({ context: { startupFailed: false } }) };
    (module as any).currentActiveTarget = { element: b, machine };
    (module as any).recordingForm = b.form;
    a.readOnly = true;
    await flushMutations();
    expect(machine.send).toHaveBeenCalledWith({ type: "saypi:retireTarget", targetElement: a });
    expect(module.getCurrentTarget()).toBe(b);
    (module as any).currentActiveTarget = null;
  });

  it("retires a removed component field even when a different target owns the microphone", async () => {
    const host = document.createElement("section");
    const field = document.createElement("textarea");
    const outside = document.createElement("input");
    document.body.append(host, outside);
    host.attachShadow({ mode: "open" }).append(field);
    await flushMutations();
    field.focus();
    outside.focus();
    const machine = { send: vi.fn(), getSnapshot: () => ({ context: { startupFailed: false } }) };
    (module as any).currentActiveTarget = { element: outside, machine };
    host.remove();
    await flushMutations();
    expect(machine.send).toHaveBeenCalledWith({ type: "saypi:retireTarget", targetElement: field });
    expect(module.getCurrentTarget()).toBe(outside);
    (module as any).currentActiveTarget = null;
  });
});
