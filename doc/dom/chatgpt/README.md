# ChatGPT DOM Reference Files

This directory contains example HTML snippets extracted from chatgpt.com, used as reference samples when writing algorithms that interact with the ChatGPT user interface.

## Purpose

These HTML files serve as:
- **Reference documentation** for ChatGPT's DOM structure
- **Test fixtures** for developing UI interaction algorithms
- **Historical snapshots** of ChatGPT's interface evolution
- **Development aids** for writing robust selectors and interaction code

## File Descriptions

- `action-bar-with-more-actions.html` - Action bar with ellipsis menu containing additional actions
- `agent-turn-article.html` - Complete assistant message turn container
- `assistant-turn-article-maintenance-message.html` - Assistant turn with maintenance/system message
- `assistant-turn-article.html` - Standard assistant message turn
- `chatgpt-dom-analysis.md` - Analysis and documentation of ChatGPT's DOM patterns
- `chatgpt-genesis.html` - Initial/empty ChatGPT conversation state
- `chatgpt-with-messages.html` - Full conversation with multiple messages
- `chatgpt.html` - Main ChatGPT page structure
- `more-actions-menu-radix-popper.html` - Dropdown menu structure (Radix UI)
- `more-actions.html` - More actions menu content
- `read-aloud-button.html` - Native read-aloud button element
- `user-message-bubble.html` - User message container structure

## Checking the call button with speech status enabled

