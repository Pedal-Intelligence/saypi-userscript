import { afterEach, expect, it } from "vitest";
import { isSensitiveField } from "../../src/voice-edit/sensitiveField";

afterEach(() => document.body.replaceChildren());
const field = (html: string) => {
  document.body.innerHTML = html;
  return document.body.querySelector("[data-field], input, textarea")!;
};

it.each([
  `<input type="password">`,
  `<input autocomplete="current-password">`,
  `<input autocomplete="billing cc-number">`,
  `<input autocomplete="one-time-code">`,
  `<input name="cardNumber">`,
  `<input name="card[number]">`,
  `<input id="ccnum">`,
  `<input id="cc-cvv">`,
  `<input name="user_password">`,
  `<input aria-label="Security code">`,
  `<input placeholder="Card number">`,
  `<input name="otp">`,
  `<input maxlength="1">`,
  `<textarea name="api_key"></textarea>`,
  `<textarea id="seedPhrase"></textarea>`,
  `<div class="monaco-editor"><textarea></textarea></div>`,
  `<div class="cm-editor"><div data-field contenteditable="true">let x</div></div>`,
  `<div class="CodeMirror"><textarea></textarea></div>`,
  `<div class="ace_editor"><textarea></textarea></div>`,
])("refuses %s", html => {
  expect(isSensitiveField(field(html))).toBe(true);
});

it.each([
  `<textarea name="message"></textarea>`,
  `<input name="subject">`,
  `<input name="cc" aria-label="Cc">`,
  `<input placeholder="Pin a note">`,
  `<textarea aria-label="Describe your business card idea"></textarea>`,
  `<input name="postcode">`,
  `<input name="shipping_address" autocomplete="shipping street-address">`,
  `<input name="spinner_text">`,
  `<div data-field contenteditable="true">hello</div>`,
])("allows %s", html => {
  expect(isSensitiveField(field(html))).toBe(false);
});
