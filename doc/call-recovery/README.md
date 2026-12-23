# Recovering an interrupted call

**Release held.** The desktop extension offers local recovery. It has no configured report sender. The second action and the preview below use a synthetic sender in an isolated test. Neither first-use tracking nor automatic error reporting is enabled by this work.

## What the customer sees

A person talking to ChatGPT loses their microphone connection. The call stops, the handset returns to idle and an alert offers **Try again**. A deliberate retry requests a fresh call through the usual microphone and draft checks. It does not replay a message, transmit a report or grant a future permission. Dismissal leaves the call stopped.

A slow answer alone is insufficient evidence of a drop. Only a confirmed loss of input or a failed restart of input during an established call triggers recovery. Intentional hang-up, a change of thread, another tab taking ownership, protected drafts and standalone playback follow their existing paths. Closing or reloading a page ends the notice. This cannot identify why someone abandoned a call.

| Interruption with the optional reporting path connected in the lab | Preview after choosing Report a problem |
| --- | --- |
| ![Interruption notice above a simulated composer](notice.png) | ![Report preview with the assistant unchecked](preview.png) |

**Report a problem** opens a preview. The customer can cancel, or choose **Send report** once. The preview shows the problem and call stage. A separate unchecked box adds the assistant's name to that one report. No audio, words, address, account, installation ID, exact time, error text or action history is needed. A lost acknowledgement cannot prove a report was lost. Never retry a submission in the background.

## Why the existing service cannot accept these reports

The [journey service](https://github.com/Pedal-Intelligence/saypi-saas/blob/baa3a248/apps/web/server/api/journey.post.ts) supports user association, grant keys and events. It serves a different purpose. A request stripped of its account fields could still be matched through access logs, a cookie, a timestamp or a distinctive incident. The [Irish Data Protection Commission](https://www.dataprotection.ie/en/dpc-guidance/anonymisation-pseudonymisation) explains how other available information affects identifiability. Do not describe this path as anonymous.

## Evidence and limits

The local lab ran the extension's real notice and preview against a test actor. A disposable Chromium extension sent only synthetic inputs to intercepted destinations. The test separated sending from the web page so the chat origin would not accompany the request. The transport used existing [Oblivious HTTP](https://www.rfc-editor.org/rfc/rfc9458.html) implementations and a temporary key. It is absent from the shipped dependency graph.

* Cancel and synthetic activation produced no submission. A network failure and a redirect each ended with no second attempt.
* The decoder accepted only three values, the fixed problem code, one of four stages, and one of four assistant choices including omission. All 16 combinations produced the same outer body size in this experiment. Eight rejected inputs included identifiers, content and unrecognized values.
* The test planted a cookie and a fake thread address. Neither appeared on the intercepted submission. There was no authorization header, chat origin or referrer. The simulated recipient received no user headers and incremented only in-memory counters.
* The relay and recipient were simulated in the same process. This tests the message format and UI. It cannot establish independent control, how real services handle metadata, or anonymity for a rare report. An encrypted body alone is insufficient.

## Zero-cost recommendation

Keep the report sender disconnected and test failures ourselves. A second server under the same team would still let that team correlate both sides. [Open OHTTP Relay](https://orelay.dev/) is for development. [Oblivious Network](https://oblivious.network/pricing) lists paid plans, and the [Cloudflare setup guide](https://developers.cloudflare.com/ohttp/relay/get-started/) requires onboarding. None of those public offers established a free, independent production path that meets this project's standard. A trial is insufficient.

For the next internal checks use a disposable profile, local host fixtures and synthetic speech. Run the existing recovery spec as the regression suite. Then vary these two journeys on the same build. Record the build, controls used, observed outcome and last successful action with no account, text or recording. A new failure restarts the clean-round count.

* **Broken connection.** After a successful turn, interrupt the worker while listening, while waiting for an answer, and while changing threads. Check the real microphone track, interruption notice, preserved draft, absence of automatic resend and ability to retry by keyboard. Compare with a deliberate hang-up and an ordinary pause.
* **Changing owner.** Open a second chat and start a call during speech. Close the first tab before and after the transfer. Also cancel the second start before the worker confirms its ownership. Check which tab holds the single live track, which receives the next phrase, whether buffered speech was discarded and whether the last hang-up releases the device.

These checks can find defects in our build. They cannot reveal which problem a particular customer experienced or why someone stopped using the extension.

## Before enabling reporting or releasing

1. **Separate the two roles.** An independent relay should see a connection and opaque, equally sized requests. The receiver should see only a relay connection and the allowed fields. Keep accounts, existing analytics and the authenticated API out of the path. Review any shared hosting, CDN, logging, operational access and subprocessors. If the relay or key is unavailable, fail closed. Never fall back to a direct POST.
2. **Verify the complete path with test data.** Capture requests on both sides, including key discovery, valid sends, denied permission, offline, cancellation, redirects, failures and timeouts. Test signed-in and signed-out profiles across the three stores. Reject extra fields and identifiers. Verify browser and extension identifiers, IP headers, cookies, referrers, request IDs, debug output, error collectors, rate limits, traces, backups and retention. Keep real customer logs out of the evidence.
3. **Test timing and rarity.** Against synthetic calls, try matching a unique failure to a submission via timestamps and sparse groups. Require an effective mixing or batching strategy and aggregate-only access with small groups suppressed. Do not expose per-event times or a live counter that can be differenced to reveal an individual event. If volume is too low, withhold results. Document what the relay and receiver can observe, who can combine records and what gets deleted when.
4. **Protect the user's choice.** Use an extension-controlled confirmation surface that a host cannot restyle, replace or impersonate. The current light-DOM prototype has mutation and gesture checks but cannot rule out hostile page styling. Keep report permission separate from the microphone and first-use analytics. Test declining and revocation as well as a fresh install and upgrade. No sign-in or report should be required for recovery.
5. **Review disclosures and distribution.** Review the purpose, providers, retention and jurisdiction with the privacy owner and align the published privacy notice and three store declarations with actual traffic. Verify [Mozilla's error-report controls](https://extensionworkshop.com/documentation/develop/firefox-builtin-data-consent/) and [install and upgrade rules](https://extensionworkshop.com/documentation/publish/add-on-policies/), [Chrome's limited use rules](https://developer.chrome.com/docs/webstore/program-policies/limited-use) and [Edge's developer policies](https://learn.microsoft.com/en-us/legal/microsoft-edge/extensions/developer-policies). Test a working service-side stop before enabling traffic. The founder must approve any required new contract, manifest or permission changes.

The [Irish DPC tracking guidance](https://www.dataprotection.ie/en/dpc-guidance/guidance-cookies-and-other-tracking-technologies) distinguishes operations needed for the requested service from optional tracking. Retry and dismissal use transient, operational state. Never add a passive record of previous actions on the assumption that a later Send would cover it.

## Reproducing the browser checks

From the isolated checkout run `npm test`, then `npm run e2e:build` and `npm run test:e2e -- call-recovery.e2e.ts`. The latter uses a fake mic and local Pi, Claude and ChatGPT pages. Verify the actual microphone track after closing the recording tab with a second Pi tab open. An idle button or a quiet transcription server alone cannot prove release. The Firefox smoke lane verifies extension startup and speech detector initialization. The timing tests exercise Firefox's pause and resume paths with controlled inputs.
