import { setup, assign } from "xstate";
import {
  uploadAudioWithRetry,
  uploadAudioForRefinement,
  clearPendingTranscriptions,
  getCurrentSequenceNumber,
} from "../TranscriptionModule";
import EventBus from "../events/EventBus.js";
import TranscriptionErrorManager from "../error-management/TranscriptionErrorManager";
import { TranscriptMergeService } from "../TranscriptMergeService";
import { convertToWavBlob } from "../audio/AudioEncoder";
import { persistAudioSegment } from "../audio/AudioSegmentPersistence";
import { canDictateInto, exceedsCharacterLimit, isEditingHost, readDictationField, readInitialDraft } from "../text-insertion/dictationField";
import { captureTextRun, lockedWidgetSelector, unsafeSelection } from "../text-insertion/captureTextRun";
import { ContentEditableStrategy, ProseMirrorEditorStrategy, QuillEditorStrategy } from "../text-insertion/TextInsertionStrategy";
import { TextInsertionManager } from "../text-insertion/TextInsertionManager";
import { calculateDelay } from "../TimerModule";

/**
 * Normalizes ellipses and whitespace in transcription text.
 * Converts Unicode ellipsis (…) and triple dots (...) to spaces,
 * then collapses consecutive spaces/tabs into single spaces.
 */
function normalizeTranscriptionText(text: string): string {
  return text
    .replace(/\u2026/g, " ")      // "…" → space
    .replace(/\.{3}/g, " ")       // "..." → space
    .replace(/[ \t]{2,}/g, " ")   // collapse runs of spaces/tabs
    .trim();
}

export type DictationTranscribedEvent = {
  type: "saypi:transcribed";
  text: string;
  sequenceNumber: number;
  pFinishedSpeaking?: number;
  tempo?: number;
  merged?: number[];
};

export type DictationSpeechStoppedEvent = {
  type: "saypi:userStoppedSpeaking";
  duration: number;
  blob?: Blob;
  frames?: Float32Array;
  captureTimestamp?: number;
  clientReceiveTimestamp?: number;
  handlerTimestamp?: number;
};

export type DictationAudioConnectedEvent = {
  type: "saypi:audio:connected";
  deviceId: string;
  deviceLabel: string;
};

export type DictationSessionAssignedEvent = {
  type: "saypi:session:assigned";
  session_id: string;
};

type DictationStartEvent = {
  type: "saypi:startDictation";
  targetElement?: HTMLElement;
};

type DictationManualEditEvent = {
  type: "saypi:manualEdit";
  targetElement: HTMLElement;
  newContent: string;
  oldContent: string;
};

type DictationRefineTranscriptionEvent = {
  type: "saypi:refineTranscription";
  targetElement: HTMLElement;
};

type DictationEvent =
  | { type: "saypi:userSpeaking" }
  | DictationSpeechStoppedEvent
  | { type: "saypi:userFinishedSpeaking" }
  | DictationTranscribedEvent
  | { type: "saypi:transcribeFailed" }
  | { type: "saypi:transcribedEmpty" }
  | DictationStartEvent
  | { type: "saypi:stopDictation" }
  | { type: "saypi:staleDraft"; targetElement: HTMLElement }
  | { type: "saypi:limitReached"; targetElement: HTMLElement }
  | { type: "saypi:retireTarget"; targetElement: HTMLElement }
  | { type: "saypi:switchTarget"; targetElement: HTMLElement }
  | { type: "saypi:callReady" }
  | { type: "saypi:callFailed" }
  | { type: "saypi:visible" }
  | DictationAudioConnectedEvent
  | DictationSessionAssignedEvent
  | DictationManualEditEvent
  | DictationRefineTranscriptionEvent
  | { type: "saypi:refinementReady"; requestId: string; text: string };

interface AudioSegment {
  blob: Blob;
  frames: Float32Array;
  duration: number;
  sequenceNumber: number;
  captureTimestamp?: number;
  refined?: boolean;  // Tracks if segment was included in a refinement (for O(n) incremental refinement)
}

/**
 * Caret/selection offsets captured at dictation start, so
 * transcribed text can be inserted at that position rather than appended at the end
 * (#178). For a collapsed caret, start === end. A non-collapsed range means the user
 * had text selected; that range is replaced by the dictation.
 */
interface CaretRange {
  replaceRun?: (text: string) => boolean;
  start: number;
  end: number;
}

interface DictationContext {
  startupFailed?: boolean;
  targetKey: (element: HTMLElement) => string;
  transcriptions: Record<number, string>; // Global transcriptions for backwards compatibility
  transcriptionsByTarget: Record<string, Record<number, string>>; // Transcriptions grouped by target element ID
  initialTextByTarget: Record<string, string>; // Pre-existing text in each target when dictation started
  lastWrittenByTarget: Record<string, { text: string; caretOffset?: number }>;
  refreshSelectionOnSpeech?: boolean;
  caretRangeByTarget: Record<string, CaretRange>; // Caret/selection offset in each target when dictation started (#178)
  isTranscribing: boolean;
  userIsSpeaking: boolean;
  timeUserStoppedSpeaking: number;
  timeUserStartedSpeaking: number; // Track when current speech started
  timeLastTranscriptionReceived: number; // Track when last transcription was received (for endpoint timing)
  sessionId?: string;
  targetElement?: HTMLElement; // The input field being dictated to
  accumulatedText: string; // Text accumulated during this dictation session
  transcriptionTargets: Record<number, HTMLElement>; // Map sequence numbers to their originating target elements
  provisionalTranscriptionTarget?: { sequenceNumber: number; element: HTMLElement }; // Provisional target before audio upload
  /**
   * Chronological list of target switches that occurred while the user was speaking.
   * Each entry records the timestamp at which the switch happened (based on Date.now())
   * and the new active target that the user had focused at that instant.
   * This allows the recorder to later split the continuous audio buffer into
   * multiple segments – one for each target element.
   */
  targetSwitchesDuringSpeech?: { timestamp: number; target: HTMLElement | null }[];
  /**
   * The element that was active when the current speech segment started. Needed so
   * that we always know which target the very first portion of audio belongs to.
   */
  speechStartTarget?: HTMLElement | null;

  // Phase 2 (Refinement) - See doc/DUAL_PHASE_TRANSCRIPTION.md
  audioSegmentsByTarget: Record<string, AudioSegment[]>;
  unrefinedClipCountByTarget: Record<string, number>;
  refinementPendingForTargets: Set<string>;
  pendingRefinements: Map<string, {
    targetId: string;
    targetElement: HTMLElement;
    segments: AudioSegment[];
    waitingText?: string;
  }>;
  // Accumulated refined text per target for incremental refinement (O(n) optimization)
  // Used as initial_prompt context when refining only new segments
  refinedTextByTarget: Record<string, string>;
}

function smartJoinTwoTexts(firstText: string, secondText: string): string {
  if (!firstText) return secondText;
  if (!secondText) return firstText;
  
  // Check if we need to add a space between segments
  const firstEndsWithWhitespace = firstText.match(/\s$/);
  const secondStartsWithWhitespace = secondText.match(/^\s/);
  
  if (firstEndsWithWhitespace || secondStartsWithWhitespace) {
    // Don't add space if first text ends with whitespace OR second text starts with whitespace
    return firstText + secondText;
  } else {
    // Add space if neither condition is met
    return firstText + " " + secondText;
  }
}

function captureDraft(context: DictationContext, field: HTMLElement, refresh = false) {
  const id = context.targetKey(field);
  const caret = captureCaretRange(field);
  // Moving focus to Stop can clear the browser selection. Keep the
  // existing range and its draft together if there is no replacement.
  if (refresh && !caret && context.caretRangeByTarget[id]) return;
  context.initialTextByTarget[id] = readInitialDraft(field);
  if (caret) context.caretRangeByTarget[id] = caret;
  else delete context.caretRangeByTarget[id];
}

/** Capture the range before asynchronous transcription can move focus. */
function captureCaretRange(element?: HTMLElement): CaretRange | undefined {
  if (
    element instanceof HTMLInputElement ||
    element instanceof HTMLTextAreaElement
  ) {
    try {
      const start = element.selectionStart;
      const end = element.selectionEnd;
      if (start === null || end === null) return undefined;
      return { start, end };
    } catch (_) {
      // selectionStart/End throw for input types that don't expose a selection
      // (e.g. number, email); treat as "no caret captured".
      return undefined;
    }
  }
  if (element && isEditingHost(element)) {
    const strategy = textInsertionManager.getStrategyForTarget(element);
    if (strategy instanceof ContentEditableStrategy) {
      const initialText = readDictationField(element);
      return strategy.captureSelection(element, initialText) ?? captureTextRun(element, initialText);
    }
    // A wrapper can select Quill's strategy even without a .ql-editor.
    // Anchor either strategy to the live text so it cannot select all.
    if (strategy instanceof QuillEditorStrategy || strategy instanceof ProseMirrorEditorStrategy) {
      const range = captureTextRun(element, readDictationField(element));
      return range ?? (element.classList.contains("ql-editor") ? unsafeSelection : undefined);
    }
  }
  return undefined;
}

/**
 * A recognizer can punctuate a word or phrase as an entire utterance.
 * Adjust only the displayed replacement, keeping the transcript for later
 * merges (#740, #794).
 */