The composer puts Hang Up near the bottom right. The optional speech status
panel sits below the header so its close button cannot intercept a hangup
click. With the panel visible, click the centre of Hang Up at 360, 768 and
1050 pixels wide. Verify that the call ends, the next call can start before
the panel fades and the panel can still be dismissed separately (#784).

## Detecting replies in Temporary Chat

On 15 December 2026 a single virtualised row held both speakers. The row
can appear with only a question, and ChatGPT may mark it complete while it
is still writing. Watch the conversation list from the first empty state.
Wait for all three signals before reading an answer. Its body must contain
text, its row must say complete, and the assistant controls below the
transcript must be present. A Copy button inside the prompt
or a code sample does not mean the answer is finished.

The signed-in layout also uses `.turn-action-controls` twice per turn.
The nested toolbar belongs to the prompt (Copy message and Edit message).
Only the toolbar directly under the turn holds the answer’s Read aloud
button. Wait for that toolbar even when the prompt controls appear first.
With a fresh Temporary Chat, check the first and second answers separately
and hang up while the next answer is still arriving (#806).

The local fixture in `test/tts/ChatHistoryManager-newMessageStreaming.spec.ts`
uses invented text and turn keys. It exercises delayed attachment, two
successive replies, row replacement, late text and hanging up early.
A connected row can change conversations or turn keys. Cancel the previous
stream in either case. Keep
the older section and article fixtures to check both layouts.

## Delayed Read aloud controls (#809)

The answer toolbar can show More actions before Read aloud. While waiting
for the menu, check the current answer for a direct button even if the
original trigger disappeared. Play that answer once and leave open menus
alone. A dismissed menu can leave its Read aloud item in the toolbar.
Only use menu items through their own open menu. Wait for hidden buttons
to become visible, and remember that a visible button can also have a
closed tooltip. If ChatGPT hides the toolbar, stop following its More
actions button before moving focus to any menu item. Radix can also hide
the whole app behind a visible menu. In this case, follow only the open
menu that the button identifies with `aria-controls`. The timing tests
in `test/chatbots/ChatGPTReadAloudMenuItemDrift.spec.ts` cover both button
orders, toolbar visibility and hanging up during the wait.

## Usage

When developing ChatGPT integration features:

1. **Selector Development**: Use these files to test CSS selectors locally
2. **DOM Navigation**: Reference the structure when writing traversal algorithms  
3. **Regression Testing**: Compare current live DOM against these snapshots
4. **Feature Planning**: Understand available UI elements and their relationships

## Validity

These HTML samples are valid as of **September 17, 2025**. 

ChatGPT's interface evolves regularly, so these files should be updated periodically to maintain accuracy. When updating, preserve the existing files with date suffixes (e.g., `assistant-turn-article-2025-09-17.html`) to maintain historical reference.

## Related Code

The primary ChatGPT integration logic can be found in:
- `src/chatbots/ChatGPT.ts` - Main ChatGPT chatbot implementation
- `src/chatbots/chatgpt/` - ChatGPT-specific selector and utility modules
- `test/chatbots/ChatGPT.spec.ts` - Unit tests that may reference these files

## Maintenance

When ChatGPT's UI changes significantly:
1. Extract new HTML samples using browser developer tools
2. Update the corresponding files in this directory
3. Update the validity date in this README
4. Test and update related selector logic in the codebase
5. Consider archiving old versions with date suffixes if breaking changes occur

## Signed-out composer

The signed-out home page on 15 December 2026 used a mobile composer even
at desktop widths. Its `data-mobile-composer-prompt` textarea is the real
editor. A textarea inside the older unified form is a temporary placeholder
while ProseMirror starts up.

Keep the guest editor ID, native control order and form membership intact.
Changing the form layout during startup caused even a typed Send to leave
ChatGPT for a Bad Request page. The call button follows the native actions
and sits outside `form.elements`. If the guest app fails to handle an
automatic submit, leave the transcript for review and prevent that raw form
navigation. Manual sends remain under ChatGPT’s control.

The shared fixture in `test/fixtures/chatgpt-guest-composer.html` covers
the empty prompt and the transition to Send. Its `data-visually-disabled`
attribute remains present after Send becomes available. Check the visible
action, its accessible name and disabled state before clicking. The Chromium
test also checks the 44px target and keyboard focus at narrow widths.

## Signed-in controls on 15 December 2026 (#805)

On the home screen and in Temporary Chat, the grid cell marked
`data-composer-trailing-controls="true"` contains one row with the model
picker, Dictate and Start Voice or Send. The cell itself is a block. An extra
button before or after the row adds 36px to the composer’s height.

Keep Say, Pi after the native actions so Tab reaches it in the same order
whether the user opens a new chat or returns to a draft. ChatGPT can
replace its row while the call button has focus. Restore the same order
without losing focus or recreating the call button. The expanded
composer gives the native row full width. Leave room for the call button
and let the model label shrink on narrow screens.
The Chromium fixture in `e2e/specs/chatgpt-signed-in-composer.e2e.ts` checks
both layouts. Compare the [original extra row](../../design/chatgpt-controls/before.png)
with the [aligned controls](../../design/chatgpt-controls/composer-768.png)
and the [draft at a 320px viewport](../../design/chatgpt-controls/draft-320.png).

## Sending a voice turn

In Temporary Chat on 15 December 2026 the editor lived in a form marked
`data-chatgpt-composer` and `data-thread-find-composer`. Its trailing controls
showed Start Voice on the empty home screen, Send after typing, Stop during
generation and a disabled Send when the first reply finished. The buttons had
accessible names and no test IDs. The older unified composer fixtures above
remain useful for the previous layout.

Check the action again when the transcript is ready. A previously marked
button may now do something else. If there is no single available Send
action in that editor, leave the words in the field for manual review.
`test/chatbots/ChatGPTSubmit.spec.ts` covers both layouts, including a
second form with its own Send feedback button.

## Guest answers on 15 December 2026 (#793)

In a signed-out desktop conversation, ChatGPT put each speaker in a separate
list item under `[data-web-mobile-conversation] [data-conversation-transcript]`.
The first answer appeared while the URL moved from the home page to `/uc/…`.
The completed text was visible but the extension still showed “ChatGPT is
thinking…” until its recovery timer fired.

The initial guest answer had a temporary `pending-` ID. The site reused
the list item, switched its ID and replaced its markdown. Wait for the
real answer before attaching. Remember placeholders already on screen at
call start so a previous answer stays silent when the caller restarts.

Only the assistant row’s markdown contains the answer. Its heading, sources
menu and sponsored area are siblings and should stay silent. A row’s
`data-message-complete` flag ends the turn once it contains text. A short reply can arrive
without a streaming marker, and this flag can precede the text. The tested
guest UI had no native Read aloud control. More actions offered View sources.
The extension should leave that menu alone, honour the current voice choice
and resume listening when there is no speech to play.

When someone opens a different chat mid-reply, the old answer can disappear
without a final token. End the call so the new composer does not stay on
“Writing” and speech cannot carry into that chat. After Send, the first
`/uc/` or `/c/` URL belongs to the call. A redraw of the same conversation
also keeps the call. The browser test in `chatgpt-guest-composer.e2e.ts` removes the
unfinished reply while reusing the composer (#799).

Before the first prompt, opening history should never read someone’s old
conversation aloud (#801). The current call can take its first thread URL
for 30 seconds after sending, once the original draft has cleared. Pressing
Enter without sending leaves the old replies silent. Back, Forward and
opening a link in the same tab cancel that association. This is separate from recognizing a Send
button for automatic clicks. The extension stores no prompt text for this
check.
