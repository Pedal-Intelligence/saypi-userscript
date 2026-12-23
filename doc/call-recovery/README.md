# Recovering an interrupted call

## What the customer sees

A person talking to ChatGPT loses their microphone connection. The call stops, the handset returns to idle and an alert offers **Try again**. A deliberate retry requests a fresh call through the usual microphone and draft checks. It does not replay a message, transmit a report or grant a future permission. Dismissal leaves the call stopped.

A slow answer alone is insufficient evidence of a drop. Only a confirmed loss of input or a failed restart of input during an established call triggers recovery. Intentional hang-up, a change of thread, another tab taking ownership, protected drafts and standalone playback follow their existing paths. Closing or reloading a page ends the notice. This cannot identify why someone abandoned a call.

![Recovery on a simulated chat page](notice.png)

## Testing without customer data

Recovery stays on the device. It adds no reporting, diagnostic history or analytics. Check the actual microphone track in a disposable browser profile with synthetic speech. An idle-looking control and a quiet transcription server alone cannot prove that the browser released the device.

* **Broken connection.** After a successful turn, interrupt the worker while listening, while waiting for an answer, and while changing threads. Check the real microphone track, interruption notice, preserved draft, absence of automatic resend and ability to retry by keyboard. Compare with a deliberate hang-up and an ordinary pause.
* **Changing owner.** Open a second chat and start a call during speech. Close the first tab before and after the transfer. Also cancel the second start before the worker confirms its ownership. Check which tab holds the single live track, which receives the next phrase, whether buffered speech was discarded and whether the last hang-up releases the device.

## Reproducing the browser checks

From the isolated checkout run `npm test`, then `npm run e2e:build` and `npm run test:e2e -- call-recovery.e2e.ts`. The latter uses a fake mic and local Pi, Claude and ChatGPT pages. Verify the actual microphone track after closing the recording tab with a second Pi tab open. An idle button or a quiet transcription server alone cannot prove release. The Firefox smoke lane verifies extension startup and speech detector initialization. The timing tests exercise Firefox's pause and resume paths with controlled inputs.