function fitWordReplacement(before: string, selected: string, after: string, spoken: string): string {
  if (!spoken.endsWith(".") || !after) return spoken;

  // A single quoted or bracketed word is also a replacement within a sentence.
  const enclosed = /[\p{Ps}\p{Pi}"']$/u.test(before) && /^[\p{Pe}\p{Pf}"']/u.test(after);
  if (!enclosed && before && !/\s$/u.test(before)) return spoken;

  // Directly adjoining punctuation is strong evidence for a phrase edit.
  // Skip only whole, unpunctuated words so "No. Saturday morning." stays
  // intact. Across whitespace keep the existing single-word rule.
  const existingStop = /^\.(?![\p{L}\p{N}])/u.test(after);
  const adjacent = existingStop || /^[,;:!?…]/u.test(after);
  if (!adjacent && !enclosed && !/^[ \t]+\p{Ll}/u.test(after)) return spoken;
  const plainPrefix = /^(?:\p{L}[\p{L}\p{M}]*[ \t]+)+/u;
  const selectedEnd = adjacent ? selected.replace(plainPrefix, "") : selected;
  if (!/^\p{L}[\p{L}\p{M}]*$/u.test(selectedEnd)) return spoken;
  const spokenEnd = adjacent ? spoken.replace(plainPrefix, "") : spoken;

  // A single existing stop also completes an abbreviation like "U.S.".
  if (existingStop) {
    return /^(?:\p{L}[\p{L}\p{M}]*\.|(?:\p{L}\.){2,})$/u.test(spokenEnd)
      ? spoken.slice(0, -1)
      : spoken;
  }

  // Without an existing stop we need stronger evidence. Leave short words,
  // dotted initials, acronyms and common longer abbreviations intact.
  if (!/^\p{L}[\p{Ll}\p{M}]{3,}\.$/u.test(spokenEnd)) return spoken;
  if (/^(?:approx|appt|asst|blvd|capt|corp|dept|excl|incl|misc|prof|sept|thurs|univ)\.$/iu.test(spokenEnd)) {
    return spoken;
  }
  return spoken.slice(0, -1);
}

// A stored draft is independent of speech, even at the end of the field.
// Deduplicating "an " against "Orange." used to delete the article (#851).
function composeFinalTextAtCaret(
  initialText: string,
  caretRange: CaretRange | undefined,
  spoken: string
): { text: string; caretOffset?: number } {
  if (!caretRange) return { text: smartJoinTwoTexts(initialText, spoken) };

  const len = initialText.length;
  const start = Math.max(0, Math.min(caretRange.start, len));
  const end = Math.max(start, Math.min(caretRange.end, len));
  const before = initialText.slice(0, start);
  const after = initialText.slice(end);

  const selected = initialText.slice(start, end);
  const insertion = selected ? fitWordReplacement(before, selected, after, spoken) : spoken;

  // A replacement inherits the draft's spacing at punctuation and symbols
  // ("(Friday)", "555-0123"). Selecting the space too still needs a separator.
  const attachLeft = /^\S/u.test(selected) && /[\p{P}\p{S}]$/u.test(before);
  const attachRight = /^[.,;:!?…)\]}]/u.test(after) ||
    (/\S$/u.test(selected) && /^[\p{P}\p{S}]/u.test(after));
  const composed = attachLeft ? before + insertion : smartJoinTwoTexts(before, insertion);
  const text = attachRight ? composed + after : smartJoinTwoTexts(composed, after);
  return { text, caretOffset: text.length - after.length };
}

function smartJoinTranscriptions(transcriptions: Record<number, string>): string {
  const sortedKeys = Object.keys(transcriptions)
    .map(Number)
    .sort((a, b) => a - b);
 

  let result = "";
  for (let i = 0; i < sortedKeys.length; i++) {
    const segment = transcriptions[sortedKeys[i]];
    
    if (i === 0) {
      // First segment - always add as-is
      result += segment;
    } else {
      // Check if we need to add a space between segments
      const previousSegmentEndsWithWhitespace = result.match(/\s$/);
      const currentSegmentStartsWithWhitespace = segment.match(/^\s/);
      
      if (previousSegmentEndsWithWhitespace || currentSegmentStartsWithWhitespace) {
        // Don't add space if previous segment ends with whitespace OR current segment starts with whitespace
        result += segment;
      } else {
        // Add space only if neither condition is met
        result += " " + segment;
      }
    }
  }
  
  return result;
}

// A host can replace a node and reuse its id while speech is in flight.
// Keep readable keys for the first owner, and never recycle one in a session.
function createTargetKey() {
  const keys = new WeakMap<HTMLElement, string>();
  const issued = new Set<string>();
  let next = 0;
  return (element: HTMLElement) => {
    const cached = keys.get(element);
    if (cached) return cached;
    const prefix = element.id || [element.tagName.toLowerCase(), element.className,
      element.getAttribute('name') || ''].join('-').replace(/\s+/g, '-');
    let key = element.id;
    while (!key || key in Object.prototype || issued.has(key)) key = `${prefix}-${++next}`;
    keys.set(element, key);
    issued.add(key);
    return key;
  };
}

/**
 * Extract contextual information about an input element for transcription API
 */
function getInputContext(element: HTMLElement): { inputType: string | null; inputLabel: string | null } {
  let inputType: string | null = null;
  let inputLabel: string | null = null;

  // Get input type
  if (element instanceof HTMLInputElement) {
    inputType = element.type || 'text';
  } else if (element instanceof HTMLTextAreaElement) {
    inputType = 'textarea';
  } else if (isEditingHost(element)) {
    inputType = 'contenteditable';
  }

  // Try to find associated label
  if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement || element instanceof HTMLSelectElement) {
    // Native label resolution stays in the field's own document or shadow
    // tree. Reused IDs in the page outside a component are unrelated.
    const associatedLabel = element.labels?.[0];
    if (associatedLabel?.htmlFor && associatedLabel.textContent) {
      inputLabel = associatedLabel.textContent.trim();
    }

    // Method 2: Check if element is nested inside a <label>
    if (!inputLabel) {
      const parentLabel = element.closest('label');
      if (parentLabel && parentLabel.textContent) {
        // Extract label text, excluding the input's value
        const labelText = parentLabel.textContent.trim();
        const inputValue = element instanceof HTMLInputElement ? element.value : '';
        if (inputValue && labelText.includes(inputValue)) {
          inputLabel = labelText.replace(inputValue, '').trim();
        } else {
          inputLabel = labelText;
        }
      }
    }

    // Method 3: Check aria-label attribute
    if (!inputLabel) {
      const ariaLabel = element.getAttribute('aria-label');
      if (ariaLabel) {
        inputLabel = ariaLabel.trim();
      }
    }

    // Method 4: Check aria-labelledby attribute
    if (!inputLabel) {
      const ariaLabelledBy = element.getAttribute('aria-labelledby');
      if (ariaLabelledBy) {
        const root = element.getRootNode();
        const labelElement = root instanceof Document || root instanceof window.ShadowRoot
          ? root.getElementById(ariaLabelledBy) : null;
        if (labelElement && labelElement.textContent) {
          inputLabel = labelElement.textContent.trim();
        }
      }
    }

    // Method 5: Check title attribute
    if (!inputLabel) {
      const title = element.getAttribute('title');
      if (title) {
        inputLabel = title.trim();
      }
    }

    // Method 6: Check placeholder as fallback (less ideal but still contextual)
    if (!inputLabel) {
      const placeholder = element.getAttribute('placeholder');
      if (placeholder) {
        inputLabel = placeholder.trim();
      }
    }

    // Method 7: Look for nearby text that might be a label (within same container)
    if (!inputLabel) {
      const container = element.parentElement;
      if (container) {
        // Look for text nodes or elements that might serve as labels
        const textNodes: string[] = [];
        
        // Check for preceding text elements
        let prevSibling = element.previousElementSibling;
        while (prevSibling && textNodes.length < 2) {
          if (prevSibling.textContent && prevSibling.textContent.trim()) {
            const text = prevSibling.textContent.trim();
            // Skip if it looks like another input's value or common UI text
            if (text.length > 0 && text.length < 100 && !text.match(/^(submit|send|search|go|ok)$/i)) {
              textNodes.unshift(text);
            }
          }
          prevSibling = prevSibling.previousElementSibling;
        }
        
        if (textNodes.length > 0) {
          inputLabel = textNodes.join(' ').trim();
        }
      }
    }
  }

  return { inputType, inputLabel };
}

function getTranscriptionsForTarget(context: DictationContext, targetElement: HTMLElement): Record<number, string> {
  const targetId = context.targetKey(targetElement);
  return context.transcriptionsByTarget[targetId] || {};
}

// An optional correction must leave a newer user selection alone.
function selectionMoved(field: HTMLElement, caretRange?: CaretRange, caretOffset?: number): boolean {
  if (field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement) {
    return field.selectionStart !== field.selectionEnd ||
      (caretOffset !== undefined && field.selectionStart !== null && field.selectionStart !== caretOffset);
  }

  const doc = field.ownerDocument;
  // A managed editor's whole-document strategy calls focus() and selects
  // everything. An anchored text run can safely update in the background.
  const selectsAll = !caretRange?.replaceRun &&
    !(textInsertionManager.getStrategyForTarget(field) instanceof ContentEditableStrategy);
  if (selectsAll && doc.activeElement !== field) return true;
  const selection = doc.getSelection();
  if (!selection || !(field.contains(selection.anchorNode) || field.contains(selection.focusNode))) return false;
  if (!selection.isCollapsed) return true;

  if (selectsAll) {
    // Managed editors can render asynchronously. After replacing the
    // document the caret belongs at the end, even if nodes were recreated.
    const tail = doc.createRange();
    tail.selectNodeContents(field);
    tail.setStart(selection.anchorNode!, selection.anchorOffset);
    return tail.toString().length > 0;
  }
  // Use the same offset mapping as the initial insertion, including line
  // breaks, rich text runs and Quill's paragraph separators.
  return caretOffset !== undefined && captureCaretRange(field)?.start !== caretOffset;
}

