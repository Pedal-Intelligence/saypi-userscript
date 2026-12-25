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
  it("announces the interruption without stealing focus", () => {
    const field = render(<input />).getByRole("textbox");
    field.focus();
    const { getByRole, getAllByRole } = render(<CallRecoveryNotice onRetry={vi.fn()} onDismiss={vi.fn()} />);
    expect(document.activeElement).toBe(field);
    expect(getByRole("alert").textContent).toContain("callRecoveryTitle");
    expect(getByRole("alert").textContent).toContain("callRecoveryHint");
    expect(getAllByRole("button")).toHaveLength(2);
    expect(getByRole("button", { name: "callRecoveryRetry" })).toBeTruthy();
    expect(getByRole("button", { name: "callRecoveryDismiss" })).toBeTruthy();
  });

  it("explains a call we ended ourselves in its own words", () => {
    const { getByRole } = render(<CallRecoveryNotice onRetry={vi.fn()} onDismiss={vi.fn()} quietMinutes={10} />);
    expect(getByRole("alert").textContent).toContain("callForgottenTitle");
    expect(getByRole("alert").textContent).toContain("callForgottenHint");
    expect(getByRole("alert").textContent).not.toContain("callRecovery");
    expect(getByRole("button", { name: "callForgottenResume" })).toBeTruthy();
  });

  it("rejects page-generated and non-primary clicks on every control", () => {
    const action = vi.fn();
    const { getAllByRole } = render(
      <CallRecoveryNotice onRetry={action} onDismiss={action} />
    );
    for (const button of getAllByRole("button")) {
      button.click();
      activate(button, 1);
      activate(button, 2);
    }
    expect(action).not.toHaveBeenCalled();
  });

  it("keeps retry and dismissal independent and out of the host form", () => {
    const onRetry = vi.fn(), onDismiss = vi.fn(), host = vi.fn();
    const { getByRole } = render(
      <form onSubmit={host} onClick={host} onKeyDown={host} onKeyUp={host}>
        <CallRecoveryNotice {...{ onRetry, onDismiss }} />
      </form>
    );
    const retry = getByRole("button", { name: "callRecoveryRetry" });
    const dismiss = getByRole("button", { name: "callRecoveryDismiss" });
    for (const button of [retry, dismiss]) {
      expect(button.getAttribute("type")).toBe("button");
      for (const key of ["Enter", " "]) {
        expect(fireEvent.keyDown(button, { key })).toBe(true);
        expect(fireEvent.keyUp(button, { key })).toBe(true);
      }
    }
    activate(retry);
    expect(onRetry).toHaveBeenCalledOnce();
    expect(onDismiss).not.toHaveBeenCalled();
    activate(dismiss);
    expect(onDismiss).toHaveBeenCalledOnce();
    expect(onRetry).toHaveBeenCalledOnce();
    expect(host).not.toHaveBeenCalled();
  });

  it("only offers a fresh call and dismissal even with unexpected extra props", () => {
    const extra = { onReport: vi.fn(), sent: true };
    const { getByRole, getAllByRole } = render(
      <CallRecoveryNotice {...extra} onRetry={vi.fn()} onDismiss={vi.fn()} />
    );
    expect(getByRole("alert").textContent).toContain("callRecoveryTitle");
    expect(getAllByRole("button")).toHaveLength(2);
  });
});

it("opens preview from a deliberate primary click and replaces it with the outcome", () => {
  const preview = vi.fn();
  const props = {onRetry:vi.fn(), onDismiss:vi.fn(), preview};
  const {getByRole,queryByRole,rerender} = render(<CallRecoveryNotice {...props} />);
  const button = getByRole("button", {name:"callProblemTitle"});
  button.click();
  activate(button, 1);
  expect(preview).not.toHaveBeenCalled();
  activate(button);
  expect(preview).toHaveBeenCalledOnce();
  for (const result of ["sent","uncertain"] as const) {
    rerender(<CallRecoveryNotice {...props} result={result} />);
    expect(queryByRole("button",{name:"callProblemTitle"})).toBeNull();
    expect(getByRole("status").textContent).toContain(result === "sent" ? "callProblemThanks" : "callProblemUnconfirmed");
    expect(getByRole("button",{name:"callRecoveryRetry"})).toBeTruthy();
  }
});
