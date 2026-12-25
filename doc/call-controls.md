# Call shortcut, microphone badge and forgotten calls

## Shortcut

`toggle-call` starts or ends a call from any tab. Suggested keys are Alt+Shift+M, Control+Shift+M on a Mac, or Alt+Shift+H on ChromeOS, where Alt+Shift+M opens Files. A browser leaves the command unassigned if something else holds the keys, and people can change them, so always show what `commands.getAll()` reports. **More options** in Settings does this and links to the browser's own page for changing it.

| State of the open chats | What a press does |
| --- | --- |
| Any call is live, in any tab | Hangs up, wherever you are, and starts nothing |

Otherwise it goes by the chat in front, or else the most recently used that has somewhere to talk:

| That chat | What a press does |
| --- | --- |
| Ready | Starts a call |
| Needs its page showing (Firefox, or a page nobody has clicked in yet) | Brings it forward, then starts |
| Has an unsent draft, a locked screen or a reply playing | Brings it forward and leaves it alone |
| Put to sleep by the browser (`frozen`), or slow to answer | Brings it forward, which wakes it, then starts. If it still doesn't answer, says what to press once it does |
| Loading, or unloaded by the browser (`discarded`) | Brings it forward and says what to press once it is ready |
| There is none, or none with a composer | Opens the assistant last used for a call and says what to press |

It never passes over a slow chat for a ready one, because the call would start where nobody is looking.

Hanging up doesn't depend on the page. An open microphone port (see [below](#microphone-badge)) marks its chat as in a call even if the page can't answer. The page is asked first. If it hasn't replied within 750 ms, the worker has the offscreen document close the microphone, and the page ends its call when it comes round. In Firefox the page holds the microphone itself, so nothing else can close it, and the shortcut brings that tab forward instead.

The handset only trusts real clicks (#865), so the shortcut doesn't click it. The browser raises the command in the worker, which messages the content script in the page's isolated world, which sends the same `saypi:call` event as the handset. Draft and permission checks still apply. A page's own scripts can't reach any step. Keep it that way: never accept a command from a runtime message, a DOM event or `postMessage`.

### Adding a command

1. Add the name to `CommandName` in `src/commands/contract.ts`.
2. Declare it under `commands` in `wxt.config.ts` with a description in every locale. This file needs founder approval. MV3 allows four suggested keys in total; a command can also ship without one.
3. Register it with `router.on(name, tab => …)`, in `src/svc/callControls.ts` or a module installed next to it, as `src/svc/voiceEditCommand.ts` is. Registration has to happen while the worker's script is first evaluated, because the key press may be what starts the worker. The handler receives the tab in front.

The other commands are [Edit with your voice](voice-edit.md) and [Listen anywhere](listen-anywhere.md).

`router.ts` drops repeats while a handler runs and logs failures.

## Microphone badge

The toolbar button shows a red dot while Say, Pi has a microphone open, for a call or for dictation. That includes the assistant's turn, when the device stays open. The tooltip names the assistant or site, except in a private window.

Whoever opens the device holds a `saypi-mic-open` port: the offscreen document on Chrome and Edge, the page elsewhere. The badge is lit while any port is open, so closing a tab, leaving a page or a crash clears it with no message. Nothing is stored. A new worker starts with a clear badge. If the worker stops during a call, the offscreen document releases the microphone (see [call recovery](call-recovery/README.md)) and wakes a new worker to clear the badge the old one left. A page that still has its microphone reconnects within a second.

The Safari pilot has no shortcut, badge or forgotten-call guard yet.

Do not derive the badge from conversation state or `DICTATION_STATE_CHANGED`. Both can disagree with the device.

## Forgotten calls

A call ends after ten minutes without words from either side, including when a reply stalls part-way. The notice says why and offers **Resume call**. Sound that produces no transcript doesn't count, so a fan or a television without recognisable speech can't hold a call open. Speech the server recognises does. A failed upload counts as someone talking. The guard never acts while someone is speaking or while a transcript is due. The assistant's turn counts only while something is happening in it: new text, tool use, or speech starting, resuming or stopping. A voice reading aloud gives no sign of life in between, so it gets thirty minutes (`LONGEST_ANSWER_MS`). It compares clock times, so a laptop that slept past the limit releases its microphone soon after waking. The limit is `FORGOTTEN_CALL_MS` in `src/commands/forgottenCall.ts`.

## Checking it

`npm run e2e:build`, then `npm run test:e2e -- call-shortcut.e2e.ts`. Headless Chrome can't press a browser shortcut, so the test raises the browser's event in the worker. Before a release, press the real keys in Chrome, Edge and Firefox on Windows, Mac and Linux.
