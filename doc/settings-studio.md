# Conversation, Dictation and Account

When a user hears a voice they like, they can try another without losing it. A click on a ribbon plays a sample. Only **Use** changes the voice for that assistant. **Keep** cancels the comparison. The gallery and pitch comparison share the existing voice catalogue and saved choices. ChatGPT has its own read-aloud switch. Nickname and sound settings in **More options** apply across assistants.

**Wait for a pause** controls when a hands-free chat message is sent. **Transcription quality** controls the speech service used for dictation and chat. Moving one leaves the other alone. The practice call uses microphone activity locally. The language picker saves the same ISO code as before, including an empty string for automatic detection.

## Audio

The four short MP3s under `entrypoints/settings/conversation/audio` come from Say, Pi’s OpenAI voice samples in `saypi-api/static/voice-samples`. The two parts of Marin’s greeting let the pause demo insert the selected delay. Cedar supplies a sample reply. Ash’s greeting repeats the first word for the dictation example. The example changes the displayed text when cleanup is enabled. These clips contain no user recordings. A playback error leaves an explanatory message. There is no system voice fallback or generation request for these examples.

## Sign-in and privacy

Account uses the live profile and quota controls. The Welcome page and Claude’s sign-in shortcut open Account, including when Settings is already open. The browser manages its own sign-in window. For a separate login tab, the extension records which tab started the flow and which tab it opened. A successful return brings the Settings window forward. The login tab closes only if it still shows a sign-in route on the configured service. A cancelled attempt leaves Sign In ready for another try. No change to token exchange, cookie validation or permissions is required.

Analytics remain optional under Privacy. Opening Settings or closing the dialog leaves the stored choice alone.

## Verification

Run the standard unit suite, build the local Chromium development extension and run the mock browser suite as described in [the test guide](../e2e/README.md). The studio tests listen for actual media playback, guard against platform speech synthesis, and simulate cancellation and success in Account. The return tests cover the original tab, a missing Settings tab and a reused login tab. Browser screenshots cover the main views, library and dialogs. A simulated provider response cannot verify a particular live account or its entitlements.