function handleRefinementComplete(
  context: DictationContext,
  self: Actor,
  requestId: string,
  transcription: string
): void {
  const meta = context.pendingRefinements.get(requestId);
  if (!meta) return;
  context.pendingRefinements.delete(requestId);
  const { targetId, targetElement, segments } = meta;
  if (!canDictateInto(targetElement)) {
    retireTarget(context, targetElement);
    return;
  }

  transcription = normalizeTranscriptionText(transcription);
  const caretRange = context.caretRangeByTarget[targetId];
  if (!/[\p{L}\p{N}]/u.test(transcription) ||
      selectionMoved(targetElement, caretRange, context.lastWrittenByTarget[targetId]?.caretOffset)) return;

  // A pause may end before the correction comes back. Keep any later live
  // phrases and retire only the sequences actually sent in this request.
  const covered = new Set(segments.map(segment => segment.sequenceNumber));
  const live = { ...context.transcriptionsByTarget[targetId] };
  const last = segments[segments.length - 1].sequenceNumber;
  // A later upload may have sent these same clips as merge context.
  // Wait for that reply before replacing their sequence numbers. A new
  // correction covers the outstanding audio and supersedes this one.
  if (Object.entries(context.transcriptionTargets).some(([seq, field]) =>
      field === targetElement && Number(seq) > last && !(seq in live))) {
    context.pendingRefinements.set(requestId, { ...meta, waitingText: transcription });
    return;
  }
  for (const seq of Object.keys(live).map(Number)) {
    if (seq < 0 || covered.has(seq)) delete live[seq];
    // Never overwrite an earlier live reply routed outside this request.
    else if (seq < last) return;
  }

  const combinedRefinement = smartJoinTwoTexts(context.refinedTextByTarget[targetId] || "", transcription);
  const refinementKey = -last;
  const updated = { [refinementKey]: combinedRefinement, ...live };
  const spoken = smartJoinTranscriptions(updated);
  const { text: finalText, caretOffset } = composeFinalTextAtCaret(
    context.initialTextByTarget[targetId] || "",
    caretRange,
    spoken
  );

  const result = setTextInTarget(context, finalText, targetElement, caretOffset, caretRange);
  if (result === "too-long") {
    // A refinement is optional. Leave the live transcript and recording alone.
    EventBus.emit("dictation:phraseTooLong", { targetElement, phrase: transcription });
    return;
  }
  if (result === "stale") {
    self.send({ type: "saypi:staleDraft", targetElement });
    return;
  }

  for (const segment of segments) {
    segment.refined = true;
    delete context.transcriptions[segment.sequenceNumber];
    delete context.transcriptionTargets[segment.sequenceNumber];
  }
  context.unrefinedClipCountByTarget[targetId] -= segments.length;
  context.refinedTextByTarget[targetId] = combinedRefinement;
  context.transcriptionsByTarget[targetId] = updated;
  context.transcriptions[refinementKey] = combinedRefinement;
  context.transcriptionTargets[refinementKey] = targetElement;
  if (targetElement === context.targetElement) context.accumulatedText = finalText;

  // Emit refinement complete event
  EventBus.emit("dictation:refined", {
    targetElement,
    targetId,
    requestId,
    refinedText: transcription,
    combinedRefinement,  // Include combined refinement for visibility
    finalText,
    segmentCount: segments.length
  });

  console.debug(
    `[DictationMachine] Refinement ${requestId} complete for target ${targetId}. Final text: ${finalText}`
  );
}

function mapTargetForSequence(
  context: DictationContext,
  expectedSequenceNumber: number,
  defaultTarget: HTMLElement
): HTMLElement {
  let finalTarget = defaultTarget;

  if (context.provisionalTranscriptionTarget) {
    const provisional = context.provisionalTranscriptionTarget;
    if (provisional.sequenceNumber === expectedSequenceNumber) {
      finalTarget = provisional.element;
      console.debug(
        `Confirmed provisional transcription target for sequence ${expectedSequenceNumber}:`,
        provisional.element
      );
    } else {
      console.warn(
        `Sequence number mismatch: provisional ${provisional.sequenceNumber} vs expected ${expectedSequenceNumber}`
      );
      finalTarget = provisional.element;
    }
    // Clear the provisional reference once handled
    context.provisionalTranscriptionTarget = undefined;
  }

  context.transcriptionTargets[expectedSequenceNumber] = finalTarget;
  return finalTarget;
}

// Maximum audio buffer per target (120s) - prevents unbounded memory growth
const MAX_AUDIO_BUFFER_DURATION_MS = 120000;

// Maximum delay for refinement endpoint detection (8s)
// Longer than prompt-based interactions to reduce premature refinements during continuous dictation
const REFINEMENT_MAX_DELAY_MS = 8000;

/**
 * Store audio segment for later refinement (Phase 2).
 * Buffers accumulate up to MAX_AUDIO_BUFFER_DURATION_MS and persist across EOS events.
 */
function storeAudioSegment(
  context: DictationContext,
  targetElement: HTMLElement,
  blob: Blob,
  frames: Float32Array | undefined,
  duration: number,
  sequenceNumber: number,
  captureTimestamp?: number
): void {
  const targetId = context.targetKey(targetElement);
  // A single live reply can contain several clips. Count them at capture,
  // even when we have no frames or later evict audio from the buffer.
  context.unrefinedClipCountByTarget[targetId] = (context.unrefinedClipCountByTarget[targetId] ?? 0) + 1;
  if (!frames?.length) return;

  // Initialize array for this target if it doesn't exist
  if (!context.audioSegmentsByTarget[targetId]) {
    context.audioSegmentsByTarget[targetId] = [];
  }

  const segments = context.audioSegmentsByTarget[targetId];

  // Calculate total duration including the new segment
  const currentTotalDuration = segments.reduce((sum, seg) => sum + seg.duration, 0);
  const newTotalDuration = currentTotalDuration + duration;

  // If adding this segment would exceed the max buffer duration, trim old segments
  if (newTotalDuration > MAX_AUDIO_BUFFER_DURATION_MS) {
    let excessDuration = newTotalDuration - MAX_AUDIO_BUFFER_DURATION_MS;
    let segmentsToRemove = 0;

    // Remove oldest segments until we're under the limit
    for (let i = 0; i < segments.length && excessDuration > 0; i++) {
      excessDuration -= segments[i].duration;
      segmentsToRemove++;
    }

    if (segmentsToRemove > 0) {
      const removed = segments.splice(0, segmentsToRemove);
      console.debug(
        `Trimmed ${segmentsToRemove} old audio segments for target ${targetId} to stay under ${MAX_AUDIO_BUFFER_DURATION_MS}ms limit. ` +
        `Removed ${removed.reduce((sum, seg) => sum + seg.duration, 0)}ms of audio.`
      );
    }
  }

  // Store the new segment (unrefined - will be marked refined after successful refinement upload)
  segments.push({
    blob,
    frames,
    duration,
    sequenceNumber,
    captureTimestamp,
    refined: false,
  });

  // Mark this target as pending refinement
  context.refinementPendingForTargets.add(targetId);

  const totalDuration = segments.reduce((sum, seg) => sum + seg.duration, 0);
  console.debug(
    `Stored audio segment ${sequenceNumber} for target ${targetId}. Total: ${segments.length} segments, ${(totalDuration / 1000).toFixed(1)}s of audio`
  );
}

// A delayed result can arrive after the host has unlocked and reused the
// field. Remove its routing as well as the text and audio collected for it.
function retireTarget(context: DictationContext, element: HTMLElement) {
  const id = context.targetKey(element);
  for (const [seq, target] of Object.entries(context.transcriptionTargets)) {
    if (target === element) {
      delete context.transcriptionTargets[Number(seq)];
      delete context.transcriptions[Number(seq)];
    }
  }
  delete context.transcriptionsByTarget[id];
  delete context.initialTextByTarget[id];
  delete context.lastWrittenByTarget[id];
  delete context.caretRangeByTarget[id];
  delete context.refinedTextByTarget[id];
  clearAudioForTarget(context, id);
  if (context.targetElement === element) context.accumulatedText = "";
  if (context.provisionalTranscriptionTarget?.element === element) {
    context.provisionalTranscriptionTarget = undefined;
  }
  // Keep the timestamps so no part of a discarded segment goes to its neighbour.
  if (context.speechStartTarget === element) context.speechStartTarget = null;
  for (const entry of context.targetSwitchesDuringSpeech ?? []) {
    if (entry.target === element) entry.target = null;
  }
}

/**
 * Clear audio buffers for a specific target element.
 * @param context - The dictation context
 * @param targetId - The target element ID to clear buffers for
 */
function clearAudioForTarget(context: DictationContext, targetId: string): void {
  delete context.audioSegmentsByTarget[targetId];
  delete context.unrefinedClipCountByTarget[targetId];
  context.refinementPendingForTargets.delete(targetId);

  // Clear any pending refinements for this target (UUID-based tracking)
  for (const [requestId, meta] of context.pendingRefinements.entries()) {
    if (meta.targetId === targetId) {
      context.pendingRefinements.delete(requestId);
      console.debug(`Cleared pending refinement ${requestId} for target ${targetId}`);
    }
  }

  console.debug(`Cleared audio buffers for target ${targetId}`);
}

/**
 * Clear all audio buffers.
 * @param context - The dictation context
 */
function clearAllAudioBuffers(context: DictationContext): void {
  context.audioSegmentsByTarget = {};
  context.unrefinedClipCountByTarget = {};
  context.refinementPendingForTargets.clear();
  context.pendingRefinements.clear();
  console.debug('Cleared all audio buffers');
}

/**
 * Common helper for preparing and uploading an audio segment.
 */
function uploadAudioSegment(
  context: DictationContext,
  audioBlob: Blob,
  duration: number,
  targetElement: HTMLElement,
  sessionId?: string,
  maxRetries: number = 3,
  captureTimestamp?: number,
  clientReceiveTimestamp?: number,
  frames?: Float32Array
) {
  const expectedSequenceNumber = getCurrentSequenceNumber() + 1;
  const finalTarget = mapTargetForSequence(
    context,
    expectedSequenceNumber,
    targetElement
  );

  const targetTranscriptions = getTranscriptionsForTarget(
    context,
    finalTarget
  );
  console.debug(
    `Sending ${Object.keys(targetTranscriptions).length} target-specific transcriptions as context for ${context.targetKey(
      finalTarget
    )}`
  );

  // Extract input context for dictation mode (Phase 1)
  const { inputType, inputLabel } = getInputContext(finalTarget);
  console.debug(`Input context for transcription: type="${inputType}", label="${inputLabel}"`);

  storeAudioSegment(
    context,
    finalTarget,
    audioBlob,
    frames,
    duration,
    expectedSequenceNumber,
    captureTimestamp
  );

  uploadAudioWithRetry(
    audioBlob,
    duration,
    targetTranscriptions,
    sessionId,
    maxRetries,
    captureTimestamp,
    clientReceiveTimestamp,
    inputType || undefined,
    inputLabel || undefined,
    (sequenceNum) => {
      if (context.transcriptionTargets[expectedSequenceNumber] !== finalTarget) return;
      // Keep transcription target mapping in sync even if sequence numbers shift
      if (sequenceNum !== expectedSequenceNumber) {
        delete context.transcriptionTargets[expectedSequenceNumber];
      }
      context.transcriptionTargets[sequenceNum] = finalTarget;
    }
  ).then((sequenceNum) => {
    console.debug(`Sent transcription ${sequenceNum} to target`, finalTarget);
    if (sequenceNum !== expectedSequenceNumber) {
      console.warn(
        `Sequence number mismatch: expected ${expectedSequenceNumber} but got ${sequenceNum}`
      );
    }
  });
}

const mergeService = new TranscriptMergeService();

const textInsertionManager = TextInsertionManager.getInstance();

