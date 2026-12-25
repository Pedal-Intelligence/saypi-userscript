import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { captureSelectedText, type SelectedText } from "../../src/voice-edit/selection";

const { visible } = vi.hoisted(() => ({ visible: { value: true } }));
vi.mock("../../src/text-insertion/dictationField", async load => ({
  ...await load<object>(), isVisiblyRendered: () => visible.value,
}));

let exec: typeof document.execCommand | undefined;
beforeEach(() => { exec = document.execCommand; visible.value = true; });
afterEach(() => { document.body.replaceChildren(); document.execCommand = exec!; vi.unstubAllGlobals(); });

function control(html: string, start: number, end: number) {
  document.body.innerHTML = html;
  const field = document.body.querySelector<HTMLInputElement | HTMLTextAreaElement>("input, textarea")!;
  field.focus();
  field.setSelectionRange(start, end);
  return field;
}
const captured = () => {
  const selected = captureSelectedText();
  if (typeof selected === "string") throw new Error(selected);
  return selected as SelectedText;
};

it("replaces only the selected part of a field, tells the page, and puts it back", async () => {
  const field = control("<textarea>Dear Sir, send it now. Thanks</textarea>", 10, 22);
  const heard: string[] = [];
  field.addEventListener("input", () => heard.push(field.value));
  const selected = captured();
  expect(selected.text).toBe("send it now.");
  expect(await selected.replace("could you send it?")).toBe(true);
  expect(field.value).toBe("Dear Sir, could you send it? Thanks");
  expect(heard.at(-1)).toBe(field.value);
  expect(field.selectionStart).toBe(28);
  expect(await selected.undo()).toBe(true);
  expect(field.value).toBe("Dear Sir, send it now. Thanks");
  expect([field.selectionStart, field.selectionEnd]).toEqual([10, 22]);
});

it("can delete the selection", async () => {
  const field = control("<input value='one two three'>", 4, 8);
  expect(await captured().replace("")).toBe(true);
  expect(field.value).toBe("one three");
});

it("keeps words apart in a single line field", async () => {
  const field = control("<input value='abc'>", 0, 3);
  expect(await captured().replace("one\ntwo\r\n\r\nthree")).toBe(true);
  expect(field.value).toBe("one two three");
});

it("never writes over a field that changed while it waited", async () => {
  const field = control("<textarea>one two</textarea>", 0, 3);
  const selected = captured();
  field.value = "one two and more";
  expect(await selected.replace("1")).toBe(false);
  expect(field.value).toBe("one two and more");
});

it("types into a field that has the keyboard, so the browser's own undo still works", async () => {
  const field = control("<textarea>one two three</textarea>", 4, 7);
  document.execCommand = vi.fn((command: string, _ui?: boolean, text = "") => {
    field.setRangeText(command === "delete" ? "" : text, field.selectionStart!, field.selectionEnd!, "end");
    return true;
  });
  const selected = captured();
  expect(await selected.replace("2")).toBe(true);
  expect(field.value).toBe("one 2 three");
  expect(await selected.undo()).toBe(true);
  expect(field.value).toBe("one two three");
  expect(document.execCommand).toHaveBeenCalledTimes(2);
  // Someone who has moved on keeps the keyboard.
  field.blur();
  expect(await selected.replace("2")).toBe(true);
  expect(field.value).toBe("one 2 three");
  expect(document.execCommand).toHaveBeenCalledTimes(2);
});

it("never undoes over later typing", async () => {
  const field = control("<textarea>one two</textarea>", 0, 3);
  const selected = captured();
  await selected.replace("1");
  field.value += "!";
  expect(await selected.undo()).toBe(false);
  expect(field.value).toBe("1 two!");
});

it("reports a page that puts its own value back", async () => {
  const field = control("<textarea>one two</textarea>", 0, 3);
  field.addEventListener("input", () => { field.value = "one two"; });
  expect(await captured().replace("1")).toBe(false);
});

