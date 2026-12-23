import { cleanup, fireEvent, render } from "@testing-library/preact";
import { options } from "preact";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CallRecoveryNotice } from "../../src/ui/CallRecoveryNotice";

afterEach(cleanup);

// jsdom cannot create trusted clicks. Only replace the event reaching Preact
// for these positive cases, leaving page-generated events untrusted below.
function activate(button: HTMLElement, mouseButton = 0) {
  const original = options.event;
  try {
    options.event = event => ({
      isTrusted: true, button: mouseButton, currentTarget: event.currentTarget,
      stopPropagation: () => event.stopPropagation(),
    });
    fireEvent.click(button);
  } finally {
    options.event = original;
  }
}

describe("Call recovery notice", () => {
  it("announces the interruption without stealing focus or offering a disabled report path", () => {
    const field = render(<input />).getByRole("textbox");
    field.focus();
    const { getByRole, queryByRole } = render(<CallRecoveryNotice onRetry={vi.fn()} onDismiss={vi.fn()} />);
    expect(document.activeElement).toBe(field);
    expect(getByRole("alert").textContent).toContain("callRecoveryTitle");
    expect(getByRole("alert").textContent).toContain("callRecoveryHint");
    expect(queryByRole("button", { name: "callRecoveryReport" })).toBeNull();
    expect(getByRole("button", { name: "callRecoveryRetry" })).toBeTruthy();
    expect(getByRole("button", { name: "callRecoveryDismiss" })).toBeTruthy();
  });

  it("rejects page-generated and non-primary clicks on every control", () => {
    const action = vi.fn();
    const { getAllByRole } = render(
      <CallRecoveryNotice onRetry={action} onReport={action} onDismiss={action} />
    );
    for (const button of getAllByRole("button")) {
      button.click();
      activate(button, 1);
      activate(button, 2);
    }
    expect(action).not.toHaveBeenCalled();
  });

  it("keeps retry, report and dismissal independent and out of the host form", () => {
    const onRetry = vi.fn(), onReport = vi.fn(), onDismiss = vi.fn(), host = vi.fn();
    const { getByRole } = render(
      <form onSubmit={host} onClick={host} onKeyDown={host} onKeyUp={host}>
        <CallRecoveryNotice {...{ onRetry, onReport, onDismiss }} />
      </form>
    );
    const retry = getByRole("button", { name: "callRecoveryRetry" });
    const report = getByRole("button", { name: "callRecoveryReport" });
    const dismiss = getByRole("button", { name: "callRecoveryDismiss" });
    expect(report.getAttribute("aria-haspopup")).toBe("dialog");
    for (const button of [retry, report, dismiss]) {
      expect(button.getAttribute("type")).toBe("button");
      for (const key of ["Enter", " "]) {
        expect(fireEvent.keyDown(button, { key })).toBe(true);
        expect(fireEvent.keyUp(button, { key })).toBe(true);
      }
    }
    activate(retry);
    expect(onRetry).toHaveBeenCalledOnce();
    expect(onReport).not.toHaveBeenCalled();
    expect(onDismiss).not.toHaveBeenCalled();
    activate(report);
    expect(onReport).toHaveBeenCalledOnce();
    expect(onDismiss).not.toHaveBeenCalled();
    activate(dismiss);
    expect(onDismiss).toHaveBeenCalledOnce();
    expect(onRetry).toHaveBeenCalledOnce();
    expect(onReport).toHaveBeenCalledOnce();
    expect(host).not.toHaveBeenCalled();
  });

  it("confirms a sent report once and keeps retry available", () => {
    const onRetry = vi.fn();
    const { getByRole, queryByRole } = render(
      <CallRecoveryNotice sent onReport={vi.fn()} onRetry={onRetry} onDismiss={vi.fn()} />
    );
    expect(getByRole("status").textContent).toContain("callRecoveryThanks");
    expect(queryByRole("button", { name: "callRecoveryReport" })).toBeNull();
    activate(getByRole("button", { name: "callRecoveryRetry" }));
    expect(onRetry).toHaveBeenCalledOnce();
  });
});
