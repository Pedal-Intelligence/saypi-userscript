import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, it } from "vitest";

const root = resolve(import.meta.dirname, "../_locales");
const locales = readdirSync(root, { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name);

// Chrome flagged both in a translation (#689). Ratings also use decimal
// commas and Bengali digits, so checking the English wording misses them.
it.each(locales)("%s store description omits star ratings and the retired campaign", (locale) => {
  const text = readFileSync(resolve(root, locale, "description.txt"), "utf8");
  expect(text).not.toMatch(/\p{Nd}[.,]\p{Nd}\s*\/\s*[5৫]|#SaveStandardVoice/iu);
});
