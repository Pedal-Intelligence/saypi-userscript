import { describe, expect, it } from "vitest";
import {
  addTerms, cleanTerm, hasTerm, MAX_TERM_LENGTH, MAX_TERMS, parseTerms, removeTerm, restoreTerm, sanitizeTerms,
} from "../../src/dictionary/terms";

const many = (n: number) => Array.from({ length: n }, (_, i) => `word${i}`);

describe("dictionary terms", () => {
  it("keeps the caps in the API contract", () => {
    expect([MAX_TERMS, MAX_TERM_LENGTH]).toEqual([50, 64]);
  });

  it.each([
    ["Cadogan", ["Cadogan"]],
    ["  Ross   Cadogan ", ["Ross Cadogan"]],
    ["Cadogan, Siobhan,,\n\nkubectl\r\n", ["Cadogan", "Siobhan", "kubectl"]],
    ["one\ttwo", ["one", "two"]],
    ["東京\u3001大阪\uff0c京都\u060cرياض", ["東京", "大阪", "京都", "رياض"]],
    ["- Node.js\n• C++\n* AT&T", ["Node.js", "C++", "AT&T"]],
    ["Jean-Luc", ["Jean-Luc"]],
    [" , \n", []],
  ])("parses %j", (text, expected) => expect(parseTerms(text)).toEqual(expected));

  it("strips control and direction characters and composes accents", () => {
    expect(cleanTerm("a\u0000b\u202e")).toBe("a b");
    expect(cleanTerm("Zoe\u0308")).toBe("Zoë");
  });

  it.each(["\u200d", "\u3164", "\u00ad \u2800", "\ufe0f", "\u0301"])("drops an entry nobody could see: %j", blank => {
    expect(cleanTerm(blank)).toBe("");
    expect(parseTerms(`Cadogan,${blank}`)).toEqual(["Cadogan"]);
    expect(sanitizeTerms([blank, "Cadogan"])).toEqual(["Cadogan"]);
  });

  it("keeps a joiner inside a word that needs it", () => {
    expect(cleanTerm("\u0645\u06cc\u200c\u062e\u0648\u0627\u0647\u0645")).toBe("\u0645\u06cc\u200c\u062e\u0648\u0627\u0647\u0645");
  });

  it("handles duplicates in the list and in the same paste, whatever their case", () => {
    const result = addTerms(["Cadogan"], ["cadogan", "Siobhan", "SIOBHAN"]);
    expect(result.terms).toEqual(["Cadogan", "Siobhan"]);
    expect(result.added).toEqual(["Siobhan"]);
    expect(result.duplicates).toEqual(["cadogan", "SIOBHAN"]);
  });

  it("enforces the length and count caps and reports what was left out", () => {
    const result = addTerms(many(49), ["x".repeat(65), "y".repeat(64), "late"]);
    expect(result.terms).toHaveLength(50);
    expect(result.tooLong).toEqual(["x".repeat(65)]);
    expect(result.added).toEqual(["y".repeat(64)]);
    expect(result.overflow).toEqual(["late"]);
  });

  it("does not change its input", () => {
    const list = ["a"];
    addTerms(list, ["b"]);
    removeTerm(list, "a");
    restoreTerm(list, "c", 0);
    expect(list).toEqual(["a"]);
  });

  it("removes a word and puts it back in the same place", () => {
    const after = removeTerm(["a", "b", "c"], "B");
    expect(after).toEqual(["a", "c"]);
    expect(restoreTerm(after, "b", 1)).toEqual(["a", "b", "c"]);
  });

  it("does not restore a word twice or beyond the cap", () => {
    expect(restoreTerm(["a", "B"], "b", 0)).toEqual(["a", "B"]);
    expect(restoreTerm(many(50), "b", 0)).toEqual(many(50));
  });

  it("matches regardless of case and spacing", () => {
    expect(hasTerm(["Ross Cadogan"], " ross  cadogan")).toBe(true);
  });

  it.each([undefined, null, "Cadogan", { 0: "a" }, 7])("reads %j from storage as an empty list", value => {
    expect(sanitizeTerms(value)).toEqual([]);
  });

  it("repairs a damaged stored list", () => {
    expect(sanitizeTerms(["  a ", "A", 4, null, "", "x".repeat(70), ...many(60)])).toEqual(["a", ...many(49)]);
  });
});
