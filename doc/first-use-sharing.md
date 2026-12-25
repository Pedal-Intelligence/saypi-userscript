# Optional setup progress sharing

The extension side of #921 is off. The paired endpoint in [saypi-saas #432](https://github.com/Pedal-Intelligence/saypi-saas/issues/432) also starts off. Either side can land first. Enabling collection requires a separate privacy review and a reviewed source change on both sides. Deploy the server first if approved.

## What the choice covers

With the feature enabled, the welcome page and Settings → Privacy offer the same unchecked choice. The older Google Analytics preference grants nothing here. A new consent confirms that the extension is installed at that moment. It does not report when installation happened or replay earlier activity.

The worker accepts the choice only from top-level extension pages in ordinary tabs. It sends a fixed set of steps to the Say, Pi service. The body can include an app category, extension version, attempt number, random event ID and a server-issued key. Speech, transcripts, drafts, field contents, titles, URLs, names and arbitrary error text never enter these reports. Website sharing is a separate choice. Admins can associate the two reports only when each was turned on while signed in to the same account.

Requests omit cookies and referrers. Only the worker may use an existing sign-in header. Reporting cannot start sign-in or refresh credentials.

## Who a choice covers

A choice covers whoever was there when it was made ([saypi-saas #435](https://github.com/Pedal-Intelligence/saypi-saas/issues/435)).

- **Signed out:** the report never links to an account. It stops after two hours, or at once when someone signs in. Nothing is sent with a sign-in header.
- **Signed in:** the report belongs to that account. Before each request the worker checks that the same person is signed in. It compares a digest salted with the report's key, so no account identifier is saved and the check still works after the worker restarts. Token renewal passes. Another account deletes the report.

Signing in never carries a choice over. The person has to turn sharing on again, which deletes the old report and starts a new one.

## How sharing ends

| What happened | Sending | The report |
| --- | --- | --- |
| Turned off, signed out, switched account, or refused by the service | Stops at once | Deleted. If that fails, deletion stays pending and is retried each time the choice is shown |
| Two hours as a guest, or sign-in on a guest choice | Stops | Kept until its 30 days are up or it is deleted |
| Browser restart, extension update, or a clock set back by more than a minute | Stops | Kept until its 30 days are up or it is deleted |
| 30 days | Stops | Deleted by the service |

Switching account deletes a report that had already stopped, too. It never waits there for the next person to find.

The worker checks all of these itself before a request. The service checks its own deadline and account rules independently.

The receipt on disk is only a deletion handle. Sending also needs a marker in the browser's in-memory session storage. That marker survives a suspended worker but not a browser restart. The reason is a withdrawal made offline while the disk is failing. Nothing durable can record it, so a receipt found on disk after a restart is never enough to resume. Where session storage is missing, sharing ends with the worker that started it.

The choice shows one of four states: on, off, stopped with a report that can still be deleted, or off with a deletion that has not gone through yet. It checks again on focus and once a minute while sharing is on or a deletion is pending. Clearing preferences deletes the report first, and keeps only the deletion handle if that could not be confirmed. It asks for the deletion even when the receipt can't be read. If the deletion then fails and the receipt still can't be read, clearing removes the handle.

Turning sharing off never waits for anything else. It overtakes a check, a slow start and a step that is waiting for sign-in. The choice itself gives sign-in half a second, then shows what it knows. If the choice can't be loaded, **Delete report** stays available. A failed check leaves the switch on and usable. Only a second click within half a second of turning sharing on is ignored, as a double-click.

If a withdrawal can't be saved to disk or confirmed, and the browser then restarts, the report shows as stopped, not as waiting for deletion. Nothing is sent and it can still be deleted. If neither store can record a withdrawal at all, the worker removes the receipt, because losing the handle is better than sharing again.

If the worker is killed, or the service's answer breaks off, between the service creating a report and the receipt being saved, the extension has no handle for it. That report holds no steps. The service expires it, and `revoke_account` on the website removes it if it was linked.

## With collection closed

If the extension switch is closed later, opening Settings retires an existing receipt with a key-only deletion. If that fails, Privacy says so and offers another try. The server continues to accept deletions with its switch off. Fresh installations have no choice UI, analytics writes or requests in this configuration.

## Reading the signals

Each explicit call or dictation start gets a new attempt number, up to 100. A blocked draft is its own attempted start. The worker keeps tab associations in memory and sends each milestone at most once per attempt. A restarted worker can miss an outcome. Speech never waits for a report and failed activity is never replayed.

A submit attempt does not establish that the assistant replied. A visible reply and the start of reply audio are separate milestones. A dictation write accepted by the extension does not prove that the host saved it. Missing milestones can reflect interrupted reporting, including withdrawal or expiry. They cannot establish why someone stopped using the product.