// Writing a native value resets its selection. If the user moved while
// waiting for speech, preserve that newer range across the replacement.
function captureMovedSelection(field: HTMLElement, range?: CaretRange, previousOffset?: number) {
  if (!range || !(field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement)) return;
  const { selectionStart: start, selectionEnd: end, selectionDirection: direction } = field;
  const oldEnd = previousOffset ?? range.end;
  if (start === null || end === null || (start === (previousOffset ?? range.start) && end === oldEnd)) return;

  const oldLength = field.value.length;
  return () => {
    // Shift the untouched suffix by the actual change in length. Keep
    // positions inside the replaced text within its new bounds.
    const delta = field.value.length - oldLength;
    const map = (pos: number) => pos >= oldEnd ? pos + delta : Math.min(pos, oldEnd + delta);
    // A selection ending at an insertion point belongs to the prefix.
    const newEnd = end === range.start && start < end ? end : map(end);
    field.setSelectionRange(map(start), newEnd, direction ?? "none");
  };
}

// A delayed result belongs to the field that recorded it, even after focus moves.
function setTextInTarget(
  context: DictationContext, text: string, target: HTMLElement, caretOffset?: number, caretRange?: CaretRange
): "written" | "stale" | "too-long" {
  if (!canDictateInto(target)) return "stale";
  // A rich run verifies its own contents. All other writes replace the
  // whole draft, including beforeinput events sent to Lexical and Slate.
  const id = context.targetKey(target);
  if (!caretRange?.replaceRun) {
    const expected = context.lastWrittenByTarget[id]?.text ?? context.initialTextByTarget[id];
    if (expected !== undefined && readInitialDraft(target) !== expected) return "stale";
  }
  if (exceedsCharacterLimit(target, text)) return "too-long";

  // Track the end of the last phrase in the field's own coordinates,
  // including when the browser normalizes a line break before the suffix.
  if (caretOffset !== undefined && /[\r\n]/u.test(text)) {
    const prefix = text.slice(0, caretOffset);
    if (target instanceof HTMLInputElement) caretOffset = prefix.replace(/[\r\n]/gu, "").length;
    if (target instanceof HTMLTextAreaElement) caretOffset = prefix.replace(/\r\n/gu, "\n").length;
  }
  const restoreSelection = captureMovedSelection(target, caretRange, context.lastWrittenByTarget[id]?.caretOffset);
  const writeCaret = restoreSelection ? undefined : caretOffset;
  // Single-line inputs strip newlines and plain editors can normalize
  // adjacent breaks. Read back the write before host input listeners run.
  const rememberWrite = () => {
    const value = readInitialDraft(target);
    context.lastWrittenByTarget[id] = { text: value, caretOffset: Math.min(caretOffset ?? value.length, value.length) };
    restoreSelection?.();
  };

  // Only a flat field can be rebuilt from text and line breaks. A selection
  // can disappear, or the host can add formatting while STT is in flight.
  // Managed editors such as Slate handle their own non-editable placeholders.
  const protectedChild = !caretRange?.replaceRun && target.querySelector(`:not(br), ${lockedWidgetSelector}`);
  if (protectedChild) {
    const strategy = textInsertionManager.getStrategyForTarget(target);
    if (strategy instanceof ContentEditableStrategy || strategy instanceof ProseMirrorEditorStrategy ||
        strategy instanceof QuillEditorStrategy) return "stale";
  }

  // Managed editors can render asynchronously. Expect the requested text,
  // never whatever draft happens to be visible just after beforeinput.
  // Native fields update this expectation with their normalized value.
  if (!caretRange?.replaceRun) context.lastWrittenByTarget[id] = { text, caretOffset: caretOffset ?? text.length };

  // Mark this element as being updated programmatically by dictation.
  // Input listeners can use this to avoid treating these changes as manual edits.
  try {
    (target as any).__dictationUpdateInProgress = true;
  } catch (_) {
    // ignore if property cannot be set
  }

  try {
    if (caretRange?.replaceRun) {
      if (!caretRange.replaceRun(text)) return "stale";
      context.lastWrittenByTarget[id] = { text, caretOffset };
    } else if (!textInsertionManager.insertText(target, text, true, writeCaret, rememberWrite)) {
      if (protectedChild) return "stale";
      // Last resort for editors with no strategy.
      if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) {
        target.value = text;
        if (typeof writeCaret === "number" && target.selectionStart !== null) {
          target.setSelectionRange(writeCaret, writeCaret);
        }
      } else {
        target.textContent = text;
      }
      rememberWrite();
    }
    EventBus.emit("dictation:contentUpdated", { targetElement: target, content: text, source: "dictation" });
    return "written";
  } finally {
    setTimeout(() => {
      delete (target as any).__dictationUpdateInProgress;
    }, 0);
  }
}

/**
 * Ensure the per-target transcription bucket exists and return it.
 */
function getOrCreateTargetBucket(
  context: DictationContext,
  targetId: string
): Record<number, string> {
  if (!context.transcriptionsByTarget[targetId]) {
    context.transcriptionsByTarget[targetId] = {};
  }
  return context.transcriptionsByTarget[targetId];
}

/**
 * Remove sequences that the server indicates were merged.
 */
function removeMergedSequencesFromContext(
  context: DictationContext,
  mergedSequences: number[],
  sequenceNumber: number
) {
  if (mergedSequences.length === 0) return;

  // A later server merge can already include the speech being corrected.
  // They now share one live entry, so the earlier correction cannot apply.
  for (const [id, request] of context.pendingRefinements) {
    if (!request.segments.some(segment => segment.sequenceNumber === sequenceNumber) &&
        request.segments.some(segment => mergedSequences.includes(segment.sequenceNumber))) {
      context.pendingRefinements.delete(id);
    }
  }

  mergedSequences.forEach((seq) => {
    delete context.transcriptions[seq];
    const mergedTarget = context.transcriptionTargets[seq];
    if (mergedTarget) {
      const mergedTargetId = context.targetKey(mergedTarget);
      delete context.transcriptionsByTarget[mergedTargetId]?.[seq];
      delete context.transcriptionTargets[seq];
    }
  });

  console.debug(
    `Removed server-merged sequences [${mergedSequences.join(", ")}] from context`
  );
}

/**
 * Merge a target's transcription fragments into a single string via the shared
 * TranscriptMergeService's local smart-join.
 */
function mergeTargetTranscriptions(
  transcriptions: Record<number, string>
): string {
  return mergeService.mergeTranscriptsLocal(transcriptions);
}

/**
 * Server-merge branch: the server has already combined some sequences into a
 * single entry, so drop the now-redundant pre-merge sequences and merge the rest.
 */
function mergeServerCorrectedTranscriptions(
  targetTranscriptions: Record<number, string>,
  mergedSequences: number[]
): string {
  const remaining = { ...targetTranscriptions };
  mergedSequences.forEach((seq) => {
    delete remaining[seq];
  });
  return mergeTargetTranscriptions(remaining).trim();
}

/**
 * Heuristics that indicate the target holds manually-edited content we should
 * preserve, rather than regenerate purely from the transcriptions.
 *
 * `mergedAlreadyContainsInitial` is returned separately because it decides how a
 * detected manual edit is resolved (return the merged text as-is vs. combine).
 */
function detectManualEdit(
  initialText: string,
  mergedTranscript: string,
  targetTranscriptions: Record<number, string>,
  isUsingStoredInitialText: boolean
): { isManualEdit: boolean; mergedAlreadyContainsInitial: boolean } {
  // The merged transcript already equals, or contains, the initial text.
  const mergedAlreadyContainsInitial = Boolean(
    initialText &&
      (mergedTranscript === initialText ||
        mergedTranscript.includes(initialText.trim()))
  );

  // The initial text is much longer than merging the transcriptions would
  // explain — often manual edits or repeated content. (20% tolerance.)
  const expectedApproximateLength = Object.values(targetTranscriptions).join(
    " "
  ).length;
  const hasSignificantLengthDifference =
    (initialText?.length || 0) > expectedApproximateLength * 1.2;

  // Newlines usually come from manual edits — unless they came from stored
  // pre-existing text (in which case they are not edits we need to preserve).
  const hasNewlines =
    Boolean(initialText?.includes("\n")) && !isUsingStoredInitialText;

  // A single transcription that exactly equals the whole initial text (a manual
  // edit that consolidated everything).
  const singleTranscriptionMatches =
    Object.keys(targetTranscriptions).length === 1 &&
    Boolean(initialText) &&
    Object.values(targetTranscriptions)[0] === initialText;

  return {
    isManualEdit:
      mergedAlreadyContainsInitial ||
      hasSignificantLengthDifference ||
      hasNewlines ||
      singleTranscriptionMatches,
    mergedAlreadyContainsInitial,
  };
}

/**
 * Normal (non-manual-edit) path: strip any transcription fragments already
 * present in the initial text, tidy whitespace, then append the merged
 * transcript with a single separating space when needed.
 */
function appendTranscriptToInitialText(
  initialText: string,
  targetTranscriptions: Record<number, string>,
  mergedTranscript: string
): string {
  let remainingInitial = initialText;
  for (const fragment of Object.values(targetTranscriptions)) {
    const escaped = fragment.replace(/[-/\\^$*+?.()|[\]{}]/g, "\\$&");
    const regex = new RegExp(`\\s*${escaped}\\s*`, "g");
    remainingInitial = remainingInitial.replace(regex, " ");
  }

  remainingInitial = remainingInitial
    .replace(/[ \t]{2,}/g, " ") // collapse only spaces/tabs, keep newlines
    .replace(/[ \t]+$/, ""); // trim trailing spaces/tabs but keep final newline

  const normalisedMerged = mergedTranscript.trimStart();
  const needsSpace =
    remainingInitial !== "" &&
    !remainingInitial.endsWith(" ") &&
    !remainingInitial.endsWith("\n");
  const combined =
    (needsSpace ? remainingInitial + " " : remainingInitial) + normalisedMerged;
  return combined.replace(/[ \t]{2,}/g, " ");
}

/**
 * Produce the final merged text for a target, preferring server-merged text when
 * available, then preserving manual edits, then falling back to a normal
 * strip-and-append of the transcribed text.
 *
 * Exported for characterization tests (see DictationMachine-computeFinalText.spec.ts).
 */
