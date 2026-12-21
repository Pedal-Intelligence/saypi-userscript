import { journeyStep } from "../../src/journey/client";
vi.mock("../../src/journey/client", () => ({journeyStep: vi.fn()}));

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createTestActor } from './support/testActor';
import EventBus from '../../src/events/EventBus.js';

// Mock dependencies (mirrors DictationMachine-OutOfOrder.spec.ts so the machine
// can run headless without real audio/network/preferences).
vi.mock('../../src/TranscriptionModule', () => ({
  uploadAudioWithRetry: vi.fn(() => Promise.resolve(1)),
  isTranscriptionPending: vi.fn(() => false),
  clearPendingTranscriptions: vi.fn(),
  getCurrentSequenceNumber: vi.fn(() => 1),
}));

vi.mock('../../src/ConfigModule', () => ({
  config: {
    apiServerUrl: 'http://localhost:3000',
  },
}));

vi.mock('../../src/prefs/PreferenceModule', () => ({
  UserPreferenceModule: {
    getInstance: () => ({
      getLanguage: vi.fn(() => Promise.resolve('en')),
    }),
  },
}));

vi.mock('../../src/error-management/TranscriptionErrorManager', () => ({
  default: {
    recordAttempt: vi.fn(),
  },
}));

vi.mock('../../src/TranscriptMergeService', () => ({
  TranscriptMergeService: vi.fn().mockImplementation(() => ({
    mergeTranscriptsLocal: vi.fn((transcripts) => {
      // Smart join identical to the production fallback for whitespace-free inputs.
      const sortedKeys = Object.keys(transcripts)
        .map(Number)
        .sort((a, b) => a - b);

      let result = '';
      for (let i = 0; i < sortedKeys.length; i++) {
        const segment = transcripts[sortedKeys[i]];
        if (i === 0) {
          result += segment;
        } else {
          const previousEndsWS = result.match(/\s$/);
          const currentStartsWS = segment.match(/^\s/);
          result += previousEndsWS || currentStartsWS ? segment : ' ' + segment;
        }
      }
      return result;
    }),
  })),
}));

vi.spyOn(EventBus, 'emit');

import { createDictationMachine } from '../../src/state-machines/DictationMachine';

/**
 * #178 — Dictation should insert transcribed text at the caret position, preserving
 * text before and after, rather than always appending at the end of the field.
 *
 * Covers input, textarea and plain editable fields. The
 * worked example from the issue is: "Hello |world" + dictate "beautiful" ->
 * "Hello beautiful |world".
 *
 * Note on the regression-safety property these tests also lock in: when the caret
 * sits at the END of the field (the default after a programmatic value assignment,
 * matching real browsers), insert-at-caret is byte-identical to the previous
 * append-at-end behavior.
 */
