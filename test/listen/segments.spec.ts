import { expect, it } from "vitest";
import { estimateSeconds, segment, SEGMENT_LENGTH } from "../../src/listen/segments";

const sentence = "Here is a sentence of about sixty characters, give or take. ";

it("keeps something short whole", () => {
  expect(segment(["One.", "Two."], "en", 1000)).toEqual({ segments: ["One.\nTwo."], capped: false });
});

it("breaks between sentences, loses nothing and stays within the size", () => {
  const text = sentence.repeat(40).trim();
  const { segments, capped } = segment([text], "en", 1e5);
  expect(capped).toBe(false);
  expect(segments.length).toBeGreaterThan(3);
  expect(segments.every(part => part.length <= SEGMENT_LENGTH && part.endsWith("."))).toBe(true);
  expect(segments.join(" ")).toBe(text);
});

it("would rather break between paragraphs", () => {
  const first = sentence.repeat(6).trim(), second = sentence.repeat(7).trim();
  expect(segment([first, second], "en", 1e5).segments).toEqual([first, second]);
});

it("splits a run-on at a space, and never inside a character", () => {
  expect(segment(["word ".repeat(300)], "en", 1e5).segments.every(part => /^(word ?)+$/.test(part))).toBe(true);
  const { segments } = segment(["𠮷".repeat(700)], "ja", 1e5);
  expect(segments.join("")).toBe("𠮷".repeat(700));
  expect(segments.every(part => part.length <= SEGMENT_LENGTH && !/^[\udc00-\udfff]|[\ud800-\udbff]$/.test(part))).toBe(true);
});

it("stops at the limit, after a whole sentence, and says so", () => {
  const { segments, capped } = segment([sentence.repeat(40)], "en", 1000);
  expect(capped).toBe(true);
  expect(segments.join(" ").length).toBeLessThanOrEqual(1000);
  expect(segments.at(-1)).toMatch(/take\.$/);
});

it("doesn't spend a request on punctuation", () => {
  expect(segment(["* * *"], "en", 1000).segments).toEqual([]);
});

it("knows that a page of Japanese takes longer than its length suggests", () => {
  expect(estimateSeconds("a".repeat(900))).toBeCloseTo(60);
  expect(estimateSeconds("漢".repeat(900))).toBeCloseTo(200);
});
