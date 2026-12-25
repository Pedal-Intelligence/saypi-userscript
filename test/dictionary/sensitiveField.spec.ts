import { afterEach, describe, expect, it } from "vitest";
import { isSensitiveField } from "../../src/dictionary/sensitiveField";

function field(html: string): HTMLElement {
  document.body.innerHTML = html;
  return document.querySelector<HTMLElement>("[data-f]")!;
}
afterEach(() => { document.body.innerHTML = ""; });

describe("fields we never compare", () => {
  it.each([
    `<input data-f type="password">`,
    `<input data-f type="text" autocomplete="one-time-code">`,
    `<input data-f type="text" autocomplete="section-a billing cc-name">`,
    `<input data-f type="text" autocomplete="new-password">`,
    `<input data-f type="text" autocomplete="username">`,
    `<input data-f type="text" inputmode="numeric">`,
    `<input data-f type="text" maxlength="6">`,
    `<input data-f type="email">`,
    `<input data-f type="tel">`,
    `<input data-f name="loginPassword">`,
    `<input data-f id="card_number">`,
    `<input data-f name="cc-csc">`,
    `<input data-f name="cardholderName">`,
    `<input data-f aria-label="Name on card">`,
    `<input data-f placeholder="Enter the OTP">`,
    `<input data-f placeholder="2FA code">`,
    `<input data-f aria-label="IBAN">`,
    `<input data-f name="sortCode">`,
    `<input data-f placeholder="Passwort">`,
    `<input data-f placeholder="Mot de passe">`,
    `<label>Security code <input data-f></label>`,
    `<label for="a">Recovery phrase</label><textarea id="a" data-f></textarea>`,
    `<span id="l">Verification</span><input data-f aria-labelledby="x l">`,
    `<form><input data-f name="nickname"><input type="password"></form>`,
    `<form><input data-f name="city"><input autocomplete="cc-number"></form>`,
    `<form id="pay"><input type="password"></form><input data-f form="pay">`,
  ])("%s", html => expect(isSensitiveField(field(html))).toBe(true));

  it.each([
    `<input data-f type="text" name="subject">`,
    `<input data-f>`,
    `<input data-f type="search" placeholder="Search">`,
    `<textarea data-f aria-label="Message body"></textarea>`,
    `<textarea data-f placeholder="Enter a title for this card"></textarea>`,
    `<input data-f name="cc" aria-label="Cc">`,
    `<div data-f contenteditable="true" aria-label="Shopping list"></div>`,
    `<input data-f name="author" autocomplete="name">`,
    `<form><textarea data-f></textarea><input type="email"></form>`,
  ])("allows %s", html => expect(isSensitiveField(field(html))).toBe(false));
});
