# Focus on Pi, Claude and ChatGPT

Open **Focus** from Pi’s sidebar or the Focus icon in the Claude or ChatGPT composer. On Claude and ChatGPT the conversation fills the tab. Opening Focus leaves your draft in place, keeps your send preference and waits for you to start the call. If you’re already talking, you can switch views mid-sentence.

![ChatGPT in graphite and silver above Claude in terracotta and apricot. The light views are ready to start. The dark views show an active call.](host-focus.png)

The tilted handset starts a call. Look for an outline in terracotta or apricot on Claude, graphite or pearl on ChatGPT, and a green button on Pi. The button grows when you open Focus, but the action stays the same.

A horizontal handset on red ends the call in either view. As you speak, a thin ring around it shows transcription progress. You can still hang up while the assistant replies. On Pi, hanging up stops the current spoken reply, even if it is still buffering.

![Start and end controls beside the prompt and in Focus on Pi, Claude and ChatGPT in light and dark themes.](call-controls.png)

The ribbon opens as you speak and gathers while the assistant thinks. A line below it tells you whose turn it is, even with reduced motion. The sun or moon changes the Focus theme without changing the chat page. Until you pick a theme, Focus follows your system colours.

Use **×** or press **Escape** twice to return to the conversation. The call stays on. Use the handset to hang up. With manual sending, leave Focus to review and send the draft. Changing conversations ends the old call on Pi, Claude and ChatGPT. The first message in a new chat can still get a thread URL without interrupting the call.

## Screen lock

On a phone, tap the padlock to keep accidental touches from ending a call. Hold Unlock until the screen opens, or use Enter or Space with a keyboard. A screen reader can still announce whose turn it is while the handset, theme switch and Exit button are unavailable.

## Claude

In a conversation, look for Focus beside the handset under the Reply box. On smaller screens the controls wrap so you can still read and open Claude’s disclaimer.

![Claude’s Reply toolbar with the disclaimer on the left and model, permission, voice, handset and Focus controls on the right.](claude-reply.png)

## Pi

Pi keeps its full-screen view, the mint and gold ribbon and its existing hands-free behaviour.

| Night | Day |
| --- | --- |
| ![Pi at night](focus-dark.jpg) | ![Pi by day](focus-light.jpg) |

## At high zoom

In a short window, Focus scales the ribbon down to keep the status and call controls in view. The optional speech indicator sits beside the handset. Locking the screen hides the indicator until you unlock it.

![ChatGPT in Focus at 400% zoom with the listening status above the handset and the speech indicator to the right.](zoom.png)

## Where the pulse comes from

The microphone path samples a level from frames the speech detector is already processing. Focus never requests its own microphone. Chrome sends a number over the existing extension channel to the tab that owns the call. Firefox reads the level in the same document. See [the VAD lifecycle](../../src/vad/README.md) for what happens if a tab disappears.

During native Pi speech, a browser with `captureStream` can analyse a local copy of Pi's voice audio. Nothing is connected back to the speakers. Pauses can be silent even while the player is still running. On Claude and ChatGPT, and whenever Pi audio samples are unavailable, the ribbon gently swells for the duration of the reply. A hidden tab, reduced motion or leaving Focus stops sampling and drawing continuous frames.

## Checking it locally

After the [development build](../../e2e/README.md), run `npm run test:e2e -- specs/host-focus.e2e specs/pi-focus.e2e specs/pi-call-button.e2e specs/call-ribbon.e2e specs/chatgpt-signed-in-composer.e2e`. These checks use local pages, a recorded audio fixture and the real speech detector. They cover keyboard controls, call continuity, draft protection, screen lock, ChatGPT’s Read Aloud menu and Claude’s offscreen playback in Chromium. Firefox supports voice input on Claude, with the same playback limits as the standard view. All screenshots here use test conversations.
