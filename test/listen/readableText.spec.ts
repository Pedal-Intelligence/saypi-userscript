import { afterEach, describe, expect, it } from "vitest";
import { articleReading, cleanForSpeech, selectedReading } from "../../src/listen/readableText";

const LONG = "This sentence is long enough to count as part of a story, and it goes on for a little while. ".repeat(2).trim();

function page(html: string, lang = "en-IE") {
  document.documentElement.lang = lang;
  document.body.innerHTML = html;
}
function select(from: Node, to = from, start = 0, end = to.nodeType === 3 ? (to as Text).length : to.childNodes.length) {
  const range = document.createRange();
  range.setStart(from, start);
  range.setEnd(to, end);
  window.getSelection()!.removeAllRanges();
  window.getSelection()!.addRange(range);
}
const find = (selector: string) => document.querySelector(selector)!;
afterEach(() => { window.getSelection()!.removeAllRanges(); document.body.innerHTML = ""; });

describe("cleaning text for speech", () => {
  it.each([
    ["See https://www.example.com/a/b?c=1#d, or www.saypi.ai.", "See example.com, or saypi.ai."],
    ["Mail <https://user:pass@example.com:8080/x> now", "Mail example.com> now"],
    ["(https://example.com/a)", "(example.com)"],
    ["It rained.[12] It\u00adpoured [3].", "It rained. Itpoured."],
    ["  one \u00a0 two \n\n  three ", "one two\nthree"],
    ["An array[index] stays", "An array[index] stays"],
  ])("%s", (text, expected) => expect(cleanForSpeech(text)).toBe(expected));
});

describe("the selected text", () => {
  it("is exactly what was selected, by paragraph and in the page's language", () => {
    page("<p>First <b>bold</b> part.</p><p>Second\n   part.</p>", "fr-CA");
    select(find("p").firstChild!, find("p + p").firstChild!, 2, 6);
    expect(selectedReading()).toEqual({ paragraphs: ["rst bold part.", "Second"], lang: "fr" });
  });

  it("uses the language of the passage itself", () => {
    page('<div lang="de"><p>Guten Tag.</p></div>');
    select(find("p"));
    expect(selectedReading()?.lang).toBe("de");
  });

  it("leaves out code, menus, buttons, hidden text and footnote marks", () => {
    page(`<div id="all"><p>Before<sup><a href="#n">1</a></sup>.</p><pre>let x = 1;</pre><nav><a>Home</a></nav>
      <p style="display:none">hidden</p><p style="visibility:hidden">invisible</p><button>Share</button>
      <span style="position:absolute;clip:rect(0px, 0px, 0px, 0px)">skip link</span>
      <p>Use <code>npm</code> after<br>that.</p></div>`);
    select(find("#all"));
    expect(selectedReading()?.paragraphs).toEqual(["Before.", "Use npm after\nthat."]);
  });

  it("still reads code or a menu if that is all that was selected", () => {
    page("<pre>let x = 1;</pre>");
    select(find("pre").firstChild!);
    expect(selectedReading()?.paragraphs).toEqual(["let x = 1;"]);
  });

  it("reads from a text box, but never from a sensitive field", () => {
    page('<textarea>Dear Ann,\nhello there</textarea><input name="cardNumber" value="4111 secret">');
    const box = find("textarea") as HTMLTextAreaElement;
    box.focus();
    box.setSelectionRange(5, 15);
    expect(selectedReading()?.paragraphs).toEqual(["Ann,", "hello"]);
    const card = find("input") as HTMLInputElement;
    card.focus();
    card.select();
    expect(selectedReading("4111 secret")).toBeUndefined();
  });

  it("is nothing for a bare caret or a picture", () => {
    page("<p>Text</p><div><img></div>");
    expect(selectedReading()).toBeUndefined();
    select(find("p").firstChild!, find("p").firstChild!, 1, 1);
    expect(selectedReading()).toBeUndefined();
    select(find("div"));
    expect(selectedReading()).toBeUndefined();
  });

  it("falls back on the browser's account in an embedded frame, except for bare numbers", () => {
    page("<iframe></iframe>");
    expect(selectedReading("Words in a frame")?.paragraphs).toEqual(["Words in a frame"]);
    expect(selectedReading("4111 1111 1111 1111")).toBeUndefined();
  });
});

describe("the main text of a page", () => {
  it("is the article with its headline, without what surrounds it", () => {
    page(`<header><h1>The headline</h1></header><nav><p>${LONG} menu</p></nav>
      <article><p>${LONG}</p><ul><li><a>Related one</a></li><li><a>Related two</a></li><li><a>Related three</a></li></ul>
      <ul><li>A real point</li></ul><aside>Advert</aside><p>${LONG}</p><div class="comments"><p>${LONG}</p></div></article>
      <footer><p>${LONG}</p></footer>`);
    expect(articleReading(1e5)).toEqual({ paragraphs: ["The headline", LONG, "A real point", LONG], lang: "en" });
  });

  it("is found by its paragraphs when the page doesn't mark it", () => {
    page(`<div id="side"><p>${LONG}</p></div><div id="story"><p>${LONG}</p><p>${LONG}</p><p>${LONG}</p></div>`);
    expect(articleReading(1e5)?.paragraphs).toEqual([LONG, LONG, LONG]);
  });

  it("isn't one teaser among many", () => {
    page(`<main>${`<article><p>${LONG}</p></article>`.repeat(3)}</main>`);
    expect(articleReading(1e5)?.paragraphs).toHaveLength(3);
  });

  it("is nothing on a page without a story, and never a draft", () => {
    page("<main><p>Sign in</p></main>");
    expect(articleReading(1e5)).toBeUndefined();
    page(`<main><div contenteditable="true"><p>${LONG}</p><p>${LONG}</p></div></main>`);
    expect(articleReading(1e5)).toBeUndefined();
  });

  it("stops looking once it has enough", () => {
    page(`<main>${`<p>${LONG}</p>`.repeat(50)}</main>`);
    expect(articleReading(LONG.length * 4)!.paragraphs.length).toBeLessThan(8);
  });
});