it("can undo an edit the page tidied up", async () => {
  const field = control("<textarea>one two</textarea>", 0, 3);
  field.addEventListener("input", () => { field.value = field.value.trimEnd(); });
  field.value = "one two";
  const selected = captured();
  field.setSelectionRange(0, 3);
  expect(await selected.replace("1  ")).toBe(true);
  expect(await selected.undo()).toBe(true);
  expect(field.value).toBe("one two");
});

it("respects a field's own length limit, and one that was locked meanwhile", async () => {
  const field = control("<input maxlength='8' value='one two'>", 0, 3);
  expect(await captured().replace("far too long")).toBe(false);
  const selected = captured();
  field.readOnly = true;
  expect(await selected.replace("1")).toBe(false);
  field.readOnly = false;
  field.remove();
  expect(await selected.replace("1")).toBe(false);
  expect(field.value).toBe("one two");
});

it("says why there is nothing to edit", () => {
  control("<textarea>hello</textarea>", 2, 2);
  expect(captureSelectedText()).toBe("noSelection");
  control("<textarea>a    b</textarea>", 1, 4);
  expect(captureSelectedText()).toBe("noSelection");
  control("<textarea readonly>hello</textarea>", 0, 5);
  expect(captureSelectedText()).toBe("noSelection");
  control("<input type='password' value='hunter2'>", 0, 7);
  expect(captureSelectedText()).toBe("sensitive");
  control(`<textarea>${"x".repeat(8001)}</textarea>`, 0, 8001);
  expect(captureSelectedText()).toBe("tooMuchText");
  control(`<textarea>${"x".repeat(8000)}</textarea>`, 0, 8000);
  expect(captured().text).toHaveLength(8000);
  expect(captureSelectedText(document.createElement("iframe"))).toBe("unreachable");
  expect(captureSelectedText(document.body)).toBe("noSelection");
});

function editor(html: string, from: [string, number], to: [string, number]) {
  document.body.innerHTML = `<div contenteditable="true" tabindex="0">${html}</div>`;
  const field = document.body.firstElementChild as HTMLElement;
  Object.defineProperty(field, "isContentEditable", { value: true });
  field.focus();
  const range = document.createRange();
  range.setStart(field.querySelector(from[0])!.firstChild!, from[1]);
  range.setEnd(field.querySelector(to[0])!.firstChild!, to[1]);
  const live = document.getSelection()!;
  live.removeAllRanges();
  live.addRange(range);
  // JSDOM has no editing commands. The e2e spec covers the browser's own.
  document.execCommand = vi.fn((command: string, _ui?: boolean, text = "") => {
    const target = document.getSelection()!.getRangeAt(0);
    if (command === "undo") return false;
    target.deleteContents();
    if (command === "insertText") target.insertNode(document.createTextNode(text));
    return true;
  });
  return field;
}

it("replaces and restores the selection in a rich editor", async () => {
  const field = editor("<p>Send it <b>now</b> please</p>", ["p", 0], ["p", 4]);
  const selected = captured();
  expect(selected.text).toBe("Send");
  expect(await selected.replace("Post")).toBe(true);
  expect(field.textContent).toBe("Post it now please");
  expect(await selected.undo()).toBe(true);
  expect(field.textContent).toBe("Send it now please");
});

it("edits the right words after the editor redraws itself", async () => {
  const field = editor("<p>one two one</p>", ["p", 8], ["p", 11]);
  const selected = captured();
  field.innerHTML = "<p>one two one</p>";
  expect(await selected.replace("three")).toBe(true);
  expect(field.textContent).toBe("one two three");
});

it("leaves an editor alone when its text changed or the selection holds a picture", async () => {
  const changed = editor("<p>one two</p>", ["p", 0], ["p", 3]);
  const selected = captured();
  changed.querySelector("p")!.append(" three");
  expect(await selected.replace("1")).toBe(false);
  expect(changed.textContent).toBe("one two three");

  const picture = editor("<p><i>one</i><img><u>two</u></p>", ["i", 0], ["u", 3]);
  expect(await captured().replace("1")).toBe(false);
  expect(picture.querySelector("img")).not.toBeNull();
  expect(picture.textContent).toBe("onetwo");
});

