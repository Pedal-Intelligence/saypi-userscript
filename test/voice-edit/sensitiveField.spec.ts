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
  // Seen without a word boundary, or with only a label to go by.
  `<input name="newpassword">`,
  `<input name="userpassword">`,
  `<input name="password2">`,
  `<input name="creditcardnumber">`,
  `<input name="credit_card">`,
  `<input name="cvv2">`,
  `<input name="otp1">`,
  `<input name="expiryDate">`,
  `<label>Card number <input name="field_1"></label>`,
  `<label for="f">Card No.</label><input id="f">`,
  `<b id="l">Password</b><input aria-labelledby="missing l">`,
  `<label>Enter your PIN <input></label>`,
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
  `<input name="cardNote">`,
  `<input name="card_notes">`,
  `<input name="passage">`,
  `<input name="experience_years">`,
  `<label>Pin this note <input></label>`,
  `<label>Message <textarea>I forgot my password</textarea></label>`,
  `<div data-field contenteditable="true">hello</div>`,
])("allows %s", html => {
  expect(isSensitiveField(field(html))).toBe(false);
});

it("remembers a password field after the page reveals it", () => {
  const input = field("<input type='password' name='field_2'>") as HTMLInputElement;
  expect(isSensitiveField(input)).toBe(true);
  input.type = "text";
  expect(isSensitiveField(input)).toBe(true);
});
