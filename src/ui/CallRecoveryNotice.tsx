import type { JSX } from "preact";
import getMessage from "../i18n";
import logo from "../icons/bubble-48px.png?inline";

interface CallRecoveryProps {
  onRetry: (event: MouseEvent) => void;
  onDismiss: () => void;
  preview?: (event: MouseEvent) => void;
  result?: "sent" | "uncertain";
  /** Set when we ended a quiet call ourselves, after this many minutes. */
  quietMinutes?: number;
}

// Native buttons produce a primary click for keyboard and assistive activation.
// Never let the page restart the microphone with a synthetic click.
function activate(action: (event: MouseEvent) => void) {
  return (event: JSX.TargetedMouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    if (event.isTrusted && event.button === 0 && event.currentTarget.isConnected) action(event);
  };
}

function isolateActivation(event: KeyboardEvent) {
  if (event.key === "Enter" || event.key === " ") {
    event.stopPropagation();
    if (event.repeat) event.preventDefault();
  }
}

export function CallRecoveryNotice({ onRetry, onDismiss, preview, result, quietMinutes }: CallRecoveryProps) {
  const title = result === "sent" ? "callProblemThanks" : result ? "callProblemUnconfirmed"
    : quietMinutes ? "callForgottenTitle" : "callRecoveryTitle";
  return (
    <div class="saypi-call-recovery" onKeyDown={isolateActivation} onKeyUp={isolateActivation}>
      <div role={result ? "status" : "alert"} aria-atomic="true">
        <div class="saypi-call-recovery-title">
          <img alt="" src={logo} width="21" height="21" />
          <span>{getMessage(title)}</span>
        </div>
        <div>
          {quietMinutes
            ? getMessage("callForgottenHint", String(quietMinutes))
            : getMessage(result === "uncertain" ? "callProblemNoResend" : "callRecoveryHint")}
        </div>
      </div>
      <div class="saypi-call-recovery-actions">
        <button type="button" class="saypi-call-recovery-retry" onClick={activate(onRetry)}>
          <svg aria-hidden="true" viewBox="0 0 24 24">
            <path d="M22 16.9v3a2 2 0 0 1-2.2 2A20 20 0 0 1 2.1 4.2 2 2 0 0 1 4.1 2h3a2 2 0 0 1 2 1.7q.2 1.5.8 2.9a2 2 0 0 1-.5 2.1L8.1 10a16 16 0 0 0 5.9 5.9l1.3-1.3a2 2 0 0 1 2.1-.5q1.4.6 2.9.8a2 2 0 0 1 1.7 2Z" />
          </svg>
          <span>{getMessage(quietMinutes ? "callForgottenResume" : "callRecoveryRetry")}</span>
        </button>
        {preview && !result && (
          <button type="button" class="saypi-call-recovery-report" aria-haspopup="dialog"
            onClick={activate(preview)}>
            {getMessage("callProblemTitle")}
          </button>
        )}
      </div>
      <button type="button" class="saypi-call-recovery-dismiss"
        aria-label={getMessage("callRecoveryDismiss")} onClick={activate(onDismiss)}>
        <svg aria-hidden="true" viewBox="0 0 24 24">
          <path d="m5 5 14 14M19 5 5 19" />
        </svg>
      </button>
    </div>
  );
}
