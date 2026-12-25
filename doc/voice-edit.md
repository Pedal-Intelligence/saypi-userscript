# Edit with your voice

Select text in any text box, press the shortcut or choose **Edit with your voice** from the context menu, and say what to change. The selection is replaced, with Undo. **Shorter**, **Friendlier** and **Fix grammar** do the same without speaking.

The `edit-selection` command suggests Alt+Shift+E, or Control+Shift+E on a Mac. **More options** in Settings shows the keys the browser really assigned. The Safari pilot has neither the command nor the feature.

## How it fits together

| Part | Job |
| --- | --- |
| `src/svc/voiceEditCommand.ts` | In the worker: registers the command and menu item, and tells the page's content script |
| `src/voice-edit/voiceEdit.ts` | Checks the selection, sign-in and calls, then runs the machine with the microphone, server and panel |
| `src/state-machines/VoiceEditMachine.ts` | The order of events, and what cancels what |
| `src/voice-edit/selection.ts` | Reads the selection, and is the only code that changes it |
| `src/voice-edit/sensitiveField.ts` | Fields we never read |
| `src/voice-edit/editApi.ts` | `POST /edit` through the worker's request proxy |
| `src/voice-edit/VoiceEditPanel.tsx` | The panel |

Recording and transcription are the ones dictation and calls use. There is one microphone per page, so an edit ends dictation first, and a chat page only allows one between calls. Otherwise the instruction could be sent to the assistant as a message. For the same reason the clip goes through `transcribePrivately`, which returns the words to voice edit alone. The usual upload announces them to every listener, so an instruction cancelled late could have landed in the next call.

## Rules to keep

- **Never overwrite.** `replace` and `undo` write only if the whole field still reads exactly as it did. Otherwise the panel offers a copy.
- **The microphone is open only in the machine's `capturing` state.** Escape, clicking or tabbing elsewhere, hiding or leaving the page, a call starting, or the page deleting our panel all end it. So does 15 seconds without speech.
- **Cancelling drops a late answer.** The one exception is the moment of writing (`applying`, `undoing`), which finishes so that Undo is never lost.
- **Only the user can start it.** The command and the menu are browser features, and the content script ignores messages from anything but the worker. The panel's buttons only accept trusted clicks. Never add a DOM event or `postMessage` that starts an edit.
- **The page can read the panel.** Never render the text, the instruction or the result in it. Don't log them either.
- **Passwords, payment details, sign-in codes and code editors are refused** before their text is read. The menu item is also hidden there, but the browser may already have drawn the menu, so don't rely on it.
- **Text goes to our server** only once an instruction is given, by voice or by a button.

## Rich editors

Undo first asks the editor for its own history with a `historyUndo` event, which also brings back bold text and links. Never use the browser's undo on an editor with its own copy of the text: in ProseMirror (Claude, ChatGPT) it scrambles the document. Lexical and Slate get one `insertFromPaste` event, because the browser's typing command doesn't reach them.

A selection holding an image, table or widget is never replaced. Text in embedded frames can't be reached.

## Checking it

`npx vitest run test/voice-edit test/state-machines/VoiceEditMachine.spec.ts`, and `npm run e2e:build` then `npm run test:e2e -- voice-edit.e2e.ts`. Headless Chrome can't press a browser shortcut or open a context menu, so the spec raises those events in the worker. Before a release, press the real keys, and edit and undo in the Claude and ChatGPT composers and in Gmail.