export function computeFinalText(
  targetTranscriptions: Record<number, string>,
  mergedSequences: number[],
  serverText: string,
  initialText: string = "",
  isUsingStoredInitialText: boolean = false
): string {
  // 1. Prefer text the server has already merged.
  if (mergedSequences.length > 0) {
    console.debug("Using server-merged text directly.");
    const serverMerged = mergeServerCorrectedTranscriptions(
      targetTranscriptions,
      mergedSequences
    );
    // Preserve any pre-existing text (#178): when inserting at a caret, initialText
    // is the slice *before* the caret and must not be discarded. Guard against
    // double-inclusion when the merged text already contains it (e.g. initialText was
    // re-read from a field that already held earlier dictation). Empty initialText
    // falls through to the merged text unchanged via smartJoinTwoTexts.
    const alreadyContainsInitial = Boolean(
      initialText &&
        (serverMerged === initialText ||
          serverMerged.includes(initialText.trim()))
    );
    return alreadyContainsInitial
      ? serverMerged
      : smartJoinTwoTexts(initialText, serverMerged);
  }

  const mergedTranscript = mergeTargetTranscriptions(targetTranscriptions);

  // 2. Preserve manually-edited content rather than regenerating it.
  const { isManualEdit, mergedAlreadyContainsInitial } = detectManualEdit(
    initialText,
    mergedTranscript,
    targetTranscriptions,
    isUsingStoredInitialText
  );
  if (isManualEdit) {
    // If the merged transcript already includes the initial text, don't combine
    // again; otherwise join the manual edit with the merged transcript.
    return mergedAlreadyContainsInitial
      ? mergedTranscript
      : smartJoinTwoTexts(initialText, mergedTranscript);
  }

  // 3. Normal path: append the transcribed text to the initial text.
  return appendTranscriptToInitialText(
    initialText,
    targetTranscriptions,
    mergedTranscript
  );
}

type Actor = {
  send: (event: DictationEvent) => void;
  getSnapshot: () => { status: string };
};
type ActionArgs = { context: DictationContext; event: DictationEvent; self: Actor };
type GuardArgs = { context: DictationContext; event: DictationEvent };
type DelayArgs = { context: DictationContext; event: DictationEvent };

