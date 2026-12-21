# Optional setup progress sharing

The extension side of #921 is off. The paired endpoint in [saypi-saas #432](https://github.com/Pedal-Intelligence/saypi-saas/issues/432) also starts off. Either side can land first. Enabling collection requires a separate privacy review and a reviewed source change on both sides. Deploy the server first if approved.

## What the choice covers

With the feature enabled, the welcome page and Settings → Privacy offer the same unchecked choice. The older Google Analytics preference grants nothing here. A new consent confirms that the extension is installed at that moment. It does not report when installation happened or replay earlier activity.

The worker accepts the choice only from top-level extension pages in ordinary tabs. It sends a fixed set of steps to the Say, Pi service. The body can include an app category, extension version, attempt number, random event ID and a server-issued key. Speech, transcripts, drafts, field contents, titles, URLs, names and arbitrary error text never enter these reports. Website sharing is a separate choice. Signing in can let admins associate the two reports through the existing account.

Requests omit cookies and referrers. Only the worker may use an existing sign-in header. Reporting cannot start sign-in or refresh credentials. The local receipt expires within 30 days and is checked when read. Turning sharing off deletes this installation's report. Sign-out or a detected account change also withdraws it. Pending deletion disables sharing immediately. Returning to the choice retries deletion after a network failure. If storage and the service both fail, the worker can retain a deletion handle only for its own lifetime. The service independently enforces expiry.

If the extension switch is closed later, opening Settings retires an existing receipt with a key-only deletion. The server continues to accept deletions with its switch off. Fresh installations have no choice UI, analytics writes or requests in this configuration.

## Reading the signals

Each explicit call or dictation start gets a new attempt number, up to 100. A blocked draft is its own attempted start. The worker keeps tab associations in memory and sends each milestone at most once per attempt. A restarted worker can miss an outcome. Speech never waits for a report and failed activity is never replayed.

A submit attempt does not establish that the assistant replied. A visible reply and the start of reply audio are separate milestones. A dictation write accepted by the extension does not prove that the host saved it. Missing milestones can reflect interrupted reporting, including withdrawal or expiry. They cannot establish why someone stopped using the product.
