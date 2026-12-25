# Recovering an interrupted call

## What the customer sees

A person talking to ChatGPT loses their microphone connection. The call stops, the handset returns to idle and an alert offers **Try again**. A deliberate retry requests a fresh call through the usual microphone and draft checks. It does not replay a message, transmit a report or grant a future permission. Dismissal leaves the call stopped.

A slow answer alone is insufficient evidence of a drop. Only a confirmed loss of input or a failed restart of input during an established call triggers recovery. Intentional hang-up, a change of thread, another tab taking ownership, protected drafts and standalone playback follow their existing paths. Closing or reloading a page ends the notice. This cannot identify why someone abandoned a call.

The same notice, with its own wording and no problem report, appears when we end a call that has been [quiet for ten minutes](../call-controls.md#forgotten-calls).

![Recovery on a simulated chat page](notice.png)

## Reporting a problem

On Chrome and Edge, a stopped call offers **Report a problem** alongside retry and dismiss. In private windows and on Firefox, recovery stays local. Choosing the report opens an in-chat preview. The assistant, observed symptom and stage come from this interruption. The customer can edit them, omit the assistant or stage and optionally add up to 500 characters. Cancelling discards the note. No activity history, turn counter or analytics event is created.

![Optional report in the unpacked extension on a simulated ChatGPT page](report.png)

Only **Send report** sends a request. The browser isolates the note in a packaged extension page so chat-page keyboard listeners never receive its keystrokes. The frame uses a fresh channel for each preview. If the editor is unavailable the structured fields still work. A lost acknowledgement does not trigger a retry or save an outbox.

The [receiver and privacy notice](https://github.com/Pedal-Intelligence/saypi-saas/pull/437) must deploy first. The worker sends a single JSON POST to `https://www.saypi.ai/api/call-problems` with the reviewed fields only. No account, installation ID, page address, recording or conversation is attached. Notes may identify their authors and network providers process addresses. Reports are available to administrators for up to 30 days. See [the operating guide](https://github.com/Pedal-Intelligence/saypi-saas/blob/main/docs/call-problems.md) for the read-only inbox, expiry and how to stop intake with `CALL_PROBLEM_REPORTS_DISABLED=1`. Reverting the installed recovery controls requires another store update.

## Testing without customer data

Retry and dismissal send no report. Check the actual microphone track in a disposable browser profile with synthetic speech. An idle-looking control and a quiet transcription server alone cannot prove that the browser released the device.

* **Broken connection.** After a successful turn, interrupt the worker while listening, while waiting for an answer, and while changing threads. Check the real microphone track, interruption notice, preserved draft, absence of automatic resend and ability to retry by keyboard. Compare with a deliberate hang-up and an ordinary pause.
* **Changing owner.** Open a second chat and start a call during speech. Close the first tab before and after the transfer. Also cancel the second start before the worker confirms its ownership. Check which tab holds the single live track, which receives the next phrase, whether buffered speech was discarded and whether the last hang-up releases the device.

## Reproducing the browser checks

From the isolated checkout run `npm test`, then `npm run e2e:build` and `npm run test:e2e -- call-recovery.e2e.ts`. The latter uses a fake mic and local Pi, Claude and ChatGPT pages. Verify the actual microphone track after closing the recording tab with a second Pi tab open. An idle button or a quiet transcription server alone cannot prove release. The Firefox smoke lane verifies extension startup and speech detector initialization. The timing tests exercise Firefox's pause and resume paths with controlled inputs.
