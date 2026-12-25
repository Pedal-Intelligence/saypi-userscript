import { describe, expect, it } from "vitest";
import { findCorrection, soundsAlike, spokenWords } from "../../src/dictionary/corrections";
import { isCommonEnglish } from "../../src/dictionary/commonWords";

const word = (before: string, after: string, options: { spoken?: string; known?: string[]; language?: string } = {}) =>
  findCorrection({
    before, after,
    spoken: spokenWords(options.spoken ?? before),
    known: options.known ?? [],
    language: options.language ?? "en-GB",
  })?.word ?? null;

describe("offers a corrected name", () => {
  it.each([
    ["I spoke to Cadigan today.", "I spoke to Cadogan today.", "Cadogan"],
    ["Ask cardigan about it", "Ask Cadogan about it", "Cadogan"],
    ["Is this Cadigan's coat?", "Is this Cadogan's coat?", "Cadogan"],
    ["I met “Cadigan” there", "I met “Cadogan” there", "Cadogan"],
    ["dinner with Shivaun, then home", "dinner with Siobhan, then home", "Siobhan"],
    ["I asked cloud to help", "I asked Claude to help", "Claude"],
    ["meet Zoe later", "meet Zoë later", "Zoë"],
    ["see O'Neal now", "see O'Neill now", "O'Neill"],
    ["a talk by Jean-Look now", "a talk by Jean-Luc now", "Jean-Luc"],
  ])("%j", (before, after, expected) => expect(word(before, after)).toBe(expected));

  it("reports what was heard and where the new word ends", () => {
    expect(findCorrection({
      before: "Hi Cadigan!", after: "Hi Cadogan!", spoken: spokenWords("Hi Cadigan!"), known: [], language: "en",
    })).toEqual({ heard: "Cadigan", word: "Cadogan", end: 10 });
  });

  it("copes with a name at the start of a sentence when neither spelling is an everyday word", () => {
    expect(word("Cadigan is late.", "Cadogan is late.")).toBe("Cadogan");
    expect(word("Yes. Cadigan is late.", "Yes. Cadogan is late.")).toBe("Cadogan");
  });

  it("finds the name among other edits", () => {
    expect(word(
      "so i spoke to Cadigan about the plan and he agreed",
      "So I spoke to Cadogan about the new plan and he agreed.",
    )).toBe("Cadogan");
  });

  it("finds a surname fixed together with the first name", () => {
    expect(word("I met Jon Cadigan today", "I met John Cadogan today", { known: ["John"] })).toBe("Cadogan");
  });

  it("ignores text typed before or after the fix", () => {
    expect(word("Tell Cadigan now", "Please tell Tell Cadogan now thanks a lot")).toBe("Cadogan");
  });

  it("works across lines, and in a long draft", () => {
    const filler = "the quick brown fox jumps over the lazy dog ".repeat(300);
    expect(word(`${filler}\nand Cadigan too\n${filler}`, `${filler}\nand Cadogan too\n${filler}`)).toBe("Cadogan");
  });
});

describe("offers jargon and brands", () => {
  it.each([
    ["push it to Github today", "push it to GitHub today", "GitHub"],
    ["push it to get hub today", "push it to GitHub today", null], // two words became one
    ["Github is down", "GitHub is down", "GitHub"],
    ["the sequel query is slow", "the SQL query is slow", "SQL"],
    ["call the api today", "call the API today", "API"],
    ["on a K8 cluster", "on a K8s cluster", "K8s"],
    ["run mpm install", "run npm install", "npm"],
    ["we use nodejs here", "we use Node.js here", "Node.js"],
    ["my iphone is dead", "my iPhone is dead", "iPhone"],
  ])("%j to %j", (before, after, expected) => expect(word(before, after)).toBe(expected));
});