describe('DictationMachine - Insert at Caret (#178)', () => {
  let service: any;

  const startOn = (element: HTMLElement) => {
    service.start();
    service.send('saypi:startDictation', { targetElement: element });
    service.send('saypi:callReady');
  };

  const transcribe = (
    element: HTMLElement,
    text: string,
    sequenceNumber: number = 1,
    merged?: number[]
  ) => {
    service.state.context.transcriptionTargets[sequenceNumber] = element;
    service.send('saypi:transcribed', {
      text,
      sequenceNumber,
      ...(merged ? { merged } : {}),
    });
  };

  beforeEach(() => {
    vi.clearAllMocks();
    const machine = createDictationMachine();
    service = createTestActor(machine);
  });

  afterEach(() => {
    if (service) service.stop();
  });

  it.each(['written', 'stale', 'too_long', 'no_speech'])('only counts accepted writes as first-use wins (%s)', outcome => {
    const field = document.createElement('input');
    field.value = 'draft';
    field.setSelectionRange(5, 5);
    document.body.append(field);
    try {
      startOn(field);
      expect(vi.mocked(journeyStep).mock.calls).toEqual([['dictation_started'], ['mic_ready']]);
      if (outcome === 'stale') field.value = 'new draft';
      if (outcome === 'too_long') field.maxLength = 6;
      if (outcome !== 'no_speech') transcribe(field, 'private');
      service.send('saypi:stopDictation');
      expect(vi.mocked(journeyStep).mock.calls.filter(([e]) => e.startsWith('write_'))).toEqual(
        outcome === 'no_speech' ? [] : [[outcome === 'written' ? 'write_accepted' : 'write_' + outcome]]
      );
      expect(field.value.includes('private')).toBe(outcome === 'written');
      expect(JSON.stringify(vi.mocked(journeyStep).mock.calls)).not.toContain('private');
    } finally {field.remove()}
  });

  it.each(['readonly', 'disabled', 'password', 'aria-readonly'])(
    'drops delayed results when the field becomes %s', (lock) => {
      const field = document.createElement('input');
      field.value = 'Leave Friday at six.';
      field.setSelectionRange(6, 12);
      startOn(field);
      if (lock === 'password') field.type = 'password';
      else field.setAttribute(lock, 'true');
      const onInput = vi.fn();
      field.addEventListener('input', onInput);
      transcribe(field, 'Saturday');
      expect(field.value).toBe('Leave Friday at six.');
      expect(onInput).not.toHaveBeenCalled();
    }
  );

  it.each([false, true])("drops a late reply to an invisible field (switched: %s)", switched => {
    const first = document.createElement("input");
    first.value = "Keep this draft";
    const second = document.createElement("textarea");
    startOn(first);
    service.state.context.transcriptionTargets[1] = first;
    if (switched) service.send("saypi:switchTarget", { targetElement: second });
    // The result can beat the next visibility check on the active button.
    first.checkVisibility = vi.fn(() => false);
    const onInput = vi.fn();
    first.addEventListener("input", onInput);
    transcribe(first, "Late words");
    expect(first.value).toBe("Keep this draft");
    expect(onInput).not.toHaveBeenCalled();
    if (switched) {
      transcribe(second, "Current words", 2);
      expect(second.value).toBe("Current words");
    } else {
      expect(service.state.value).toBe("idle");
    }
  });

  it.each(['keyboard', 'element range'])('uses the %s selection made after switching fields, even with an earlier reply pending (#795)', (mode) => {
    const first = document.createElement('textarea');
    first.value = 'Plan for Friday afternoon.';
    first.setSelectionRange(9, 25);
    startOn(first);
    const field = document.createElement('div');
    field.setAttribute('contenteditable', 'true');
    field.innerHTML = 'Meet on <strong>Friday afternoon</strong>, at the <a href="#">pier</a>.';
    document.body.append(field);
    try {
      const selection = window.getSelection()!;
      selection.collapse(field.firstChild!, 0);
      service.send('saypi:switchTarget', { targetElement: field });
      const word = field.querySelector('strong')!;
      if (mode === 'keyboard') {
        selection.setBaseAndExtent(word.firstChild!, 0, word.firstChild!, 16);
      } else {
        const range = document.createRange();
        range.selectNodeContents(word);
        selection.removeAllRanges();
        selection.addRange(range);
      }
      service.send('saypi:userSpeaking');
      const link = field.querySelector('a')!.firstChild!;
      selection.setBaseAndExtent(link, 0, link, 4);
      transcribe(first, 'Sunday evening');
      transcribe(field, 'Saturday morning', 2);
      expect(first.value).toBe('Plan for Sunday evening.');
      expect(field.innerHTML).toBe('Meet on <strong>Saturday morning</strong>, at the <a href="#">pier</a>.');
      expect(selection.toString()).toBe('pier');
    } finally {
      field.remove();
    }
  });

  it('keeps the existing formatted selection if focusing Stop clears the range before speech (#795)', () => {
    startOn(document.createElement('textarea'));
    const field = document.createElement('div');
    field.setAttribute('contenteditable', 'true');
    field.innerHTML = 'On <strong>Friday</strong> at the <a href="#">pier</a>.';
    const stop = document.createElement('button');
    document.body.append(field, stop);
    try {
      const word = field.querySelector('strong')!.firstChild!;
      const selection = window.getSelection()!;
      selection.setBaseAndExtent(word, 0, word, 6);
      service.send('saypi:switchTarget', { targetElement: field });
      stop.focus();
      selection.removeAllRanges();
      service.send('saypi:userSpeaking');
      transcribe(field, 'Saturday');
      expect(field.innerHTML).toBe('On <strong>Saturday</strong> at the <a href="#">pier</a>.');
      expect(document.activeElement).toBe(stop);
    } finally {
      field.remove();
      stop.remove();
    }
  });

  it('collapses a formatted element selection after replacing the whole word (#795)', () => {
    startOn(document.createElement('input'));
    const field = document.createElement('div');
    field.setAttribute('contenteditable', 'true');
    field.tabIndex = 0;
    field.innerHTML = 'On <strong>Friday</strong>.';
    document.body.append(field);
    try {
      field.focus();
      service.send('saypi:switchTarget', { targetElement: field });
      const range = document.createRange();
      range.selectNodeContents(field.querySelector('strong')!);
      const selection = window.getSelection()!;
      selection.removeAllRanges();
      selection.addRange(range);
      service.send('saypi:userSpeaking');
      transcribe(field, 'Monday');
      expect(selection.isCollapsed).toBe(true);
      expect(selection.anchorNode).toBe(field.querySelector('strong')!.firstChild);
      expect(selection.anchorOffset).toBe(6);
    } finally {
      field.remove();
    }
  });

  it.each(['before', 'during'])('waits for real speech when switching %s a VAD misfire (#795)', (when) => {
    startOn(document.createElement('input'));
    const field = document.createElement('textarea');
    field.value = 'Visit Paris on Friday.';
    if (when === 'during') service.send('saypi:userSpeaking');
    service.send('saypi:switchTarget', { targetElement: field });
    if (when === 'before') service.send('saypi:userSpeaking');
    service.send('saypi:userStoppedSpeaking', { blob: new Blob([]), duration: 0 });
    field.setSelectionRange(6, 11);
    service.send('saypi:userSpeaking');
    transcribe(field, 'Cork');
    expect(field.value).toBe('Visit Cork on Friday.');
  });

  it('uses the selection made after tabbing to a textarea, then anchors the speech there (#795)', () => {
    startOn(document.createElement('input'));
    const field = document.createElement('textarea');
    field.value = 'Visit Paris on Friday.';
    field.setSelectionRange(0, 0);
    service.send('saypi:switchTarget', { targetElement: field });
    field.setSelectionRange(6, 11);
    service.send('saypi:userSpeaking');
    field.setSelectionRange(15, 21);
    transcribe(field, 'Cork');
    expect(field.value).toBe('Visit Cork on Friday.');
  });

  it.each(['away', 'returned', 'after first phrase'])('rejects a silent site edit before a delayed response (%s, #795)', (when) => {
    const first = document.createElement('textarea');
    first.value = 'Visit Paris on Friday.';
    first.setSelectionRange(6, 11);
    startOn(first);
    if (when === 'after first phrase') transcribe(first, 'Cork');
    service.state.context.transcriptionTargets[2] = first;
    const second = document.createElement('input');
    service.send('saypi:switchTarget', { targetElement: second });
    first.value = 'A new meeting from the server.';
    const input = vi.fn();
    first.addEventListener('input', input);
    if (when !== 'away') service.send('saypi:switchTarget', { targetElement: first });
    service.send('saypi:transcribed', { text: 'Dublin', sequenceNumber: 2 });
    expect(first.value).toBe('A new meeting from the server.');
    expect(input).not.toHaveBeenCalled();
    if (when === 'away') {
      transcribe(second, 'Safe', 3);
      expect(second.value).toBe('Safe');
    }
  });

  it.each([true, false])('keeps new content in a plain editor after switching back (selection=%s, #795)', (selected) => {
    const field = document.createElement('div');
    field.setAttribute('contenteditable', 'true');
    field.textContent = 'Visit Paris on Friday.';
    document.body.append(field);
    try {
      const node = field.firstChild!;
      window.getSelection()!.removeAllRanges();
      if (selected) window.getSelection()!.setBaseAndExtent(node, 6, node, 11);
      startOn(field);
      service.state.context.transcriptionTargets[1] = field;
      service.send('saypi:switchTarget', { targetElement: document.createElement('input') });
      field.textContent = 'A new meeting from the server.';
      service.send('saypi:switchTarget', { targetElement: field });
      service.send('saypi:transcribed', { text: 'Dublin', sequenceNumber: 1 });
      expect(field.textContent).toBe('A new meeting from the server.');
    } finally {
      field.remove();
    }
  });

  it.each(['input', 'div'] as const)('accepts a second phrase when a %s normalizes line breaks (#795)', (tag) => {
    const field = document.createElement(tag);
    if (tag === 'div') field.setAttribute('contenteditable', 'true');
    document.body.append(field);
    try {
      if (tag === 'div') window.getSelection()!.collapse(field, 0);
      startOn(field);
      transcribe(field, 'Heading\n\nBody', 1);
      transcribe(field, 'Next', 2);
      if (field instanceof HTMLInputElement) expect(field.value).toBe('HeadingBody Next');
      else expect(field.innerHTML).toBe('Heading<br><br>Body Next');
    } finally {
      field.remove();
    }
  });

  it('does not adopt a site edit inside its input event as a dictated value (#795)', () => {
    const field = document.createElement('input');
    field.addEventListener('input', () => { field.value = 'Updated by the site'; }, { once: true });
    startOn(field);
    transcribe(field, 'Heading', 1);
    transcribe(field, 'Next', 2);
    expect(field.value).toBe('Updated by the site');
  });

  it('leaves the first selection anchored on a round trip while its transcription is pending (#795)', () => {
    const first = document.createElement('textarea');
    first.value = 'Visit Paris on Friday.';
    first.setSelectionRange(6, 11);
    startOn(first);
    service.state.context.transcriptionTargets[1] = first;
    service.send('saypi:switchTarget', { targetElement: document.createElement('input') });
    first.setSelectionRange(15, 21);
    service.send('saypi:switchTarget', { targetElement: first });
    service.send('saypi:userSpeaking');
    transcribe(first, 'Cork');
    expect(first.value).toBe('Visit Cork on Friday.');
  });

  it('forgets a previous field on lock even after unlock, keeping the next field live', () => {
    const a = document.createElement('input');
    const b = document.createElement('textarea');
    a.id = 'origin';
    a.value = 'Leave Friday at six.';
    startOn(a);
    const ctx = service.state.context;
    ctx.transcriptionTargets[1] = a;
    ctx.pendingRefinements.set('old', { targetElement: a, targetId: a.id, segmentCount: 1 });
    ctx.refinedTextByTarget[a.id] = 'previous phrase';
    service.send('saypi:switchTarget', { targetElement: b });
    a.readOnly = true;
    service.send('saypi:retireTarget', { targetElement: a });
    a.value = 'Host replacement';
    a.readOnly = false;
    service.send('saypi:transcribed', { text: 'Saturday', sequenceNumber: 1 });
    expect(a.value).toBe('Host replacement');
    expect(ctx.pendingRefinements.has('old')).toBe(false);
    expect(ctx.refinedTextByTarget[a.id]).toBeUndefined();
    expect(ctx.transcriptionsByTarget[a.id]).toBeUndefined();
    transcribe(b, 'keep this', 2);
    expect(b.value).toBe('keep this');
    service.send('saypi:switchTarget', { targetElement: a });
    transcribe(a, 'only new words', 3);
    expect(a.value).toBe('Host replacement only new words');
  });

  it.each(["", "plaintext-only"])("keeps the selection and suffix in editable mode %j", (mode) => {
    const field = document.createElement("div");
    field.setAttribute("contenteditable", mode);
    field.textContent = "Meet Friday at six.";
    document.body.append(field);
    try {
      const word = field.firstChild!;
      window.getSelection()!.setBaseAndExtent(word, 11, word, 5);
      startOn(field);
      transcribe(field, "Saturday");
      expect(field.textContent).toBe("Meet Saturday at six.");
      expect(window.getSelection()!.anchorOffset).toBe(13);
      transcribe(field, "morning", 2);
      expect(field.textContent).toBe("Meet Saturday morning at six.");
    } finally {
      field.remove();
    }
  });

  it.each(["button", "input"])("a late plain-text result leaves focus on the %s", (tag) => {
    const field = document.createElement("div");
    const next = document.createElement(tag);
    field.setAttribute("contenteditable", "plaintext-only");
    field.tabIndex = 0;
    field.textContent = "Meet Friday at six.";
    document.body.append(field, next);
    try {
      field.focus();
      window.getSelection()!.setBaseAndExtent(field.firstChild!, 5, field.firstChild!, 11);
      startOn(field);
      next.focus();
      if (next instanceof HTMLInputElement) {
        next.value = "other field";
        next.setSelectionRange(1, 4);
      }
      transcribe(field, "Saturday");
      expect(field.textContent).toBe("Meet Saturday at six.");
      expect(document.activeElement).toBe(next);
      if (next instanceof HTMLInputElement) expect([next.selectionStart, next.selectionEnd]).toEqual([1, 4]);
    } finally {
      next.remove();
      field.remove();
    }
  });

  it.each(["first\nsecond", "  \n"])("preserves literal line breaks in a plain-text draft %j", (draft) => {
    const field = document.createElement("div");
    field.setAttribute("contenteditable", "plaintext-only");
    field.textContent = draft;
    document.body.append(field);
    try {
      window.getSelection()!.collapse(field.firstChild!, draft.length);
      startOn(field);
      transcribe(field, "more");
      const expected = draft + (draft.endsWith("\n") ? "" : " ") + "more";
      expect(field.textContent).toBe(expected);
      transcribe(field, "words", 2);
      expect(field.textContent).toBe(expected + " words");
    } finally {
      field.remove();
    }
  });

  it("lets an empty Slate editor handle dictation without copying its locked placeholder", () => {
    const field = document.createElement("div");
    field.contentEditable = "true";
    field.dataset.slateEditor = "true";
    field.innerHTML = '<span data-slate-placeholder="true" contenteditable="false">Write here</span>';
    document.body.append(field);
    const previous = document.execCommand;
    document.execCommand = vi.fn(() => true);
    try {
      const insert = vi.fn();
      field.addEventListener("beforeinput", (event) => insert(event.data));
      startOn(field);
      transcribe(field, "Hello");
      expect(insert).toHaveBeenCalledWith("Hello");
    } finally {
      document.execCommand = previous;
      field.remove();
    }
  });

  it("does not flatten a locked mention when the caret sits beside it", () => {
    const field = document.createElement("div");
    field.setAttribute("contenteditable", "");
    field.innerHTML = 'Meet <span contenteditable="false">@Pat</span>';
    document.body.append(field);
    try {
      const mention = field.lastChild;
      window.getSelection()!.collapse(field, 2);
      startOn(field);
      transcribe(field, "today");
      expect(field.querySelector("span")).toBe(mention);
      expect(mention!.textContent).toBe("@Pat");
      expect(field.textContent).toBe("Meet @Pat today");
      transcribe(field, "at noon", 2);
      expect(field.textContent).toBe("Meet @Pat today at noon");
      expect(field.querySelector("span")).toBe(mention);
    } finally {
      field.remove();
    }
  });

  it('replaces a backward selection across a line break and preserves the suffix on updates', () => {
    const field = document.createElement('div');
    field.contentEditable = 'true';
    field.innerHTML = 'a &amp; b<br>old text';
    document.body.appendChild(field);
    try {
      window.getSelection()!.setBaseAndExtent(field.lastChild!, 3, field.firstChild!, 4);
      startOn(field);
      transcribe(field, 'new');
      expect(field.textContent).toBe('a & new text');
      transcribe(field, 'words', 2);
      expect(field.textContent).toBe('a & new words text');
      expect(window.getSelection()!.anchorOffset).toBe('a & new words'.length);
    } finally {
      field.remove();
    }
  });

  it('keeps literal text and the caret after a line break in a plain editable', () => {
    const field = document.createElement('div');
    field.contentEditable = 'true';
    field.innerHTML = 'heading<br>tail';
    document.body.appendChild(field);
    try {
      window.getSelection()!.collapse(field, 2);
      startOn(field);
      transcribe(field, 'a <b> tag');
      expect(field.innerHTML).toBe('heading<br>a &lt;b&gt; tag tail');
      expect(window.getSelection()!.anchorNode).toBe(field.lastChild);
      expect(window.getSelection()!.anchorOffset).toBe('a <b> tag '.length);
    } finally {
      field.remove();
    }
  });

  it('ignores a selection in another field', () => {
    const other = document.createElement('div');
    other.textContent = 'a different sentence';
    const field = document.createElement('div');
    field.contentEditable = 'true';
    field.textContent = 'existing text';
    document.body.append(other, field);
    try {
      window.getSelection()!.selectAllChildren(other);
      startOn(field);
      transcribe(field, 'more');
      expect(field.textContent).toBe('existing text more');
      expect(other.textContent).toBe('a different sentence');
    } finally {
      other.remove();
      field.remove();
    }
  });

  it.each(['', 'ProseMirror', 'ql-editor'])('replaces a formatted selection in place across updates (%s)', (className) => {
    const field = document.createElement('div');
    field.contentEditable = 'true';
    field.className = className;
    field.tabIndex = 0;
    field.innerHTML = '<p>Leave <strong>Friday</strong> at <em>six.</em></p>';
    document.body.append(field);
    try {
      const word = field.querySelector('strong')!.firstChild!;
      field.focus();
      const suffix = field.querySelector('em');
      window.getSelection()!.setBaseAndExtent(word, 6, word, 0);
      startOn(field);
      transcribe(field, 'Saturday');
      expect(field.innerHTML).toBe('<p>Leave <strong>Saturday</strong> at <em>six.</em></p>');
      transcribe(field, 'morning', 2);
      expect(field.querySelector('strong')?.textContent).toBe('Saturday morning');
      expect(field.querySelector('em')).toBe(suffix);
      expect(window.getSelection()!.anchorNode).toBe(word);
      expect(window.getSelection()!.anchorOffset).toBe('Saturday morning'.length);
    } finally {
      field.remove();
    }
  });

  it.each(["blurred", "changed", "no selection", "locked"])(
    "protects Quill drafts and focus on a late reply (%s)", (state) => {
      const field = document.createElement("div");
      field.contentEditable = "true";
      field.className = "ql-editor";
      field.tabIndex = 0;
      field.innerHTML = '<p>Leave <strong>Friday</strong> at <a href="#">six</a>.</p>';
      const other = document.createElement("input");
      document.body.append(field, other);
      try {
        const word = field.querySelector("strong")!.firstChild!;
        const link = field.querySelector("a");
        field.focus();
        const selection = window.getSelection()!;
        selection.setBaseAndExtent(word, 0, word, 6);
        if (state === "no selection") selection.removeAllRanges();
        if (state === "locked") word.parentElement!.setAttribute("contenteditable", "false");
        startOn(field);
        if (state === "blurred") other.focus();
        if (state === "changed") word.textContent = "Sunday";
        const original = field.innerHTML;
        transcribe(field, "Saturday.");
        if (state === "blurred") {
          expect(document.activeElement).toBe(other);
          expect(field.textContent).toBe("Leave Saturday at six.");
        } else {
          expect(field.innerHTML).toBe(original);
        }
        expect(field.querySelector("a")).toBe(link);
      } finally {
        field.remove();
        other.remove();
      }
    },
  );

  it.each(["focused", "blurred", "changed", "keyboard"])(
    "dictates into a blank Quill paragraph without replacing a newer draft (%s)", (state) => {
      const field = document.createElement("div");
      field.contentEditable = "true";
      field.className = "ql-editor ql-blank";
      field.tabIndex = 0;
      field.setAttribute("data-placeholder", "Message");
      field.innerHTML = "<p><br></p>";
      const other = document.createElement("input");
      document.body.append(field, other);
      try {
        field.focus();
        const paragraph = field.firstChild!;
        window.getSelection()!.collapse(paragraph, 0);
        if (state === "keyboard") {
          other.focus();
          window.getSelection()!.removeAllRanges();
        }
        startOn(field);
        if (state === "blurred") other.focus();
        if (state === "changed") field.innerHTML = "<p>New draft</p>";
        transcribe(field, "Saturday");
        transcribe(field, "morning", 2);
        expect(field.innerHTML).toBe(state === "changed" ? "<p>New draft</p>" : "<p>Saturday morning</p>");
        if (state === "blurred" || state === "keyboard") expect(document.activeElement).toBe(other);
        if (state === "focused") {
          expect(window.getSelection()!.anchorNode).toBe(paragraph.firstChild);
          expect(window.getSelection()!.anchorOffset).toBe("Saturday morning".length);
        }
        expect(field.getAttribute("data-placeholder")).toBe("Message");
      } finally {
        field.remove();
        other.remove();
      }
    },
  );

  it.each([
    "<p>Subject</p><p><br></p><p>Leave <strong>Friday</strong> at six.</p>",
    "<p>Leave&nbsp;<strong>Friday</strong> at six.</p>",
    "<p>First line.</p><p><strong>Friday</strong> at six.</p>",
    "<p>Leave <strong>Friday</strong></p><p>Next line.</p>",
  ])("composes only within the selected Quill paragraph (%s)", (html) => {
    const field = document.createElement("div");
    field.contentEditable = "true";
    field.className = "ql-editor";
    field.innerHTML = html;
    document.body.append(field);
    try {
      const word = field.querySelector("strong")!.firstChild!;
      window.getSelection()!.setBaseAndExtent(word, 0, word, 6);
      startOn(field);
      transcribe(field, "Saturday");
      expect(field.innerHTML).toBe(html.replace("Friday", "Saturday"));
      transcribe(field, "Sunday.", 2, [1]);
      const expected = html.includes(" at six.") ? "Sunday" : "Sunday.";
      expect(field.innerHTML).toBe(html.replace("Friday", expected));
    } finally {
      field.remove();
    }
  });

  it.each(["editable", "locked", "late lock", "unlocked later", "ambiguous"])(
    "respects the exact break in a blank Quill paragraph (%s)", (state) => {
      const field = document.createElement("div");
      field.contentEditable = "true";
      field.className = "ql-editor";
      field.innerHTML = state === "editable" || state === "ambiguous"
        ? "<p>Earlier</p><p><br></p><p>Later</p>"
        : "<p><br></p>";
      document.body.append(field);
      try {
        const br = field.querySelector("br")!;
        if (state === "locked" || state === "unlocked later") br.setAttribute("contenteditable", "false");
        if (state === "ambiguous") window.getSelection()!.removeAllRanges();
        else window.getSelection()!.collapse(br.parentNode!, 0);
        startOn(field);
        if (state === "late lock") br.setAttribute("aria-readonly", "true");
        if (state === "unlocked later") br.removeAttribute("contenteditable");
        const original = field.innerHTML;
        transcribe(field, "Saturday");
        transcribe(field, "morning", 2);
        expect(field.innerHTML).toBe(state === "editable" ? original.replace("<br>", "Saturday morning") : original);
      } finally {
        field.remove();
      }
    },
  );

  it.each([
    ["", "p", false], ["ProseMirror", "p", false], ["", "div", false],
    ["", "p", true], ["ProseMirror", "p", true], ["custom-quill", "p", true],
  ] as const)("fills the blank line between formatted lines (%s, %s, textbox=%s, #850)", (className, tag, textbox) => {
    const field = document.createElement("div");
    field.contentEditable = "true";
    field.className = className;
    field.tabIndex = 0;
    if (textbox) {
      field.setAttribute("role", "textbox");
      field.dataset.placeholder = "Message";
    }
    const html = `<${tag}>Contact <a href="#">Sasha</a>.</${tag}><${tag}><br></${tag}><${tag}>Keep this.</${tag}>`;
    field.innerHTML = html;
    document.body.append(field);
    const previous = document.execCommand;
    document.execCommand = vi.fn(() => false);
    try {
      const link = field.querySelector("a");
      const paragraph = field.children[1];
      field.focus();
      const selection = window.getSelection()!;
      selection.collapse(paragraph, 0);
      startOn(field);
      transcribe(field, "Saturday.");
      expect(field.innerHTML).toBe(html.replace("<br>", "Saturday."));
      transcribe(field, "At noon.", 2);
      expect(field.innerHTML).toBe(html.replace("<br>", "Saturday. At noon."));
      expect(field.querySelector("a")).toBe(link);
      expect(selection.anchorNode).toBe(paragraph.firstChild);
      expect(selection.anchorOffset).toBe("Saturday. At noon.".length);
      if (textbox) expect(field.dataset.placeholder).toBe("Message");
      expect(document.execCommand).not.toHaveBeenCalled();
    } finally {
      document.execCommand = previous;
      field.remove();
    }
  });

  it.each(["", "custom-quill"])("does not rewrite a textbox when its selection is gone (%s, #850)", (className) => {
    const field = document.createElement("div");
    field.className = className;
    field.contentEditable = "true";
    field.setAttribute("role", "textbox");
    field.dataset.placeholder = "Message";
    field.innerHTML = '<p><a href="#">Draft</a></p>';
    document.body.append(field);
    try {
      const link = field.querySelector("a");
      window.getSelection()!.removeAllRanges();
      startOn(field);
      transcribe(field, "Late");
      expect(field.querySelector("a")).toBe(link);
      expect(field.textContent).toBe("Draft");
      expect(field.dataset.placeholder).toBe("Message");
    } finally {
      field.remove();
    }
  });

  describe("blank lines in a contenteditable draft (#880)", () => {
    const draft = "Dear team,<br><br>Leave Friday at six.<br><br>Thank you.";
    let field: HTMLDivElement;
    beforeEach(() => {
      field = document.createElement("div");
      field.contentEditable = "true";
      field.innerHTML = draft;
      document.body.append(field);
    });
    afterEach(() => field.remove());

    it("replaces a backwards selection across two phrases without losing blank lines", () => {
      const middle = field.childNodes[3]!;
      window.getSelection()!.setBaseAndExtent(middle, 12, middle, 6);
      startOn(field);
      transcribe(field, "Saturday");
      expect(field.innerHTML).toBe(draft.replace("Friday", "Saturday"));
      transcribe(field, "morning", 2);
      expect(field.innerHTML).toBe(draft.replace("Friday", "Saturday morning"));
    });

    it("inserts on the selected blank line", () => {
      window.getSelection()!.collapse(field, 2);
      startOn(field);
      transcribe(field, "New plan.");
      expect(field.innerHTML).toBe(draft.replace("<br><br>", "<br>New plan.<br>"));
    });

    it.each(["<br>", "<br><br>"])("keeps literal blank lines when appending across %s", (breaks) => {
      field.contentEditable = "plaintext-only";
      field.innerHTML = "Alpha\n\nBeta" + breaks + "Gamma";
      window.getSelection()!.removeAllRanges();
      startOn(field);
      transcribe(field, "Delta");
      expect(field.textContent).toBe("Alpha\n\nBeta\nGamma Delta");
      // A plaintext-only write converts the original BRs to literal newlines.
      expect(field.querySelector("br")).toBeNull();
      transcribe(field, "Epsilon", 2);
      expect(field.textContent).toBe("Alpha\n\nBeta\nGamma Delta Epsilon");
    });

    it("still recognizes an Enter placeholder after a plaintext-only rewrite", () => {
      field.contentEditable = "plaintext-only";
      field.innerHTML = "Alpha<br><br>Beta";
      window.getSelection()!.removeAllRanges();
      startOn(field);
      transcribe(field, "Gamma");
      expect(field.textContent).toBe("Alpha\nBeta Gamma");
      transcribe(field, "Delta", 2);
      expect(field.textContent).toBe("Alpha\nBeta Gamma Delta");
    });

    it("respects a blank line removed while a phrase is pending", () => {
      window.getSelection()!.collapse(field.childNodes[3]!, 12);
      startOn(field);
      const edited = draft.replace("<br><br>", "<br>");
      field.innerHTML = edited;
      transcribe(field, "morning");
      expect(field.innerHTML).toBe(edited);
    });
  });

  it("still dictates at the end of plain text with paired line breaks (#850)", () => {
    const field = document.createElement("div");
    field.contentEditable = "true";
    field.innerHTML = "Meeting<br><br>notes";
    document.body.append(field);
    try {
      window.getSelection()!.collapse(field.lastChild!, 5);
      startOn(field);
      transcribe(field, "for");
      transcribe(field, "today", 2);
      expect(field.textContent).toBe("Meetingnotes for today");
      expect(field.querySelector("br")).not.toBeNull();
    } finally {
      field.remove();
    }
  });

  it("keeps the original link and image while inserting after a line break (#850)", () => {
    const field = document.createElement("div");
    field.contentEditable = "true";
    const html = 'Plan: <a href="/brief">brief</a><br>Meet today. <img alt="map">';
    field.innerHTML = html;
    document.body.append(field);
    try {
      const link = field.querySelector("a");
      const image = field.querySelector("img");
      const line = field.querySelector("br")!.nextSibling!;
      window.getSelection()!.collapse(line, 5);
      startOn(field);
      transcribe(field, "here");
      expect(field.innerHTML).toBe(html.replace("Meet today", "Meet here today"));
      transcribe(field, "at noon", 2);
      expect(field.innerHTML).toBe(html.replace("Meet today", "Meet here at noon today"));
      expect(field.querySelector("a")).toBe(link);
      expect(field.querySelector("img")).toBe(image);
    } finally {
      field.remove();
    }
  });

  it.each(["missing selection", "locked", "replaced", "new markup"])(
    "leaves a formatted draft untouched if insertion becomes unsafe (%s, #850)", (reason) => {
      const field = document.createElement("div");
      field.contentEditable = "true";
      field.innerHTML = reason === "new markup" ? "Draft" : '<p><a href="#">Draft</a></p><p><br></p>';
      document.body.append(field);
      try {
        const selection = window.getSelection()!;
        if (reason === "missing selection") selection.removeAllRanges();
        else selection.collapse(field.lastChild!, 0);
        startOn(field);
        if (reason === "locked") field.querySelector("br")!.setAttribute("aria-readonly", "true");
        if (reason === "replaced") field.querySelector("br")!.replaceWith(document.createElement("br"));
        if (reason === "new markup") field.innerHTML = '<a href="#">Draft</a>';
        const snapshot = field.innerHTML;
        const input = vi.fn();
        field.addEventListener("input", input);
        transcribe(field, "Saturday");
        expect(field.innerHTML).toBe(snapshot);
        expect(input).not.toHaveBeenCalled();
      } finally {
        field.remove();
      }
    },
  );

  it('inserts literal text at a caret inside a paragraph and keeps the suffix', () => {
    const field = document.createElement('div');
    field.contentEditable = 'true';
    field.className = 'ProseMirror';
    field.innerHTML = '<p>Meet at six.</p>';
    document.body.append(field);
    try {
      window.getSelection()!.collapse(field.firstChild!.firstChild!, 5);
      startOn(field);
      transcribe(field, '<Sam>');
      expect(field.innerHTML).toBe('<p>Meet &lt;Sam&gt; at six.</p>');
    } finally {
      field.remove();
    }
  });

  it('leaves a newer keyboard selection alone while replacing the original word', () => {
    const field = document.createElement('div');
    field.contentEditable = 'true';
    field.tabIndex = 0;
    field.innerHTML = '<strong>Friday</strong> at <em>six</em>';
    document.body.append(field);
    try {
      field.focus();
      const selection = window.getSelection()!;
      const word = field.firstChild!.firstChild!;
      selection.setBaseAndExtent(word, 0, word, 6);
      startOn(field);
      const next = field.lastChild!.firstChild!;
      selection.setBaseAndExtent(next, 3, next, 0);
      transcribe(field, 'Saturday');
      expect(field.innerHTML).toBe('<strong>Saturday</strong> at <em>six</em>');
      expect(selection.toString()).toBe('six');
    } finally {
      field.remove();
    }
  });

  it.each(["", "ProseMirror", "ql-editor"])("replaces a word across inline styles without flattening its neighbours (%s)", (className) => {
    const field = document.createElement("div");
    field.contentEditable = "true";
    field.tabIndex = 0;
    field.className = className;
    field.innerHTML = '<p>Leave <strong>Fri</strong><em>day</em> at <a href="#">six</a>.</p>';
    document.body.append(field);
    try {
      const link = field.querySelector("a")!;
      const first = field.querySelector("strong")!.firstChild!;
      const last = field.querySelector("em")!.firstChild!;
      const selection = window.getSelection()!;
      field.focus();
      selection.setBaseAndExtent(last, 3, first, 0);
      startOn(field);
      transcribe(field, "Saturday");
      expect(field.textContent).toBe("Leave Saturday at six.");
      expect(field.querySelector("strong")?.textContent).toBe("Saturday");
      expect(selection.anchorNode).toBe(first);
      expect(selection.anchorOffset).toBe(8);
      selection.selectAllChildren(link);
      transcribe(field, "morning", 2);
      expect(field.textContent).toBe("Leave Saturday morning at six.");
      expect(field.querySelector("a")).toBe(link);
      expect(selection.toString()).toBe("six");
    } finally {
      field.remove();
    }
  });

  it("uses the first selected style when ProseMirror starts at the end of the preceding text", () => {
    const field = document.createElement("div");
    field.contentEditable = "true";
    field.className = "ProseMirror";
    field.innerHTML = "<p>Leave <strong>Fri</strong><em>day</em> at six.</p>";
    document.body.append(field);
    try {
      const prefix = field.firstChild!.firstChild!;
      const end = field.querySelector("em")!.firstChild!;
      window.getSelection()!.setBaseAndExtent(prefix, 6, end, 3);
      startOn(field);
      transcribe(field, "Saturday");
      expect(prefix.textContent).toBe("Leave ");
      expect(field.querySelector("strong")?.textContent).toBe("Saturday");
      transcribe(field, "morning", 2);
      expect(field.textContent).toBe("Leave Saturday morning at six.");
    } finally {
      field.remove();
    }
  });

  it.each(["locked", "replaced", "break"])("leaves an unsafe selection alone (%s)", (reason) => {
    const field = document.createElement("div");
    field.contentEditable = "true";
    field.innerHTML = '<strong>Leave</strong> <em>Friday</em>.';
    document.body.append(field);
    try {
      const first = field.querySelector("strong")!.firstChild!;
      const last = field.querySelector("em")!.firstChild!;
      if (reason === "break") field.querySelector("strong")!.after(document.createElement("br"));
      window.getSelection()!.setBaseAndExtent(first, 0, last, 6);
      startOn(field);
      if (reason === "locked") last.parentElement!.setAttribute("contenteditable", "false");
      if (reason === "replaced") last.replaceWith(last.cloneNode());
      const snapshot = field.innerHTML;
      transcribe(field, "Saturday");
      expect(field.innerHTML).toBe(snapshot);
      transcribe(field, "morning", 2);
      expect(field.innerHTML).toBe(snapshot);
    } finally {
      field.remove();
    }
  });

  it.each(["<p>block</p>", "<textarea>original</textarea>", "<select><option>keep</option></select>", "<details>info</details>"])(
    "does not delete an intervening block or control (%s)", (markup) => {
      const field = document.createElement("div");
      field.contentEditable = "true";
      field.innerHTML = "A" + markup + "B";
      document.body.append(field);
      try {
        const child = field.firstElementChild;
        window.getSelection()!.setBaseAndExtent(field.firstChild!, 0, field.lastChild!, 1);
        startOn(field);
        transcribe(field, "hello");
        expect(field.firstElementChild).toBe(child);
        expect(field.innerHTML).toBe("A" + markup + "B");
      } finally {
        field.remove();
      }
    },
  );

  it("dictates after a nested ProseMirror mention without rewriting it", () => {
    const field = document.createElement("div");
    field.contentEditable = "true";
    field.className = "ProseMirror";
    field.innerHTML = '<p>Meet <span contenteditable="false">@Pat</span></p>';
    document.body.append(field);
    try {
      const mention = field.querySelector("span");
      window.getSelection()!.collapse(field.firstChild!, 2);
      startOn(field);
      transcribe(field, "today");
      transcribe(field, "at noon", 2);
      expect(field.querySelector("span")).toBe(mention);
      expect(field.firstChild!.textContent).toBe("Meet @Pat today at noon");
    } finally {
      field.remove();
    }
  });

  it.each(['contenteditable="false"', 'aria-readonly="true"', 'aria-disabled="true"'])(
    "does not rewrite a ProseMirror mention when the caret is gone (%s)", (attribute) => {
      const field = document.createElement("div");
      field.contentEditable = "true";
      field.className = "ProseMirror";
      field.innerHTML = `<p>Meet <span ${attribute}>@Pat</span></p>`;
      document.body.append(field);
      try {
        const mention = field.querySelector("span");
        window.getSelection()!.removeAllRanges();
        startOn(field);
        transcribe(field, "today");
        expect(window.getSelection()!.rangeCount).toBe(0);
        expect(field.querySelector("span")).toBe(mention);
      } finally {
        field.remove();
      }
    },
  );

  it("does not replace a locked chip between two selected words", () => {
    const field = document.createElement("div");
    field.contentEditable = "true";
    field.innerHTML = 'Meet <span contenteditable="false">@Pat</span> tomorrow';
    document.body.append(field);
    try {
      const html = field.innerHTML;
      window.getSelection()!.setBaseAndExtent(field.firstChild!, 0, field.lastChild!, 9);
      startOn(field);
      transcribe(field, "Saturday");
      expect(field.innerHTML).toBe(html);
    } finally {
      field.remove();
    }
  });

  it.each(["", "ProseMirror", "ql-editor"])("leaves a replaced word inside a sentence after speech adds a full stop (%s)", (className) => {
    const field = document.createElement("div");
    field.contentEditable = "true";
    field.tabIndex = 0;
    field.className = className;
    field.innerHTML = '<p>Leave <strong>Friday</strong> at <a href="#">six</a>.</p>';
    document.body.append(field);
    try {
      const word = field.querySelector("strong")!.firstChild!;
      const link = field.querySelector("a");
      field.focus();
      window.getSelection()!.setBaseAndExtent(word, 0, word, 6);
      startOn(field);
      transcribe(field, "Saturday.");
      expect(field.textContent).toBe("Leave Saturday at six.");
      expect(word.textContent).toBe("Saturday");
      expect(window.getSelection()!.anchorOffset).toBe(8);
      transcribe(field, "Sunday.", 2, [1]);
      expect(field.textContent).toBe("Leave Sunday at six.");
      expect(field.querySelector("a")).toBe(link);
    } finally {
      field.remove();
    }
  });

  it.each(["", "ProseMirror", "ql-editor"])("fits a replacement phrase before punctuation in formatted text (%s)", (className) => {
    const field = document.createElement("div");
    field.contentEditable = "true";
    field.tabIndex = 0;
    field.className = className;
    field.innerHTML = '<p>Plan for <strong>Friday afternoon</strong>, if the <a href="#">weather</a> holds.</p>';
    document.body.append(field);
    try {
      const phrase = field.querySelector("strong")!.firstChild!;
      const link = field.querySelector("a");
      field.focus();
      window.getSelection()!.setBaseAndExtent(phrase, 0, phrase, "Friday afternoon".length);
      startOn(field);
      transcribe(field, "Saturday morning.");
      expect(field.textContent).toBe("Plan for Saturday morning, if the weather holds.");
      expect(phrase.textContent).toBe("Saturday morning");
      expect(window.getSelection()!.anchorOffset).toBe("Saturday morning".length);
      expect(service.state.context.transcriptions[1]).toBe("Saturday morning.");
      transcribe(field, "Sunday evening.", 2, [1]);
      expect(field.textContent).toBe("Plan for Sunday evening, if the weather holds.");
      expect(field.querySelector("a")).toBe(link);
    } finally {
      field.remove();
    }
  });

  it.each([
    ["Plan for Friday afternoon, if the weather holds.", "Friday afternoon", "Saturday morning.", "Plan for Saturday morning, if the weather holds."],
    ["Plan for Friday, please.", "Friday", "Saturday morning.", "Plan for Saturday morning, please."],
    ["Plan for Friday afternoon, please.", "Friday afternoon", "Saturday.", "Plan for Saturday, please."],
    ["Meet Friday afternoon. Stay here.", "Friday afternoon", "Saturday morning.", "Meet Saturday morning. Stay here."],
    ["Plan for Friday afternoon?", "Friday afternoon", "Saturday morning.", "Plan for Saturday morning?"],
    ["Visit the city, please.", "the city", "the U.S.", "Visit the U.S., please."],
    ["Meet our manager, please.", "our manager", "Jordan Jr.", "Meet Jordan Jr., please."],
    ["Ask the team, please.", "the team", "the dept.", "Ask the dept., please."],
    ["Leave Friday afternoon... please.", "Friday afternoon", "Saturday morning.", "Leave Saturday morning... please."],
    ["Leave Friday afternoon… please.", "Friday afternoon", "Saturday morning.", "Leave Saturday morning… please."],
    // As in the PRD tests, speech ellipses are normalized as pauses before insertion.
    ["Leave Friday afternoon, please.", "Friday afternoon", "Saturday morning...", "Leave Saturday morning, please."],
    ["Leave Friday afternoon, please.", "Friday afternoon", "Saturday morning!", "Leave Saturday morning!, please."],
    ["Meet Friday afternoon, please.", "Friday afternoon", "No. Saturday morning.", "Meet No. Saturday morning., please."],
    ["Meet Friday afternoon.", "Friday afternoon.", "Saturday morning.", "Meet Saturday morning."],
    ["Meet Friday afternoon", "Friday afternoon", "Saturday morning.", "Meet Saturday morning."],
    ["Leave Friday at six.", "Friday", "Saturday.", "Leave Saturday at six."],
    ["Leave Friday.", "Friday", "Saturday.", "Leave Saturday."],
    ["Leave Friday, please.", "Friday", "Saturday.", "Leave Saturday, please."],
    ["Leave Friday at six.", "Friday", "Saturday?", "Leave Saturday? at six."],
    ["Leave Friday at six.", "Friday", "Saturday!", "Leave Saturday! at six."],
    ["Friday at six.", "Friday", "Tomorrow.", "Tomorrow at six."],
    ["Meet Doctor Jones.", "Doctor", "Dr.", "Meet Dr. Jones."],
    ["Call Friday at six.", "Friday", "A.J.", "Call A.J. at six."],
    ["Leave Friday. Stay here.", "Friday.", "Saturday.", "Leave Saturday. Stay here."],
    ["Leave Friday", "Friday", "Saturday.", "Leave Saturday."],
    ["Leave Friday at six.", "Friday", "Next Saturday.", "Leave Next Saturday. at six."],
    ["Try Friday at six.", "Friday", "Étienne.", "Try Étienne at six."],
    ["Try Friday at six.", "Friday", "Mrs.", "Try Mrs. at six."],
    ["Allow approximately five minutes.", "approximately", "approx.", "Allow approx. five minutes."],
    ["Visit in March for work.", "March", "Sept.", "Visit in Sept. for work."],
    ["Visit in March, please.", "March", "Sept.", "Visit in Sept., please."],
    ["Ask the office about it.", "office", "dept.", "Ask the dept. about it."],
    ["They moved to the country.", "country", "U.S.", "They moved to the U.S."],
    ["Meet Alex, please.", "Alex", "A.J.", "Meet A.J., please."],
    ["Meet Alex at six.", "Alex", "Jordan.", "Meet Jordan at six."],
    ["Meet Alex at six.", "Alex", "Alexandra.", "Meet Alexandra at six."],

    ["Try Friday at six.", "Friday", "etc.", "Try etc. at six."],
    ["Friday at six.", "Friday", "SAT.", "SAT. at six."],
    ["Leave Friday. Stay here.", "Friday", "May.", "Leave May. Stay here."],
    ["Leave Friday. Stay here.", "Friday", "Saturday.", "Leave Saturday. Stay here."],
    ["Leave Friday. Stay here.", "Leave Friday.", "Wait.", "Wait. Stay here."],
    ["Leave Friday at six.", "", "Saturday.", "Saturday. Leave Friday at six."],
    ["Friday at six.", "Friday", "First. Second.", "First. Second. at six."],
    ["Friday", "Friday", "Saturday.", "Saturday."],
  ])("composes %s replacing %s with %s", (initial, word, spoken, expected) => {
    const field = document.createElement("textarea");
    field.value = initial;
    const start = initial.indexOf(word);
    field.setSelectionRange(start, start + word.length);
    document.body.append(field);
    try {
      startOn(field);
      transcribe(field, spoken);
      expect(field.value).toBe(expected);
      expect(field.selectionStart).toBe(expected.length - initial.length + start + word.length);
    } finally {
      field.remove();
    }
  });

  it('keeps punctuation adjoining a replaced formatted word', () => {
    const field = document.createElement('div');
    field.contentEditable = 'true';
    field.innerHTML = 'Meet <strong>Friday</strong>.';
    document.body.append(field);
    try {
      const word = field.querySelector('strong')!.firstChild!;
      window.getSelection()!.setBaseAndExtent(word, 0, word, 6);
      startOn(field);
      transcribe(field, 'Saturday');
      expect(field.innerHTML).toBe('Meet <strong>Saturday</strong>.');
    } finally {
      field.remove();
    }
  });

  it('isolates pending replies from replacement editors sharing the same id', () => {
    const old = document.createElement('div');
    const fresh = document.createElement('div');
    old.id = fresh.id = 'draft';
    old.contentEditable = fresh.contentEditable = 'true';
    old.innerHTML = fresh.innerHTML = '<strong>Friday</strong>';
    document.body.append(old);
    try {
      const select = (field: HTMLElement) => {
        const word = field.firstChild!.firstChild!;
        window.getSelection()!.setBaseAndExtent(word, 0, word, 6);
      };
      select(old);
      startOn(old);
      service.state.context.transcriptionTargets[1] = old;
      service.send('saypi:switchTarget', { targetElement: document.createElement('input') });
      old.replaceWith(fresh);
      select(fresh);
      service.send('saypi:switchTarget', { targetElement: fresh });
      service.send('saypi:transcribed', { text: 'late', sequenceNumber: 1 });
      expect(fresh.innerHTML).toBe('<strong>Friday</strong>');
      service.send('saypi:retireTarget', { targetElement: old });
      transcribe(fresh, 'Saturday', 2);
      expect(fresh.innerHTML).toBe('<strong>Saturday</strong>');
    } finally {
      old.remove();
      fresh.remove();
    }
  });

  it('does not replace a rich draft the editor changed while waiting for speech', () => {
    const field = document.createElement('div');
    field.contentEditable = 'true';
    field.innerHTML = '<span>draft</span>';
    document.body.append(field);
    try {
      window.getSelection()!.collapse(field.firstChild!.firstChild!, 2);
      startOn(field);
      field.innerHTML = '<em>another draft</em>';
      transcribe(field, 'late');
      expect(field.innerHTML).toBe('<em>another draft</em>');
      transcribe(field, 'next phrase', 2);
      expect(field.innerHTML).toBe('<em>another draft</em>');
    } finally {
      field.remove();
    }
  });

  it('leaves managed editors in charge of their selection', () => {
    const field = document.createElement('div');
    field.contentEditable = 'true';
    field.className = 'ProseMirror';
    field.textContent = 'managed text';
    document.body.append(field);
    try {
      window.getSelection()!.selectAllChildren(field);
      startOn(field);
      expect(service.state.context.caretRangeByTarget).toEqual({});
    } finally {
      field.remove();
    }
  });

  it.each([false, true])('preserves a short prefix even when it occurs in the replacement (merged=%s)', (merged) => {
    const field = document.createElement('div');
    field.contentEditable = 'true';
    field.textContent = 'a dog here';
    document.body.appendChild(field);
    try {
      window.getSelection()!.setBaseAndExtent(field.firstChild!, 2, field.firstChild!, 5);
      startOn(field);
      if (merged) {
        transcribe(field, 'kitten');
        transcribe(field, 'cat', 2, [1]);
      } else {
        transcribe(field, 'cat');
      }
      expect(field.textContent).toBe('a cat here');
      expect(window.getSelection()!.anchorOffset).toBe(5);
    } finally {
      field.remove();
    }
  });

  it('inserts dictated text at a collapsed caret in a textarea (the issue example)', () => {
    const textarea = document.createElement('textarea');
    textarea.id = 'caret-textarea';
    textarea.value = 'Hello world';
    // Caret between "Hello " and "world" (offset 6).
    textarea.setSelectionRange(6, 6);
    document.body.appendChild(textarea);

    startOn(textarea);
    transcribe(textarea, 'beautiful');

    expect(textarea.value).toBe('Hello beautiful world');
    // Caret should advance to just after the inserted text, before the preserved "world".
    expect(textarea.selectionStart).toBe('Hello beautiful '.length);
    expect(textarea.selectionEnd).toBe('Hello beautiful '.length);

    document.body.removeChild(textarea);
  });

  describe('selected replacements and delayed native results (#881)', () => {
    it.each(['input', 'textarea'] as const)('preserves a newer backward selection in %s across phrases', (tag) => {
      const field = document.createElement(tag);
      field.value = 'Leave Friday at six.';
      field.setSelectionRange(6, 12);
      startOn(field);
      field.setSelectionRange(16, 19, 'backward'); // Select "six" while waiting.
      transcribe(field, 'Saturday');
      expect(field.value).toBe('Leave Saturday at six.');
      expect([field.selectionStart, field.selectionEnd, field.selectionDirection]).toEqual([18, 21, 'backward']);

      transcribe(field, 'morning', 2);
      expect(field.value).toBe('Leave Saturday morning at six.');
      expect(field.value.slice(field.selectionStart!, field.selectionEnd!)).toBe('six');
      expect(field.selectionDirection).toBe('backward');
      transcribe(field, 'Sunday', 3, [1, 2]);
      expect(field.value).toBe('Leave Sunday at six.');
      expect([field.selectionStart, field.selectionEnd, field.selectionDirection]).toEqual([16, 19, 'backward']);
    });

    it.each([
      [0, 5, 0, 5],
      [19, 19, 21, 21],
      [0, 20, 0, 22],
    ])('keeps the newer range %i..%i anchored around the replacement', (start, end, from, to) => {
      const field = document.createElement('textarea');
      field.value = 'Leave Friday at six.';
      field.setSelectionRange(6, 12);
      startOn(field);
      field.setSelectionRange(start, end);
      transcribe(field, 'Saturday.');
      expect(field.value).toBe('Leave Saturday at six.');
      expect([field.selectionStart, field.selectionEnd]).toEqual([from, to]);
    });

    it('keeps a selection starting at an insertion point anchored to the original suffix', () => {
      const field = document.createElement('input');
      field.value = 'Hello world';
      field.setSelectionRange(6, 6);
      startOn(field);
      field.setSelectionRange(6, 11);
      transcribe(field, 'beautiful');
      expect(field.value).toBe('Hello beautiful world');
      expect([field.selectionStart, field.selectionEnd]).toEqual([16, 21]);
    });

    it.each(['input', 'textarea'] as const)('keeps the original suffix selected across normalized line breaks in %s', (tag) => {
      const field = document.createElement(tag);
      field.value = 'Hello world';
      field.setSelectionRange(6, 6);
      startOn(field);
      field.setSelectionRange(6, 11);
      transcribe(field, 'bright\r\nblue');
      transcribe(field, 'and green', 2);
      expect(field.value.slice(field.selectionStart!, field.selectionEnd!)).toBe('world');
      expect(field.value).toBe(tag === 'input' ? 'Hello brightblue and green world' : 'Hello bright\nblue and green world');
    });

    it('keeps a selection ending at an insertion point anchored to the original prefix', () => {
      const field = document.createElement('input');
      field.value = 'Hello world';
      field.setSelectionRange(6, 6);
      startOn(field);
      field.setSelectionRange(0, 6);
      transcribe(field, 'beautiful');
      expect(field.value).toBe('Hello beautiful world');
      expect([field.selectionStart, field.selectionEnd]).toEqual([0, 6]);
    });

    it.each([
      ['text', 'Meet (Friday) at six.', 'Friday', 'Saturday', 'Meet (Saturday) at six.'],
      ['text', 'Say “Friday” to confirm', 'Friday', 'Saturday.', 'Say “Saturday” to confirm'],
      ['text', 'Say "Friday" to confirm', 'Friday', 'Saturday', 'Say "Saturday" to confirm'],
      ['text', 'Meet [Friday] at six.', 'Friday', 'Saturday', 'Meet [Saturday] at six.'],
      ['url', 'https://example.com/Friday', 'Friday', 'Saturday', 'https://example.com/Saturday'],
      ['tel', '555-0123', '0123', '8963', '555-8963'],
      ['text', 'Meet: Friday at six.', ' Friday', 'Saturday', 'Meet: Saturday at six.'],
    ])('keeps attached punctuation in %s draft %s at the exact field limit', (type, draft, word, speech, expected) => {
      const field = document.createElement('input');
      field.type = type;
      field.maxLength = expected.length;
      field.value = draft;
      const start = draft.indexOf(word);
      field.setSelectionRange(start, start + word.length);
      startOn(field);
      transcribe(field, speech);
      expect(field.value).toBe(expected);
      expect(field.selectionStart).toBe(expected.length - draft.length + start + word.length);
      expect(EventBus.emit).not.toHaveBeenCalledWith('dictation:phraseTooLong', expect.anything());
    });
  });

  it('inserts at the start of the field when the caret is at offset 0', () => {
    const textarea = document.createElement('textarea');
    textarea.id = 'caret-start-textarea';
    textarea.value = 'world';
    textarea.setSelectionRange(0, 0);
    document.body.appendChild(textarea);

    startOn(textarea);
    transcribe(textarea, 'Hello');

    expect(textarea.value).toBe('Hello world');
    // Caret sits at the start of the preserved trailing text ("world"), after the
    // smart-inserted separator — matching the issue's "Hello beautiful |world" example.
    expect(textarea.selectionStart).toBe('Hello '.length);

    document.body.removeChild(textarea);
  });

  it('replaces the selected range when a selection (not just a caret) is active', () => {
    const textarea = document.createElement('textarea');
    textarea.id = 'caret-selection-textarea';
    textarea.value = 'Hello cruel world';
    // Select "cruel" (offsets 6..11).
    textarea.setSelectionRange(6, 11);
    document.body.appendChild(textarea);

    startOn(textarea);
    transcribe(textarea, 'kind');

    expect(textarea.value).toBe('Hello kind world');
    expect(textarea.selectionStart).toBe('Hello kind'.length);

    document.body.removeChild(textarea);
  });

  it('inserts at the caret in an <input> element too', () => {
    const input = document.createElement('input');
    input.type = 'text';
    input.id = 'caret-input';
    input.value = 'ab cd';
    // Caret after "ab " (offset 3).
    input.setSelectionRange(3, 3);
    document.body.appendChild(input);

    startOn(input);
    transcribe(input, 'XX');

    expect(input.value).toBe('ab XX cd');
    expect(input.selectionStart).toBe('ab XX '.length);

    document.body.removeChild(input);
  });

  it('preserves text before and after across out-of-order transcriptions', () => {
    const textarea = document.createElement('textarea');
    textarea.id = 'caret-ooo-textarea';
    textarea.value = 'start end';
    // Caret after "start " (offset 6), before "end".
    textarea.setSelectionRange(6, 6);
    document.body.appendChild(textarea);

    startOn(textarea);

    // Two dictated segments arrive out of order (seq 2 before seq 1).
    transcribe(textarea, 'two', 2);
    transcribe(textarea, 'one', 1);

    // Final composed dictation is "one two", inserted at the caret.
    expect(textarea.value).toBe('start one two end');
    expect(textarea.selectionStart).toBe('start one two '.length);

    document.body.removeChild(textarea);
  });

  it('preserves text before and after when the server merges sequences', () => {
    // Acceptance criterion: "Out-of-order responses and server merges still produce
    // correct final text" with before/after preserved. The server-merge branch must
    // not discard the text before the caret.
    const textarea = document.createElement('textarea');
    textarea.id = 'caret-merge-textarea';
    textarea.value = 'Hello world';
    textarea.setSelectionRange(6, 6); // "Hello |world"
    document.body.appendChild(textarea);

    startOn(textarea);

    // First fragment, then a server-merged correction that subsumes seq 1 into seq 2.
    transcribe(textarea, 'foo', 1);
    expect(textarea.value).toBe('Hello foo world');

    transcribe(textarea, 'foo bar', 2, [1]);

    expect(textarea.value).toBe('Hello foo bar world');
    expect(textarea.selectionStart).toBe('Hello foo bar '.length);

    document.body.removeChild(textarea);
  });

  it('keeps the caret at the insertion point across each live update', () => {
    // The live phase replaces all content on every update; the caret must be
    // re-restored to the insertion point each time, not jump to the end.
    const textarea = document.createElement('textarea');
    textarea.id = 'caret-live-textarea';
    textarea.value = 'A Z';
    textarea.setSelectionRange(2, 2); // "A |Z"
    document.body.appendChild(textarea);

    startOn(textarea);

    transcribe(textarea, 'one', 1);
    expect(textarea.value).toBe('A one Z');
    expect(textarea.selectionStart).toBe('A one '.length);

    transcribe(textarea, 'two', 2);
    expect(textarea.value).toBe('A one two Z');
    expect(textarea.selectionStart).toBe('A one two '.length);

    document.body.removeChild(textarea);
  });

  it('appends at the end (unchanged behavior) when the caret is at the end of the field', () => {
    const textarea = document.createElement('textarea');
    textarea.id = 'caret-end-textarea';
    textarea.value = 'Hello world';
    // Default caret after a value assignment is the end; assert that explicitly.
    expect(textarea.selectionStart).toBe('Hello world'.length);
    document.body.appendChild(textarea);

    startOn(textarea);
    transcribe(textarea, 'again');

    // Same result the pre-#178 append-at-end path produced.
    expect(textarea.value).toBe('Hello world again');
    expect(textarea.selectionStart).toBe('Hello world again'.length);

    document.body.removeChild(textarea);
  });
});
