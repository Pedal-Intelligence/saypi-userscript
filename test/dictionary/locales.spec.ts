import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const read = (locale: string) => JSON.parse(readFileSync(`_locales/${locale}/messages.json`, "utf8"));
const en = read("en");
const keys = Object.keys(en).filter(key => key.startsWith("dictionary"));

// The offer appears on other people's pages, so it speaks the user's language.
describe.each(readdirSync("_locales").filter(locale => locale !== "en"))("dictionary copy in %s", locale => {
  it("is translated, with the same placeholders", () => {
    const messages = read(locale);
    for (const key of keys) {
      const { message, placeholders } = messages[key] ?? {};
      expect(message, key).toBeTruthy();
      if (!/^\W*\$\w+\$\W+\$\w+\$$/.test(message)) expect(message, key).not.toBe(en[key].message);
      expect(placeholders, key).toEqual(en[key].placeholders);
      expect(message.match(/\$\w+\$/g)?.sort(), key).toEqual(en[key].message.match(/\$\w+\$/g)?.sort());
    }
  });
});
