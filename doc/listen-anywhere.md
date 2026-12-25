# Listen anywhere

Select text on any website and choose **Listen with Say, Pi** from the context menu, or press the shortcut. A small player reads it aloud, with Pause, Stop, progress and speed. With nothing selected, the shortcut offers to read the page's main text and says how long that takes before anything is spent.

The `listen` command suggests Alt+Shift+L, or Control+Shift+L on a Mac. **More options** in Settings shows the keys the browser really assigned, and has the choice of voice. The Safari pilot has neither the command nor the feature, because it has no player outside the page.

## How it fits together

| Part | Job |
| --- | --- |
| `src/svc/listenCommand.ts` | In the worker: registers the command and menu item, and tells the page's content script |
| `src/listen/listen.ts` | Checks sign-in, finds the text, then runs the machine with the server, the audio and the player |
| `src/listen/readableText.ts` | The selection or the article, cleaned for speech |
| `src/listen/segments.ts` | Cuts it into parts and applies the cap |
| `src/state-machines/ListenMachine.ts` | The order of events, and what cancels what |
| `src/listen/speech.ts` | The existing `POST`, `PUT` and `GET /speak/{id}/stream`, one stream per part |
| `src/listen/micWatch.ts` | Hears from the worker whether a microphone is open in any tab |
| `src/listen/ListenPlayer.tsx` | The player |

Audio plays through [`playSpeechUrl`](../src/audio/playSpeechUrl.ts): the offscreen document in Chrome and Edge, the background page in Firefox. The page's security policy doesn't apply there. There is one such player for the whole browser, shared with replies in chats. Whoever starts last has it, and the listen that lost it shows Play again.

## Rules to keep

- **Fetching the audio is what costs.** `POST` only holds the price of a part. A part is about 40 seconds (`SEGMENT_LENGTH`), and we fetch the next one when the last has ended. We `POST` it about 12 seconds early so that there is little gap. Stopping early costs the part being heard at most. The next part may be held, but not spent, until the server lets go of it, which takes about an hour.
- **One listen is at most 12,000 characters** (`MAX_LISTEN_TEXT`), about 13 minutes. The player says so before and while it reads.
- **Never use an HD voice unasked.** They cost about 20 times as much. `pickListenVoice` takes the server's recommended everyday voice, then any everyday voice, and otherwise says that Settings has HD voices to choose from. The server's overall recommendation can be HD, and so can the price of a voice on the shelf for its language, so go by the price (`hasHdPrice`).
- **Never talk over a microphone.** `running` is the only state that plays, and it watches for one. A call, dictation or voice edit in any tab pauses the listen. It only carries on when the user presses Play.
- **Keep the player alive while someone listens.** Chrome stops our worker after half a minute with nothing to do, so the worker can't know from memory who is listening. It asks the offscreen document (`PLAYBACK_OWNER_REQUEST`) before closing it. If the player has gone anyway, a page that asks to resume is told `AUDIO_LOST` and gets that part again.
- **Stay within reach.** A modal dialog or a full screen makes the rest of the page unusable, so the player moves into whichever is open (`follow` in `panelHost.ts`), and out again when it closes.
- **Only the user can start or pay for it.** The content script ignores messages from anything but the worker, and the player's buttons only accept trusted clicks.
- **The page can read the player.** Never render the text in it, and don't log it.
- **Leave the page alone.** Escape closes the player only while the focus is inside it. The mouse never moves the focus or the selection.

## What is read

Code blocks, navigation, lists of links, buttons and fields, media, footnote markers and anything hidden are left out. Someone who selects only code or only a menu still hears it. A web address is shortened to its site's name. Passwords, payment details and sign-in codes are never read, by the same check as [voice edit](voice-edit.md).

The offer needs a real article: with less than 250 characters of running text, we say that there is nothing to read. `test/listen/readableText.spec.ts` lists the cases.

## Known limits

- Text in embedded frames is read from the menu but not with the shortcut, because no content script runs in them.
- PDFs, the browser's own pages and the extension stores have no content script, so nothing happens there.
- There is a short pause between parts while the next one is synthesised.
- The length is a guess until the first part has loaded, and is corrected as it goes.
- After Stop, after another tab takes the player, or on a retry when the sound broke off, a part that was cut short is synthesised and paid for again. With an HD voice, that is up to 40 seconds at the higher price. Shorter parts would cost less but pause more often.
- In a dialog that belongs to a web component, the player works but loses its looks, because our styles don't reach inside. In a dialog inside a closed one, we can't reach it.
- When a bare video fills the screen, with no page around it, the player can't be reached until the full screen ends.
- The voices speak many languages, but we don't check that the chosen one speaks the page's.
