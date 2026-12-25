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
- **The microphone is open only in the machine's `capturing` state.** Escape, clicking or tabbing elsewhere, moving into an embedded frame, hiding or leaving the page, a call starting, or the page deleting our panel all end it. So does 15 seconds without speech.
- **Asking for the microphone hides the page.** Chrome and Edge record in our own offscreen page, so the first time they ask in a tab of ours. An edit that is still `starting` survives that, and listens once the page is back in front. If the page stays hidden for 5 seconds after the microphone opens, we close it. When the microphone is blocked the worker says so, and the panel starts with the quick edits. The tab about it only opens if the user presses **Try again**.
- **Cancelling drops a late answer.** The one exception is the moment of writing (`applying`, `undoing`), which finishes so that Undo is never lost.
- **Only the user can start it.** The command and the menu are browser features, and the content script ignores messages from anything but the worker. The panel's buttons only accept trusted clicks. Never add a DOM event or `postMessage` that starts an edit.
- **The page can read the panel.** Never render the text, the instruction or the result in it. Don't log them either.
- **Never take the keyboard.** Most editors must have the focus and the selection to be edited. We borrow them only from our own panel or from nothing at all, give them back afterwards, and drop real key presses for the tenth of a second in between. If the user is in another field, offer a copy.
- **"Done" means the text changed.** If the server returns the same text, write nothing, which keeps links and bold, and say that nothing needed changing.
- **Passwords, payment details, sign-in codes and code editors are refused** before their text is read. The menu item is also hidden there, but there is one menu for every tab and the browser may already have drawn it, so don't rely on it. We go by the field's type, `autocomplete`, name, id and visible label. Labels are only understood in English.
- **Text goes to our server** only once an instruction is given, by voice or by a button.

## Rich editors

Undo first asks the editor for its own history with a `historyUndo` event, which also brings back bold text and links. Never use the browser's undo on an editor with its own copy of the text: in ProseMirror (Claude, ChatGPT) it scrambles the document. Lexical, Slate, Draft.js and CKEditor 5 get one paste event, because typing doesn't reach them, or loses their paragraphs. Draft.js and CKEditor only undo from the keyboard, so we send them Ctrl+Z or Cmd+Z. An editor may format the result itself, as Tiptap does with `**bold**`. That counts as a change we didn't make, so we undo it and offer a copy.

A selection holding an image, table or widget is never replaced. Text in embedded frames can't be reached, and neither can Escape while the user is in one. In Trix, Undo of several paragraphs doesn't match the original, so it offers a copy of it.

## Known limits

- Starting an edit ends a call or dictation in another tab, because there is one microphone for the whole browser. Dictation does the same (#320).
- If dictation starts in the page while the server is working, the result is offered to copy.

## Checking it

`npx vitest run test/voice-edit test/state-machines/VoiceEditMachine.spec.ts`, and `npm run e2e:build` then `npm run test:e2e -- voice-edit.e2e.ts`. Headless Chrome can't press a browser shortcut or open a context menu, so the spec raises those events in the worker. Before a release, press the real keys, answer the microphone question once, and edit and undo in the Claude and ChatGPT composers and in Gmail. JSDOM has no paste event or editors, so try any change to `selection.ts` in real ones.
