# Universal Dictation MVP Implementation Summary

## Overview

This implementation provides a functional MVP of universal dictation for Say, Pi that allows users to dictate text into any input field on the web (except pi.ai and claude.ai which have their own voice features).

## Files Created/Modified

### New Files
1. **`src/state-machines/DictationMachine.ts`** - Simplified state machine for dictation-only workflow
2. **`src/UniversalDictationModule.ts`** - Main module that handles UI injection and dictation management
3. **`test/fixtures/test-dictation.html`** - Test form for verifying functionality
4. **`doc/UNIVERSAL_DICTATION_SUMMARY.md`** - This summary document

### Modified Files
1. **`src/saypi.index.js`** - Added universal dictation module initialization

## Architecture

### DictationMachine (State Machine)
- **States**: `idle` → `starting` → `listening` → `idle`
- **Substates**: `recording` (userSpeaking/notSpeaking) and `converting` (transcribing/accumulating)
- **Key Features**:
  - Reuses existing STT infrastructure (VAD, audio encoding, transcription API)
  - Real-time text streaming to target input field
  - 5-second auto-timeout when user stops speaking
  - Proper error handling for mic/transcription failures

### UniversalDictationModule (UI Management)
- **DOM Observation**: Uses MutationObserver to find input fields dynamically
- **Button Injection**: Creates floating microphone buttons positioned relative to input fields
- **Target Support**: 
  - `input[type="text|email|search|url|tel"]`
  - `textarea`
  - `[contenteditable="true"]`
- **Event Handling**: Focus/blur to show/hide buttons, click to toggle dictation

### Dictating into formatted drafts

A blank paragraph between two lines can contain a placeholder `<br>`. Say, Pi replaces that break with the first phrase and updates the same text node as more speech arrives. It counts line breaks when locating the caret, so the surrounding links, images and paragraphs stay in place. If the editor replaces or locks the selected content before the reply arrives, dictation leaves the draft alone.

When a chat app clears a sent message, the next speech turn starts a fresh draft. A delayed reply for the previous message cannot refill the cleared paragraph.

## Key Features Implemented

### ✅ Core Requirements Met
1. **Works on most input/textarea fields** - Supports standard HTML inputs and contenteditable
2. **Leverages existing STT functionality** - Reuses VAD, audio processing, and transcription APIs
3. **Adds dictation button to editable fields** - Green microphone button appears on focus
4. **Streams transcribed text in real-time** - Text appears as you speak
5. **No autosubmit** - Only fills the field, doesn't submit forms
6. **Proper conversation lifecycle**:
   - Starts when button is clicked
   - Ends when button clicked again, 5-second timeout, or page loses focus
   - Doesn't interfere between form fields

### ✅ Technical Implementation
1. **Reuses Existing Infrastructure**:
   - VAD system (`OffscreenVADClient`/`OnscreenVADClient`)
   - Audio processing (`convertToWavBlob`, offscreen documents)
   - Transcription API (`uploadAudioWithRetry`)
   - Event system (`EventBus`)
   - Error handling (`TranscriptionErrorManager`)

2. **Simplified State Machine**:
   - Based on `ConversationMachine` but much simpler
   - Removes conversation-specific logic (merging, response analysis, submission delays)
   - Focuses only on dictation workflow

3. **Universal UI Injection**:
   - DOM observation pattern from existing chatbot modules
   - Absolute positioning for button placement
   - Responsive design that updates on scroll/resize
   - Cleanup on element removal

## Usage

### For Users
1. Install Say, Pi extension
2. Navigate to any website with input fields
3. Focus on an input field
4. Click the green microphone button that appears
5. Speak naturally
6. Click the red stop button or pause to finish

### For Developers
```typescript
// The module auto-initializes via saypi.index.js
const dictation = UniversalDictationModule.getInstance();

// Check if dictation is active
dictation.isDictationActive(); // boolean

// Get current target element
dictation.getCurrentTarget(); // HTMLElement | null
```

## Testing

Use `test/fixtures/test-dictation.html` to verify:
1. Button injection on various input types
2. Focus/blur behavior
3. Real-time transcription streaming
4. State transitions (idle ↔ recording)
5. Error handling (mic permission, API failures)

## Next Steps (Post-MVP)

### Phase 2 Enhancements (from PRD)
1. **Keyboard Shortcut**: Add Cmd/Ctrl+Space activation
2. **Rich Text Support**: Better contenteditable handling for Gmail, Google Docs
3. **Framework Support**: React/Vue virtual DOM compatibility
4. **Context Menu**: Right-click "Start dictation with Say, Pi"
5. **Better Positioning**: Floating icon inside input fields instead of absolute positioning

### Technical Improvements
1. **Performance**: Lazy loading for pages without input fields
2. **Accessibility**: Better ARIA labels and keyboard navigation
3. **Visual Polish**: Animations, better styling, theming
4. **Analytics**: Usage tracking and performance metrics
5. **Settings**: User preferences for timeout, shortcut key, etc.

## When a phrase won't fit

A site can limit how much a person can type in a field. Setting the value
directly bypasses that limit. Check the result of the entire edit, including
spaces, text on both sides of the selection and native line break handling.

If it won't fit, keep the draft and selection, stop listening in that field
and offer **Copy full phrase**. Copy requires a user action. A failed copy
leaves the phrase available for another try. The notice holds the words in
memory and keeps them out of the web page's markup. Dismiss, a successful
copy or leaving the page clears them. A new offer for the same field replaces
the previous one.

A late reply for an earlier field must leave a new recording alone. If only
a correction is too long, keep the accepted words and let dictation continue.

## Remembering a corrected word

The personal dictionary lives in `src/dictionary/`. `store.ts` keeps the list
in local extension storage and adds the `vocabulary` field to every
`/transcribe` upload. Each form builder has to call `appendVocabulary`.

For two minutes after dictation writes to a field, `correctionWatcher.ts`
compares the draft before and after the user edits it. If one dictated word
became a similar-sounding name or an unusual word, it offers to remember it.
The rules live in pure modules: `corrections.ts` (what counts),
`sensitiveField.ts` and `privateWording.ts` (where not to look) and `suggestionPolicy.ts` (how often).
When in doubt, stay silent: a wrong offer costs more than a missed one.
No word list can name every payment or sign-in field, so a one-line box must
also show that it is for writing, such as a subject or a search. Add private
wording to `privateWording.ts` when you add a locale.

Nothing about the draft or the correction may be stored, sent or logged. The
word is saved only when the user accepts, and page-generated clicks don't
count. Chatbot pages don't show the offer because they use the call button
instead of universal dictation. They still send the dictionary.

## Integration Notes

The implementation follows Say, Pi's existing patterns:
- **Singleton pattern** for module management
- **Event-driven architecture** using EventBus
- **State machine pattern** using XState
- **DOM observation** with cleanup on element removal
- **Progressive enhancement** with graceful degradation

The code is designed to be maintainable and extensible, allowing for easy addition of new features while reusing the robust existing infrastructure for audio processing and speech recognition.