export const machine = setup({
  types: {
    context: {} as DictationContext,
    events: {} as DictationEvent,
  },
  actions: {
      setupRecording: () => {
        EventBus.emit("audio:setupRecording");
      },

      startRecording: () => {
        EventBus.emit("audio:startRecording");
      },

      stopRecording: () => {
        EventBus.emit("audio:stopRecording");
        EventBus.emit("audio:tearDownRecording");
      },

      acquireMicrophone: () => {
        // Setup microphone for dictation
        EventBus.emit("audio:setupRecording");
      },

      recordProvisionalTranscriptionTarget: ({ context }: ActionArgs) => {
        // Provisionally record which target element this transcription will originate from
        // We use +1 because the transcription request hasn't been sent yet
        const provisionalSequenceNum = getCurrentSequenceNumber() + 1;
        if (context.targetElement) {
          // A chat app can silently clear the editor after sending a message.
          // Start a new draft only on new speech. A delayed reply must never
          // treat a replacement paragraph as permission to write into it.
          const field = context.targetElement;
          const previous = context.transcriptionsByTarget[context.targetKey(field)];
          if (previous && Object.keys(previous).length && !readInitialDraft(field).trim()) {
            retireTarget(context, field);
            captureDraft(context, field);
          } else if (context.refreshSelectionOnSpeech) {
            // Focus precedes a drag or Shift+Arrow selection (#795).
            captureDraft(context, field, true);
          }
          context.provisionalTranscriptionTarget = {
            sequenceNumber: provisionalSequenceNum,
            element: context.targetElement
          };
          console.debug(`Provisionally recorded transcription target for sequence ${provisionalSequenceNum}:`, context.targetElement);
        }
      },

      discardProvisionalTranscriptionTarget: ({ context }: ActionArgs) => {
        // Discard provisional target on VAD misfire (user stopped speaking without audio)
        if (context.provisionalTranscriptionTarget) {
          console.debug(`Discarding provisional transcription target for sequence ${context.provisionalTranscriptionTarget.sequenceNumber} due to VAD misfire`);
          context.provisionalTranscriptionTarget = undefined;
        }
      },

      handleTranscriptionResponse: ({ context, event, self }: ActionArgs) => {
        const transcribedEvent = event as DictationTranscribedEvent;
        // Update the timestamp for endpoint detection
        context.timeLastTranscriptionReceived = Date.now();

        let transcription = transcribedEvent.text;
        const sequenceNumber = transcribedEvent.sequenceNumber;
        const mergedSequences = transcribedEvent.merged || [];

        // NOTE: Refinement responses bypass event bus (handled in performContextualRefinement).
        // This handler ONLY processes Phase 1 (live streaming) transcriptions.

        // ---- NORMALISE ELLIPSES ----
        // Convert any ellipsis—either the single Unicode "…" character or the
        // three-dot sequence "..." — into a single space so downstream merging
        // sees consistent whitespace. Then collapse *spaces or tabs* (but not
        // line breaks) and trim the string.
        const originalTranscription = transcription;
        transcription = normalizeTranscriptionText(transcription);

        console.debug(
          `Dictation transcript [${sequenceNumber}]: ${transcription}` +
          `${mergedSequences.length > 0 ? ` (merged: [${mergedSequences.join(', ')}])` : ''}` +
          `${originalTranscription !== transcription ? ` | original: "${originalTranscription}"` : ''}`
        );

        if (transcription && transcription.trim() !== "") {
          // Determine the target element for this sequence
          const originatingTarget = context.transcriptionTargets[sequenceNumber];

          if (!originatingTarget) {
            console.warn(`No originating target found for sequence ${sequenceNumber}, skipping transcription response`);
            return;
          }

          if (!canDictateInto(originatingTarget)) {
            retireTarget(context, originatingTarget);
            return;
          }
          const targetId = context.targetKey(originatingTarget);
          
          // Initialize target-specific transcriptions if not exists
          const targetTranscriptions = getOrCreateTargetBucket(context, targetId);

          // Add the new (potentially merged) transcription to both global and target-specific storage
          context.transcriptions[sequenceNumber] = transcription;
          targetTranscriptions[sequenceNumber] = transcription;
          TranscriptionErrorManager.recordAttempt(true);

          // Only a draft read back from the field can contain earlier speech.
          const original = context.initialTextByTarget[targetId];
          const spoken = computeFinalText(
            targetTranscriptions, mergedSequences, transcription, original === undefined ? readDictationField(originatingTarget) : ""
          );
          const caretRange = context.caretRangeByTarget[targetId];
          const { text: finalText, caretOffset } = composeFinalTextAtCaret(original ?? "", caretRange, spoken);
          const result = setTextInTarget(context, finalText, originatingTarget, caretOffset, caretRange);
          if (result === "too-long") {
            // Recover only the spoken phrase, never any of the user's draft.
            self.send({ type: "saypi:limitReached", targetElement: originatingTarget });
            EventBus.emit("dictation:phraseTooLong", { targetElement: originatingTarget, phrase: transcription });
            return;
          }
          if (result === "stale") {
            self.send({ type: "saypi:staleDraft", targetElement: originatingTarget });
            return;
          }

          // Finally, handle server-side merging if present, after those sequences have been referenced in composing the final text
          if (mergedSequences.length > 0) {
            removeMergedSequencesFromContext(context, mergedSequences, sequenceNumber);
            console.debug(`Removed server-merged sequences [${mergedSequences.join(', ')}] from context`);
          }

          // A server merge invalidated any overlapping correction above.
          // Otherwise it is safe to reconsider a correction for earlier clips.
          for (const [requestId, request] of context.pendingRefinements) {
            if (request.targetElement === originatingTarget && request.waitingText) {
              self.send({ type: "saypi:refinementReady", requestId, text: request.waitingText });
            }
          }

          // Update accumulated text only if this is the current target
          if (originatingTarget === context.targetElement) {
            if (mergedSequences.length > 0) {
              // Rebuild accumulated text from remaining transcriptions for current target
              context.accumulatedText = smartJoinTranscriptions(targetTranscriptions);
            } else {
              context.accumulatedText = finalText;
            }
          }
        }
      },

      clearPendingTranscriptionsAction: () => {
        clearPendingTranscriptions();
      },

      clearTranscriptsAction: assign({
        transcriptions: () => ({}),
        transcriptionsByTarget: () => ({}),
        transcriptionTargets: () => ({}),
      }),

      resetDictationState: assign({
        startupFailed: false,
        targetKey: () => createTargetKey(),
        initialTextByTarget: () => ({}),
        lastWrittenByTarget: () => ({}),
        transcriptions: () => ({}),
        transcriptionsByTarget: () => ({}),
        caretRangeByTarget: () => ({}),
        refreshSelectionOnSpeech: false,
        isTranscribing: false,
        userIsSpeaking: false,
        timeUserStoppedSpeaking: 0,
        timeUserStartedSpeaking: 0,
        timeLastTranscriptionReceived: 0,
        targetElement: () => undefined,
        accumulatedText: "",
        transcriptionTargets: () => ({}),
        provisionalTranscriptionTarget: () => undefined,
        targetSwitchesDuringSpeech: () => undefined,
        speechStartTarget: () => undefined,
        audioSegmentsByTarget: () => ({}),
        unrefinedClipCountByTarget: () => ({}),
        refinementPendingForTargets: () => new Set<string>(),
        pendingRefinements: () => new Map(),
        refinedTextByTarget: () => ({}),
      }),

      finalizeDictation: ({ context }: ActionArgs) => {
        // Generate final merged text from current target's transcriptions
        let finalText = context.accumulatedText;

        if (context.targetElement) {
          const targetTranscriptions = getTranscriptionsForTarget(context, context.targetElement);
          finalText = computeFinalText(targetTranscriptions, [], finalText, "", false);
        }

        // Clear all audio buffers when dictation is finalized
        clearAllAudioBuffers(context);

        // Emit event that dictation is complete
        EventBus.emit("dictation:complete", {
          targetElement: context.targetElement,
          text: finalText,
        });

        console.log("Dictation completed for target:", context.targetElement, "with text:", finalText);
      },

      switchTargetElement: ({ context, event }: ActionArgs) => {
        if (event.type !== "saypi:switchTarget") return;
        const field = event.targetElement;
        context.targetElement = field;

        // A return to a field must not redirect a pending reply or rebase a
        // live transcript on itself. Mid-phrase switches already have audio
        // to split, so use the selection at the instant of the switch.
        const hasTranscript = Object.values(context.transcriptionTargets).includes(field);
        const hasCurrentAudio = context.userIsSpeaking && (context.speechStartTarget === field ||
          context.targetSwitchesDuringSpeech?.some(entry => entry.target === field));
        if (!hasTranscript && !hasCurrentAudio) captureDraft(context, field);
        // Audio in progress may still turn out to be a false start.
        context.refreshSelectionOnSpeech = !hasTranscript;

        // Clear only global transcriptions, preserve target-specific mappings
        // This allows in-flight transcriptions to complete for their original targets
        context.transcriptions = {};
        context.accumulatedText = "";

        // NOTE: Do NOT clear transcriptionTargets, transcriptionsByTarget, or provisionalTranscriptionTarget here
        // In-flight transcriptions (both confirmed and provisional) need their target mappings preserved
        // These should only be cleared when the dictation session actually ends

        console.log("Dictation target element switched to:", field);
        console.log("Cleared global transcriptions context, preserved target-specific mappings");
      },

      recordTargetSwitchDuringSpeech: ({ context, event }: ActionArgs) => {
        const switchEvent = event as { type: "saypi:switchTarget"; targetElement: HTMLElement };
        // Lazily initialise the array if this is the first switch for this speech
        if (!context.targetSwitchesDuringSpeech) {
          context.targetSwitchesDuringSpeech = [];
        }

        context.targetSwitchesDuringSpeech.push({
          timestamp: Date.now(),
          target: switchEvent.targetElement,
        });

        console.debug(
          "Recorded target switch during speech (#%d)",
          context.targetSwitchesDuringSpeech.length,
          {
            timestamp: context.targetSwitchesDuringSpeech.at(-1)?.timestamp,
            newTarget: switchEvent.targetElement,
          }
        );
      },

      handleAudioStopped: ({ context, event }: ActionArgs) => {
        const speechEvent = event as DictationSpeechStoppedEvent;
        // If there's no audio blob, nothing to process
        if (!speechEvent.blob) {
          return;
        }

        // A VAD misfire has no audio and leaves the selection open.
        context.refreshSelectionOnSpeech = false;
        const SAMPLE_RATE = 16000;
        const MAX_RETRIES = 3;

        // Utility for processing (and optionally delaying) a single audio segment
        const processSegment = (
          audioData: Float32Array,
          targetElement: HTMLElement,
          offsetMs: number = 0
        ) => {
          if (audioData.length === 0) return;

          const blob = convertToWavBlob(audioData);
          const duration = (audioData.length / SAMPLE_RATE) * 1000;
          const captureTs = speechEvent.captureTimestamp
            ? speechEvent.captureTimestamp + offsetMs
            : undefined;
          const clientReceiveTs = speechEvent.clientReceiveTimestamp
            ? speechEvent.clientReceiveTimestamp + offsetMs
            : undefined;

          uploadAudioSegment(
            context,
            blob,
            duration,
            targetElement,
            context.sessionId,
            MAX_RETRIES,
            captureTs,
            clientReceiveTs,
            audioData  // Pass frames for buffering
          );
        };

        // If there were one or more target switches during the speech, split the audio accordingly
        if (context.targetSwitchesDuringSpeech && context.targetSwitchesDuringSpeech.length > 0 && speechEvent.frames) {
          const switches = [...context.targetSwitchesDuringSpeech].sort((a, b) => a.timestamp - b.timestamp);

          const audioStartTs = (speechEvent.captureTimestamp || Date.now()) - speechEvent.duration;

          const raw = new Float32Array(speechEvent.frames);

          let prevOffset = 0; // in samples
          let prevTarget = context.speechStartTarget === undefined ? context.targetElement : context.speechStartTarget;

          switches.forEach((sw, idx) => {
            const splitTimeMs = sw.timestamp - audioStartTs;

            // Ignore switch events that are out of audio bounds
            if (splitTimeMs <= 0 || splitTimeMs >= speechEvent.duration) {
              return;
            }

            const splitOffset = Math.floor((splitTimeMs / 1000) * SAMPLE_RATE); // in samples

            // Segment before this switch
            const segmentBefore = raw.slice(prevOffset, splitOffset);
            if (prevTarget) processSegment(segmentBefore, prevTarget, (prevOffset / SAMPLE_RATE) * 1000);

            // Update trackers for next loop iteration
            prevOffset = splitOffset;
            prevTarget = sw.target;
          });

          // Process the remaining segment after the last switch
          if (prevTarget) {
            const segmentAfter = raw.slice(prevOffset);
            processSegment(segmentAfter, prevTarget, (prevOffset / SAMPLE_RATE) * 1000);
          }

          console.debug(
            `Processed speech with ${switches.length} switch(es) into ${switches.length + 1} segment(s).`
          );

          // Clear switch tracking for next speech
          context.targetSwitchesDuringSpeech = undefined;
          context.speechStartTarget = undefined;
          return;
        }

        // Fallback – no switches recorded; treat as single segment
        if (context.targetElement) {
          uploadAudioSegment(
            context,
            speechEvent.blob,
            speechEvent.duration,
            context.targetElement,
            context.sessionId,
            MAX_RETRIES,
            speechEvent.captureTimestamp,
            speechEvent.clientReceiveTimestamp,
            speechEvent.frames  // Pass frames for buffering
          );
        } else {
          console.warn("No target element set for transcription");
        }
      },

      clearTargetSwitchInfo: ({ context }: ActionArgs) => {
        // Clear any accumulated switch info (used when VAD misfire occurs)
        if (context.targetSwitchesDuringSpeech && context.targetSwitchesDuringSpeech.length > 0) {
          console.debug("Clearing target switch info due to audio processing failure");
          context.targetSwitchesDuringSpeech = undefined;
        }
      },

      handleManualEdit: ({ context, event }: ActionArgs) => {
        if (event.type !== "saypi:manualEdit" && event.type !== "saypi:staleDraft") return;
        retireTarget(context, event.targetElement);

        // Emit event to notify that dictation was terminated due to manual edit
        EventBus.emit("dictation:terminatedByManualEdit", {
          targetElement: event.targetElement,
          reason: "manual-edit"
        });

        // Stop recording and cleanup
        EventBus.emit("audio:stopRecording");
        EventBus.emit("audio:tearDownRecording");
      },

      performContextualRefinement: ({ context, event, self }: ActionArgs) => {
        console.debug("[DictationMachine] performContextualRefinement triggered");

        // Determine which target(s) to refine
        let targetsToRefine: HTMLElement[] = [];

        if (event.type === "saypi:refineTranscription") {
          // Explicit refinement request for a specific target
          targetsToRefine = [(event as DictationRefineTranscriptionEvent).targetElement];
        } else {
          // Endpoint-triggered: refine ALL pending targets (not just current one)
          // This handles the case where user switched targets mid-dictation
          for (const targetId of context.refinementPendingForTargets) {
            // Find the target element by looking through transcription targets
            const targetElement = Object.values(context.transcriptionTargets).find(
              el => context.targetKey(el) === targetId
            );

            if (targetElement) {
              targetsToRefine.push(targetElement);
            } else {
              console.warn(`[DictationMachine] No element found for pending refinement target ${targetId}`);
              context.refinementPendingForTargets.delete(targetId);
            }
          }
        }

        if (targetsToRefine.length === 0) {
          console.debug("[DictationMachine] No targets to refine");
          return;
        }

        // Process each target
        for (const targetElement of targetsToRefine) {
          const targetId = context.targetKey(targetElement);
          const segments = context.audioSegmentsByTarget[targetId];

          if (!segments || segments.length === 0) {
            console.debug(`[DictationMachine] No audio segments to refine for target ${targetId}`);
            // Clear the pending flag even if no segments (cleanup)
            context.refinementPendingForTargets.delete(targetId);
            continue;
          }

          // O(n) OPTIMIZATION: Only refine UNREFINED segments (incremental refinement)
          // This avoids re-uploading already-refined audio, reducing upload from O(n²) to O(n)
          const unrefinedSegments = segments.filter(seg => !seg.refined);

          // A partial pass could erase words merged into a later live reply.
          // Skip it before encoding and leave any complete request in flight.
          if (!unrefinedSegments.length || unrefinedSegments.length !== context.unrefinedClipCountByTarget[targetId]) {
            context.refinementPendingForTargets.delete(targetId);
            continue;
          }

          // Skip refinement if only 1 unrefined segment AND no previous refined context
          // (no additional context for improvement)
          const hasPreviousRefinedContext = context.refinedTextByTarget[targetId] &&
                                            context.refinedTextByTarget[targetId].length > 0;
          if (unrefinedSegments.length === 1 && !hasPreviousRefinedContext) {
            console.debug(`[DictationMachine] Skipping refinement for target ${targetId} until more segments arrive (only 1 unrefined segment, no prior context)`);
            continue; // Keep buffering, don't clear
          }

          // Remove pending flag now that refinement is in-flight to avoid duplicate submissions
          context.refinementPendingForTargets.delete(targetId);

          // Get preceding refined text for initial_prompt context (last 500 chars)
          const precedingRefinedText = context.refinedTextByTarget[targetId] || "";
          const initialPrompt = precedingRefinedText.slice(-500);

          console.debug(
            `[DictationMachine] Starting incremental refinement for target ${targetId}: ` +
            `${unrefinedSegments.length} new segments (${segments.length} total), ` +
            `initial_prompt: ${initialPrompt.length} chars`
          );

          // Concatenate only UNREFINED audio segments (O(n) optimization)
          const totalDuration = unrefinedSegments.reduce((sum, seg) => sum + seg.duration, 0);
          const totalFrames = unrefinedSegments.reduce((sum, seg) => sum + seg.frames.length, 0);

          // Combine all unrefined frames into a single Float32Array
          const combinedFrames = new Float32Array(totalFrames);
          let offset = 0;
          for (const segment of unrefinedSegments) {
            combinedFrames.set(segment.frames, offset);
            offset += segment.frames.length;
          }

          // Convert combined frames to WAV blob
          const combinedBlob = convertToWavBlob(combinedFrames);

          console.debug(
            `[DictationMachine] Concatenated ${unrefinedSegments.length} unrefined segments: ${totalDuration}ms, ${totalFrames} frames, ${combinedBlob.size} bytes`
          );

          // For logging, treat the capture timestamp as the time we initiate refinement.
          // Refinement intentionally reuses the *current* timestamp so Telemetry treats the
          // Phase 2 upload as new work rather than flagging the earlier capture delay.
          const refinementStartTimestamp = Date.now();

          // Optionally persist the refinement chunk if keepSegments is enabled
          persistAudioSegment(combinedBlob, refinementStartTimestamp, totalDuration, "saypi-refinement");

          // Generate UUID for this refinement request (separate from Phase 1 sequence tracking)
          const requestId = crypto.randomUUID();

          // A second pass on the same field includes the pending clips.
          // Only the most recent request can apply that audio once.
          for (const [id, pending] of context.pendingRefinements) {
            if (pending.targetId === targetId) context.pendingRefinements.delete(id);
          }
          context.pendingRefinements.set(requestId, { targetId, targetElement, segments: unrefinedSegments });

          // Upload using bare-bones refinement function with initial_prompt for context
          uploadAudioForRefinement(
            combinedBlob,
            totalDuration,
            requestId,
            context.sessionId,
            3, // max retries
            initialPrompt // Pass preceding refined text as context
          ).then((transcriptionText) => {
            // The actor may have stopped or entered a new session. Resolve
            // against its current state, never the closure's old draft.
            if (self.getSnapshot().status === "active") {
              self.send({ type: "saypi:refinementReady", requestId, text: transcriptionText });
            }
          }).catch((error) => {
            console.error(`[DictationMachine] Refinement ${requestId} failed:`, error);
            // Clean up metadata on failure
            context.pendingRefinements.delete(requestId);
            // Note: We don't mark segments as refined on failure - they may be retried later
          });
        } // end for loop over targetsToRefine
      },
  },
  guards: {
      hasAudio: ({ event }: GuardArgs) => {
        if (event.type === "saypi:userStoppedSpeaking") {
          const speechEvent = event as DictationSpeechStoppedEvent;
          // A zero-size blob is not real audio — require blob.size > 0 so this
          // guard is the exact complement of hasNoAudio (#403). Otherwise a
          // zero-byte blob with duration > 0 satisfies both guards and hasAudio
          // (listed first) wins, uploading an empty segment.
          return (
            speechEvent.blob !== undefined &&
            speechEvent.blob.size > 0 &&
            speechEvent.duration > 0
          );
        }
        return false;
      },
      hasNoAudio: ({ event }: GuardArgs) => {
        if (event.type === "saypi:userStoppedSpeaking") {
          const speechEvent = event as DictationSpeechStoppedEvent;
          return (
            speechEvent.blob === undefined ||
            speechEvent.blob.size === 0 ||
            speechEvent.duration === 0
          );
        }
        return false;
      },
      refinementConditionsMet: ({ context }: GuardArgs) => {
        // Check if we have pending refinements and not currently transcribing
        return context.refinementPendingForTargets.size > 0 && !context.isTranscribing;
      },
      hasSegmentsForRefinement: ({ context, event }: GuardArgs) => {
        if (event.type !== "saypi:refineTranscription") {
          return false;
        }
        const targetElement =
          (event as DictationRefineTranscriptionEvent).targetElement ?? context.targetElement;
        if (!targetElement) {
          return false;
        }
        const targetId = context.targetKey(targetElement);
        const segments = context.audioSegmentsByTarget[targetId];
        return Array.isArray(segments) && segments.length > 0;
      },
  },
  delays: {
      refinementDelay: ({ context, event }: DelayArgs) => {
        // Only calculate delay for transcription events
        if (event.type !== "saypi:transcribed") {
          return 0;
        }

        const transcriptionEvent = event as DictationTranscribedEvent;

        // Use configured max delay for dictation endpoint detection
        const maxDelay = REFINEMENT_MAX_DELAY_MS;

        // Defaulting and clamping of pFinishedSpeaking/tempo live in calculateDelay
        // (absent score → maximum patience; absent tempo → neutral).
        const scheduledAt = Date.now();
        const timeElapsed = scheduledAt - context.timeLastTranscriptionReceived;
        const finalDelay = calculateDelay(
          context.timeLastTranscriptionReceived,
          transcriptionEvent.pFinishedSpeaking,
          transcriptionEvent.tempo,
          maxDelay
        );

        console.debug(
          "[DictationMachine] refinementDelay:",
          JSON.stringify({
            seq: transcriptionEvent.sequenceNumber,
            pFinished: transcriptionEvent.pFinishedSpeaking,
            tempo: transcriptionEvent.tempo,
            maxDelay,
            timeElapsed,
            finalDelay,
            scheduledAt
          })
        );

        return finalDelay;
      },
  },
}).createMachine({
    /** @xstate-layout N4IgpgJg5mDOIC5QQJYGMAuBDDKD2AdgMSxYCeADigrHLPgQlrPVAZANoAMAuoqBTz1chfiAAeiAIxcpAJgB0AdgAscuSoBs2gBwBOOQFYANCDLS5AX0unUmHAwUoIAGzAlyVGtgBOGACLo2CIE3HxIIILCDGKSCFIqUkoKOppKcgYqhnqaCabm8TqKeoYAzFIVpVlcsjrWtkEOhAqwvrgEUB6U1GhYLi4ASmBYEGRhYlEoIbGIhkr5iHJSmgqGZfIqXGVKFXP1IHbBjq1YfigdXV6teBSB9iHjEZPTEXEJSSlpGRrZuSoLCFKmkMCk2miM6SSaxUen2hyaBBabXOnVI3QQvX6ADEsCg3BBHgIhFMYq9pKU9MlUulMr88mZELlFFJDOD5BSuKUlJo6jYDo0QkjTu1OuIThgwAosAAzCU+AAUMhqXAAlER4YKTmcOoTIsSXqA3psqV9aTl6QUVCpkmCfiodDolFwlIY4QLHC4UK0wAQUZdqNdbu7CLrnqTDdI1CaaT9zf8GfEuBoFDy5EUWVI9HpylY+RqPV6Jb6OgofGA0HgfKgLmirhgbncjiHeBN9eGJJHnZ8Y1k4wCpFyuKt9FxNFzNKPcm77gXvcWoKXy5XqwuCHgMABlCjDADWftr1AArrQfFjzl6ABaQLe7lGhtuiMnxCnR769v79wxGUElUqjmoDnoo7Tk2iKenOKKLhWVaQWum7blge41p4R4njeiF3i2TwPgQMwIC6ijOpyOicjCSayP2A4gnoRRFJyqjaIYvINDOzTgUWkFltBK4KMeYA+OhSGoihCB8QJ9YUNuECCZh4REtEj4RggZSlAopRFEoTpMS6QJSP2chAgoNFplwlIGF+3IgQiCjsT6nFLjBJZiTJyHos5ElSS5UAcFIcl6gpuFPipakaVpjplLklGpKCtEslwOilL8ShWYKtnzgoFYEAAbvxIpSmgaCHgAtoeLgOK5XgYD4WAELAaA+CgABGnBYfJJKKR2+FVEZSQJako6lAZ8YFKoijWpSsiGFw9oJclebBmBhZ2SWmU5dqC5YAVxWleVwnolVNV1Q1zU4niLV+WGHVGly3ZvnSw2IHoagprRpSDfamk6K682sYtEErYQa15ZthUlWVIr+ggB21fVTWQAAokVFAYGMrX+e1gVKQkN3UndfYJv1L1plalLckYzH8r9NlLelq25ZBIPbeDfpisEkoynK8pTTUar5mxNOQXT635aDO0iveAV4WkAIGeoRm-uo2jLFRKWzhxAPZfTJbQ0dTX7iJOuw81BJo5dmOdYNKxMUx2hKFm1qGA9CBpEOX4TdkahqFIqv8-9C5C3lhvHfr+3VTDx1gKd+ISxjeGW8ONtpPbLpO3bOgxcT2RTWs00+396v+4DWsLkHesVdQpfG4jyOoxdOFx3IVtfakSdPSnAIOkO9pplU6hJJy3s-aBCj8T4lawAoleR7i+JEKzODs7K-Hyn+PPqgtI8+GPPgT1PUfna2ktPppMtbMUv4VDySUqHnm-bxPRXoPDW+VnP4qL5zq+quvVOj+PCiPzQM-beMcDSdUdP2SkqksxlBqDsTkSxeR8jXBAOAYg+bmzNnhAAtOoAEJRQTrFljCHIShUi32cG4Q+scnxZGSFmLMwIyjvhdKfdSCgtjxRKAOB0jtb5ahFNQsBcRBwKCGolWoStUgy2WKsDIXxHTAmzKUW+aUURCPbHERuAI3p6A4fIp6WxNLciqKogWJYuLLnUdhI+Sk7b9hqNA166QvoGTMX7KCViSxwS8hoq6j05gvRdAkcEtROSUTSGIwaOgkgGW5DoLI7iC6eMcguZyCEhJ+PNm8OQ8wEwVASS9bIuis7yE0Ek5ahdNbrSyXhVQAImKqSTJSXq1p1JzRYsPNRGsgYMy2mDXatTj4fGtglAyVRnR4IJi6UE0TEiGAHLIN6FTaZF2FpXaxbVhEWDkACMmGcEpZh2CZDplNh5-x3kMrGmkQS4zmPbJY8UAT2mgaOIwVFyg5lORgu+-894z0gFczqUgiiqTuXbJ6jydB7JBUZN5pl5DvIpj8i5D8n4vx8ECt4oLbr3MhTIaFCZcjUTeSCyEZNynWEsEAA */
    context: () => ({
      targetKey: createTargetKey(),
      transcriptions: {},
      transcriptionsByTarget: {},
      initialTextByTarget: {},
      lastWrittenByTarget: {},
      caretRangeByTarget: {},
      isTranscribing: false,
      userIsSpeaking: false,
      timeUserStoppedSpeaking: 0,
      timeUserStartedSpeaking: 0,
      timeLastTranscriptionReceived: 0,
      accumulatedText: "",
      transcriptionTargets: {},
      provisionalTranscriptionTarget: undefined,
      targetSwitchesDuringSpeech: undefined,
      speechStartTarget: undefined,
      audioSegmentsByTarget: {},
      unrefinedClipCountByTarget: {},
      refinementPendingForTargets: new Set<string>(),
      pendingRefinements: new Map(),
      refinedTextByTarget: {},
    }),
    id: "dictation",
    initial: "idle",
    states: {
      idle: {
        description: "Idle state, not listening. Ready to start dictation.",
        entry: [
          {
            type: "resetDictationState",
          },
        ],
        on: {
          "saypi:startDictation": {
            target: "starting",
            description: "Start dictation for the focused input field",
            actions: [
              assign({
                targetElement: ({ event }) =>
                  (event as DictationStartEvent).targetElement,
                accumulatedText: "",
                initialTextByTarget: ({ context, event }) => {
                  const startEvent = event as DictationStartEvent;
                  if (startEvent.targetElement) {
                    const targetId = context.targetKey(startEvent.targetElement);
                    return { ...context.initialTextByTarget, [targetId]: readInitialDraft(startEvent.targetElement) };
                  }
                  return context.initialTextByTarget;
                },
                caretRangeByTarget: ({ context, event }) => {
                  const startEvent = event as DictationStartEvent;
                  // Capture the caret/selection at dictation start so transcribed
                  // text is inserted there rather than appended at the end (#178).
                  if (startEvent.targetElement) {
                    const targetId = context.targetKey(startEvent.targetElement);
                    const caretRange = captureCaretRange(startEvent.targetElement);
                    const updated = { ...context.caretRangeByTarget };
                    if (caretRange) {
                      updated[targetId] = caretRange;
                    } else {
                      delete updated[targetId];
                    }
                    return updated;
                  }
                  return context.caretRangeByTarget;
                },
              }),
            ],
          },
        },
      },

      starting: {
        description: "Dictation is starting. Waiting for microphone to be acquired.",
        entry: [
          {
            type: "setupRecording",
          },
        ],
        on: {
          "saypi:callReady": {
            target: "listening.recording",
            actions: [
              {
                type: "startRecording",
              },
            ],
            description: "VAD microphone is ready. Start recording.",
          },
          "saypi:stopDictation": {
            target: "idle",
            actions: "stopRecording",
            description: "Dictation was cancelled before it started.",
          },
          "saypi:callFailed": {
            target: "errors.micError",
            actions: ["stopRecording", assign({ startupFailed: true })],
            description: "VAD microphone failed to start. Audio device not available.",
          },
        },
        after: {
          "10000": {
            target: "errors.micError",
            actions: ["stopRecording", assign({ startupFailed: true })],
            description: "Dictation failed to start after 10 seconds.",
          },
        },
      },

      listening: {
        description: "Actively listening for user input and transcribing speech.",
        entry: [
          {
            type: "acquireMicrophone",
          },
          assign({ 
            timeUserStoppedSpeaking: 0
          }),
        ],
        exit: [
          {
            type: "clearTranscriptsAction",
          },
          {
            type: "clearPendingTranscriptionsAction",
          },
        ],
        states: {
          recording: {
            description: "Microphone is on and VAD is actively listening for user speech.",
            initial: "notSpeaking",
            states: {
              notSpeaking: {
                description: "Microphone is recording but no speech is detected.",
                on: {
                  "saypi:userFinishedSpeaking": {
                    target: "#dictation.idle",
                    actions: "stopRecording",
                  },
                  "saypi:userSpeaking": {
                    target: "userSpeaking",
                  },
                },
              },
              userSpeaking: {
                description: "User is speaking and being recorded by the microphone.",
                entry: [
                  // Retire any previous draft before marking this speech's owner.
                  "recordProvisionalTranscriptionTarget",
                  assign({
                    userIsSpeaking: true,
                    timeUserStoppedSpeaking: 0,
                    timeUserStartedSpeaking: () => Date.now(),
                    speechStartTarget: ({ context }) => context.targetElement,
                  }),
                ],
                exit: [
                  assign({ userIsSpeaking: false }),
                ],
                on: {
                  "saypi:switchTarget": {
                    actions: [
                      "switchTargetElement",
                      "recordTargetSwitchDuringSpeech",
                    ],
                    description: "Record target switch timing during speech and switch target",
                  },
                  "saypi:userStoppedSpeaking": [
                    {
                      target: [
                        "notSpeaking",
                        "#dictation.listening.converting.transcribing",
                      ],
                      guard: "hasAudio",
                      actions: [
                        assign({
                          timeUserStoppedSpeaking: () => new Date().getTime(),
                        }),
                        {
                          type: "handleAudioStopped",
                        },
                      ],
                    },
                    {
                      target: "notSpeaking",
                      guard: "hasNoAudio",
                      actions: [
                        {
                          type: "discardProvisionalTranscriptionTarget",
                        },
                        {
                          type: "clearTargetSwitchInfo",
                        },
                      ],
                    },
                  ],
                },
              },
            },
            on: {
              "saypi:stopDictation": {
                target: "#dictation.idle",
                actions: [
                  {
                    type: "stopRecording",
                  },
                  {
                    type: "finalizeDictation",
                  },
                ],
                description: "Stop dictation and return to idle state.",
              },
            },
          },

          converting: {
            initial: "ready",
            states: {
              ready: {
                description: "Ready to process transcriptions, but no timeout yet.",
                on: {
                  "saypi:transcribed": {
                    target: "accumulating",
                    actions: {
                      type: "handleTranscriptionResponse",
                    },
                    description: "First transcription received. Start accumulating.",
                  },
                  "saypi:transcribeFailed": {
                    target: "#dictation.errors.transcribeFailed",
                    description: "Error response from the /transcribe API",
                  },
                  "saypi:transcribedEmpty": {
                    target: "#dictation.errors.micError",
                    description: "Empty response from the /transcribe API",
                  },
                },
              },
              accumulating: {
                description: "Accumulating transcriptions and streaming to target field.",
                after: {
                  refinementDelay: {
                    target: "refining",
                    guard: "refinementConditionsMet",
                    description: "Trigger refinement after endpoint (EOS) detected",
                  },
                },
                on: {
                  "saypi:transcribed": {
                    target: "accumulating",
                    actions: {
                      type: "handleTranscriptionResponse",
                    },
                    description: "Additional transcriptions received.",
                  },
                  "saypi:refineTranscription": {
                    target: "refining",
                    guard: "hasSegmentsForRefinement",
                    description: "Explicit refinement request (e.g., from field blur)",
                  },
                  "saypi:transcribeFailed": {
                    target: "#dictation.errors.transcribeFailed",
                    description: "Error response from the /transcribe API",
                  },
                  "saypi:transcribedEmpty": {
                    target: "#dictation.errors.micError",
                    description: "Empty response from the /transcribe API",
                  },
                },
              },
              refining: {
                description: "Phase 2 refinement: re-transcribing with full audio context",
                entry: [
                  {
                    type: "performContextualRefinement",
                  },
                ],
                on: {
                  "saypi:transcribed": {
                    target: "accumulating",
                    actions: {
                      type: "handleTranscriptionResponse",
                    },
                    description: "Refinement transcription received.",
                  },
                  "saypi:transcribeFailed": {
                    target: "accumulating",
                    description: "Refinement failed, continue with Phase 1 text",
                  },
                },
              },
              transcribing: {
                description: "Transcribing audio to text.",
                entry: [
                  assign({ isTranscribing: true }),
                ],
                exit: [
                  assign({ isTranscribing: false }),
                ],
                on: {
                  "saypi:transcribed": {
                    target: "accumulating",
                    actions: {
                      type: "handleTranscriptionResponse",
                    },
                    description: "Successfully transcribed user audio to text.",
                  },
                  "saypi:transcribeFailed": {
                    target: "ready",
                    description: "Transcription failed, return to ready state",
                  },
                  "saypi:transcribedEmpty": {
                    target: "ready",
                    description: "Empty transcription, return to ready state",
                  },
                },
              },
            },
          },
        },
        on: {
          "saypi:refinementReady": {
            actions: ({ context, self, event }) =>
              handleRefinementComplete(context, self, event.requestId, event.text),
          },
          "saypi:stopDictation": {
            target: "idle",
            actions: [
              {
                type: "stopRecording",
              },
              {
                type: "finalizeDictation",
              },
            ],
            description: "Stop dictation manually.",
          },
        },
        type: "parallel",
      },

      errors: {
        description: "Error states for dictation failures.",
        on: {
          "saypi:stopDictation": { target: "#dictation.idle", actions: "stopRecording" },
        },
        // v5 requires an explicit initial for compound states. The machine only
        // ever targets errors.micError / errors.transcribeFailed directly, so this
        // default is never reached in practice and is behavior-neutral.
        initial: "transcribeFailed",
        states: {
          transcribeFailed: {
            description: "The /transcribe API responded with an error.",
            after: {
              "3000": {
                target: "#dictation.listening.recording.notSpeaking",
                description: "Return to listening after showing error briefly.",
              },
            },
          },
          micError: {
            description: "Microphone error or no audio input detected",
            after: {
              "3000": [
                // A failed pickup already released the device. Retry only
                // on a new user activation, never from the error timer.
                { guard: ({ context }) => !!context.startupFailed, target: "#dictation.idle" },
                { target: "#dictation.listening.recording.notSpeaking" },
              ],
            },
          },
        },
      },
    },
    on: {
      "saypi:session:assigned": {
        actions: assign({
          sessionId: ({ event }) =>
            (event as DictationSessionAssignedEvent).session_id,
        }),
      },
      "saypi:switchTarget": {
        actions: "switchTargetElement",
      },
      // At capacity, release the current mic instead of continuing to record
      // words the field cannot accept. A late reply must not stop another field.
      "saypi:limitReached": [
        {
          guard: ({ context, event }) => event.targetElement === context.targetElement,
          target: "#dictation.idle",
          actions: "stopRecording",
        },
        { actions: ({ context, event }) => retireTarget(context, event.targetElement) },
      ],
      // Treat a changed draft like a manual edit. A stale result for a
      // previous field must leave the current recording alone.
      "saypi:staleDraft": [
        {
          guard: ({ context, event }) => event.targetElement === context.targetElement,
          target: "#dictation.idle",
          actions: "handleManualEdit",
        },
        { actions: ({ context, event }) => retireTarget(context, event.targetElement) },
      ],
      "saypi:retireTarget": {
        actions: ({ context, event }) => retireTarget(context, event.targetElement),
      },
      "saypi:manualEdit": {
        target: "#dictation.idle",
        actions: "handleManualEdit",
        description: "Manual edit detected - terminate dictation for predictable behavior"
      },
    },
});


// Older callers also pass the field here. Each actor receives its own target
// through startDictation, so there is no shared mutable "last field".
export function createDictationMachine(_targetElement?: HTMLElement) {
  return machine;
}

export { machine as DictationMachine };