it("takes back anything an editor did other than what was asked", async () => {
  const field = editor("<p>one two</p>", ["p", 0], ["p", 3]);
  const insert = document.execCommand;
  document.execCommand = vi.fn((command: string, ui?: boolean, text = "") =>
    insert(command, ui, text === "1" ? "1?" : text));
  expect(await captured().replace("1")).toBe(false);
  expect(field.textContent).toBe("one two");
});

/** ProseMirror, Lexical and Slate answer these events and redraw from their own copy of the text. */
function ownModel(field: HTMLElement, answers: Record<string, (text: string) => void>) {
  const asked: string[] = [];
  let pasted = "";
  // JSDOM has no DataTransfer.
  vi.stubGlobal("DataTransfer", class { setData(_: string, text: string) { pasted = text; } });
  field.addEventListener("beforeinput", event => {
    const { inputType } = event as InputEvent;
    asked.push(inputType);
    if (!answers[inputType]) return;
    event.preventDefault();
    answers[inputType](pasted);
  });
  return asked;
}

it("undoes with the editor's own history, never the browser's, which scrambled ProseMirror", async () => {
  const field = editor("<p>Send it <b>now</b></p>", ["p", 0], ["b", 3]);
  field.classList.add("ProseMirror");
  const before = field.innerHTML;
  ownModel(field, { historyUndo: () => { field.innerHTML = before; } });
  const selected = captured();
  expect(await selected.replace("Post it")).toBe(true);
  expect(field.textContent).toBe("Post it");
  expect(await selected.undo()).toBe(true);
  expect(field.innerHTML).toBe(before);
  expect(document.execCommand).not.toHaveBeenCalledWith("undo");
});

it("types the original back when a ProseMirror has no history", async () => {
  const field = editor("<p>one two</p>", ["p", 0], ["p", 3]);
  field.classList.add("ProseMirror");
  const selected = captured();
  await selected.replace("1");
  expect(await selected.undo()).toBe(true);
  expect(field.textContent).toBe("one two");
  expect(document.execCommand).not.toHaveBeenCalledWith("undo");
});

it.each(["data-slate-editor", "data-lexical-editor"])("asks a %s once and never edits its elements", async attribute => {
  const field = editor("<p>one</p><p>two</p>", ["p", 0], ["p:last-child", 3]);
  field.setAttribute(attribute, "true");
  const asked = ownModel(field, {
    insertFromPaste: text => { field.innerHTML = text.split("\n").map(line => `<p>${line}</p>`).join(""); },
  });
  expect(await captured().replace("three\nfour")).toBe(true);
  expect(asked).toEqual(["insertFromPaste"]);
  expect(field.innerHTML).toBe("<p>three</p><p>four</p>");
  expect(document.execCommand).not.toHaveBeenCalled();
});

it.each([
  ["the same words", "Send it now please"], ["the same words, tidied", " Send it now please\r\n"],
])("keeps links and bold when the answer is %s", async (_, answer) => {
  const field = editor("<p>Send it <b>now</b> <a href='https://x.test'>please</a></p>", ["p", 0], ["a", 6]);
  const before = field.innerHTML;
  const selected = captured();
  expect(await selected.replace(answer)).toBe(true);
  expect(field.innerHTML).toBe(before);
  expect(document.execCommand).not.toHaveBeenCalled();
  expect(await selected.undo()).toBe(true);
  expect(field.innerHTML).toBe(before);
});

it.each(["", "data-lexical-editor"])("never takes the keyboard from another field (%s)", async attribute => {
  const field = editor("<p>one two</p>", ["p", 0], ["p", 3]);
  if (attribute) field.setAttribute(attribute, "true");
  const asked = ownModel(field, {});
  const selected = captured();
  const password = document.createElement("input");
  password.type = "password";
  document.body.append(password);
  password.focus();
  const focused = vi.fn();
  field.addEventListener("focus", focused);
  expect(await selected.replace("1")).toBe(false);
  expect(focused).not.toHaveBeenCalled();
  expect(document.activeElement).toBe(password);
  expect(asked).toEqual([]);
  expect(field.textContent).toBe("one two");
});