describe("stays silent about ordinary editing", () => {
  it.each([
    ["no change", "I met Cadogan", "I met Cadogan"],
    ["a cleared field", "I met Cadigan", "  "],
    ["a common homophone", "I went their today", "I went there today"],
    ["a homophone at the start", "Their is one", "There is one"],
    ["another homophone at the start", "Weather or not", "Whether or not"],
    ["a plain typo fix", "a big hose here", "a big house here"],
    ["a sentence capital", "hello there", "Hello there"],
    ["a mid-sentence capital", "on monday morning", "on Monday morning"],
    ["a name that only gains its capital", "ask cadogan first", "ask Cadogan first"],
    ["a capitalised everyday word", "the plain English", "the Plain English"],
    ["emphasis", "do not go", "do NOT go"],
    ["emphasis on an odd word", "that is GREAT awful STUFF", "that is GREAT OFFAL STUFF"],
    ["a plural", "the Cadogan are here", "the Cadogans are here"],
    ["a possessive", "the Cadogan house", "the Cadogan's house"],
    ["a deleted ending", "meet Cadogans today", "meet Cadogan today"],
    ["half a deleted word", "meet Cadigan today", "meet Cad today"],
    ["a change of mind", "send it to Bartholomew now", "send it to Lucy now"],
    ["a word for several", "meet the man in the hat today", "meet Cadogan today"],
    ["several for a word", "meet Cadigan today", "meet Kay Doe Gan today"],
    ["punctuation", "Yes Cadogan I will", "Yes, Cadogan, I will."],
    ["swapped word order", "Cadigan met Siobhan", "Siobhan met Cadigan"],
    ["a slip of the shift key", "over the hill", "over tHe hill"],
    ["a number", "at 15 today", "at 50 today"],
    ["an amount", "it is 15kg now", "it is 50kg now"],
    ["digits added to a word", "say hunter now", "say Hunter2 now"],
    ["a hum", "well hm then", "well hmm then"],
  ])("%s", (_name, before, after) => expect(word(before, after)).toBeNull());

  it("never offers anything shaped like an address, code or password", () => {
    for (const after of ["Ross@Cadogan.ie", "https://Cadogan.ie", "Cadogan.ie", "Cadog4n!x9", "Cadigan1234", "AB12CDE3",
      "Cad_ogan", "C:\\Cadigan", "Cadigan/", "a1b2c3d4"]) {
      const offered = word("write to Cadigan today", `write to ${after} today`);
      expect(offered === null || /^[A-Za-z]+$/.test(offered), `${after}: ${offered}`).toBe(true);
    }
    expect(word("write to Cadigan today", `write to Cadigan${"n".repeat(60)}A today`)).toBeNull();
  });

  it("ignores a word the user typed and dictation did not", () => {
    expect(word("I met Cadigan yesterday evening", "I met Cadogan yesterday evening", { spoken: "yesterday evening" })).toBeNull();
  });

  it("ignores a word already remembered or already offered", () => {
    expect(word("I met Cadigan", "I met Cadogan", { known: ["cadogan"] })).toBeNull();
  });

  it("ignores a rewrite", () => {
    const old = Array.from({ length: 300 }, (_, i) => `old${i}`).join(" ");
    const now = Array.from({ length: 300 }, (_, i) => `new${i}`).join(" ");
    expect(word(`a ${old} Cadigan b`, `a ${now} Cadogan b`)).toBeNull();
  });

  it("gives up quickly on an enormous document", () => {
    const text = "word ".repeat(200_000);
    const started = performance.now();
    expect(word(`${text}Cadigan`, `${text}Cadogan`, { spoken: "Cadigan" })).toBeNull();
    expect(performance.now() - started).toBeLessThan(1000);
  });
});

describe("knows when a capital letter means nothing", () => {
  it("in a heading", () => {
    expect(word("My Lovely Big Hose Party", "My Lovely Big House Party")).toBeNull();
    expect(word("The Smart Stationary Guide", "The Smart Stationery Guide")).toBeNull();
  });

  it("in German, where every noun has one", () => {
    expect(word("das ist mein Haus hier", "das ist mein Haut hier", { language: "de" })).toBeNull();
    expect(word("ich nutze Github gern", "ich nutze GitHub gern", { language: "de-AT" })).toBe("GitHub");
  });

  it("at the start of a sentence in a language we have no word list for", () => {
    expect(word("Cadigan arrive.", "Cadogan arrive.", { language: "fr" })).toBeNull();
    expect(word("Demain Cadigan arrive.", "Demain Cadogan arrive.", { language: "fr" })).toBe("Cadogan");
    expect(word("Cadigan arrive.", "Cadogan arrive.", { language: "" })).toBeNull();
  });

  it("in scripts without capitals", () => {
    expect(word("我见到了卡迪根 今天", "我见到了卡多根 今天", { language: "zh" })).toBeNull();
    expect(word("قابلت كاديغان اليوم", "قابلت كادوغان اليوم", { language: "ar" })).toBeNull();
  });

  it("but still helps with cased scripts other than Latin", () => {
    expect(word("я видел Кадиган вчера", "я видел Кадоган вчера", { language: "ru" })).toBe("Кадоган");
  });
});

describe("what sounds alike", () => {
  it.each([["Cadigan", "Cadogan"], ["Shivaun", "Siobhan"], ["sequel", "SQL"], ["cloud", "Claude"], ["quad", "Claude"]])(
    "%s and %s do", (a, b) => expect(soundsAlike(a, b)).toBe(true));
  it.each([["Bartholomew", "Lucy"], ["table", "Cadogan"], ["it", "Cadogan"]])(
    "%s and %s do not", (a, b) => expect(soundsAlike(a, b)).toBe(false));
});

describe("everyday words", () => {
  it.each(["their", "There", "stations", "running", "happily", "it’s", "making", "stories"])(
    "%s", value => expect(isCommonEnglish(value)).toBe(true));
  it.each(["Cadogan", "Siobhan", "GitHub", "kubectl"])(
    "not %s", value => expect(isCommonEnglish(value)).toBe(false));
});