it("borrows the keyboard from our own panel and gives it back", async () => {
  const field = editor("<p>one two</p>", ["p", 0], ["p", 3]);
  const selected = captured();
  document.body.insertAdjacentHTML("beforeend", "<div class='saypi-voice-edit'><button>Cancel</button></div>");
  const button = document.querySelector("button")!;
  button.focus();
  expect(await selected.replace("1")).toBe(true);
  expect(field.textContent).toBe("1 two");
  expect(document.activeElement).toBe(button);
});

it("drops keys while the text is selected or being checked, and never after", async () => {
  editor("<p>one two</p>", ["p", 0], ["p", 3]);
  const held = new Map<string, (event: unknown) => void>();
  const add = vi.spyOn(window, "addEventListener").mockImplementation((type, listener) => { held.set(type, listener as () => void); });
  const remove = vi.spyOn(window, "removeEventListener").mockImplementation(type => { held.delete(type); });
  try {
    const done = captured().replace("1");
    const key = { isTrusted: true, preventDefault: vi.fn(), stopImmediatePropagation: vi.fn() };
    held.get("keydown")!(key);
    expect(key.preventDefault).toHaveBeenCalledOnce();
    expect(key.stopImmediatePropagation).toHaveBeenCalledOnce();
    // Ours, on its way to the editor.
    const ours = { ...key, isTrusted: false, preventDefault: vi.fn() };
    held.get("paste")!(ours);
    expect(ours.preventDefault).not.toHaveBeenCalled();
    await done;
    expect(held.size).toBe(0);
  } finally {
    add.mockRestore();
    remove.mockRestore();
  }
});

/** JSDOM has no paste event. */
function pasting(field: HTMLElement, answer: (text: string) => void) {
  vi.stubGlobal("DataTransfer", class { text = ""; setData(_: string, text: string) { this.text = text; } getData() { return this.text; } });
  vi.stubGlobal("ClipboardEvent", class extends Event {
    clipboardData: { getData(type: string): string };
    constructor(type: string, init: any) { super(type, init); this.clipboardData = init.clipboardData; }
  });
  field.addEventListener("paste", event => {
    event.preventDefault();
    answer((event as ClipboardEvent).clipboardData!.getData("text/plain"));
  });
}

it.each(["public-DraftEditor-content", "ck-editor__editable"])(
  "pastes into .%s, which typing breaks, and undoes with its own keys", async name => {
    const field = editor("<p>First para</p><p>Second <b>para</b></p>", ["p", 0], ["b", 4]);
    field.classList.add(name);
    const before = field.innerHTML;
    pasting(field, text => { field.innerHTML = text.split("\n").map(line => `<p>${line}</p>`).join(""); });
    const keys: string[] = [];
    field.addEventListener("keydown", event => {
      keys.push(`${event.ctrlKey || event.metaKey}${event.keyCode}${event.shiftKey}`);
      event.preventDefault();
      field.innerHTML = before;
    });
    const selected = captured();
    expect(await selected.replace("Both in one.")).toBe(true);
    expect(field.innerHTML).toBe("<p>Both in one.</p>");
    expect(await selected.undo()).toBe(true);
    expect(field.innerHTML).toBe(before);
    expect(keys).toEqual(["true90false"]);
    expect(document.execCommand).not.toHaveBeenCalled();
  });

it("offers a copy, not a false Done, when an editor ignores new lines", async () => {
  const field = editor("<p>One. Two.</p>", ["p", 0], ["p", 9]);
  field.setAttribute("data-lexical-editor", "true");
  pasting(field, () => {});
  expect(await captured().replace("One.\nTwo.")).toBe(false);
  expect(field.innerHTML).toBe("<p>One. Two.</p>");
});

it("undoes an editor's own formatting of the result too", async () => {
  const field = editor("<p>one <b>two</b></p>", ["p", 0], ["b", 3]);
  field.classList.add("ProseMirror");
  const before = field.innerHTML;
  const history = [before, "<p>is **bold**</p>"];
  ownModel(field, { historyUndo: () => { field.innerHTML = history.pop() ?? before; } });
  document.execCommand = vi.fn(() => { field.innerHTML = "<p>is <b>bold</b></p>"; return true; });
  expect(await captured().replace("is **bold**")).toBe(false);
  expect(field.innerHTML).toBe(before);
});
