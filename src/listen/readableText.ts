import { focusedElement, isFrame } from "../voice-edit/selection";
import { isSensitiveField } from "../voice-edit/sensitiveField";

/** Paragraphs to read out, already cleaned up for speech. */
export interface Reading {
  paragraphs: string[];
  /** A primary language subtag, such as "en". */
  lang: string;
}

// Controls and media, not prose. Code is noise when read aloud.
const NOT_PROSE = "script, style, noscript, template, svg, math, canvas, video, audio, iframe, object, embed, picture, " +
  "button, select, textarea, input, dialog:not([open]), pre, div.highlight, [role=button], [role=menu], [role=toolbar], [role=tablist], " +
  "[hidden], [aria-hidden=true], [contenteditable]:not([contenteditable=false]), [class^=saypi-], " +
  // Footnote markers
  "sup:has(a), [role=doc-noteref]";
const NAVIGATION = "nav, aside, footer, [role=navigation], [role=complementary], [role=contentinfo], [role=banner], [role=search], " +
  "#comments, .comments, #disqus_thread";
const LINK_LIST_SHARE = 0.7;
const MIN_ARTICLE = 250;

/** Text only for screen readers, or parked off screen, isn't what the user sees. */
function isHidden(element: Element, style: CSSStyleDeclaration): boolean {
  if (style.display === "none") return true;
  if (style.position !== "absolute" && style.position !== "fixed") return false;
  return /^rect\(/.test(style.clip) || /^inset\((50|100)%/.test(style.clipPath) ||
    (parseFloat(style.width) <= 1 && style.overflow === "hidden");
}

/** A list of links is a menu or "related stories", wherever it sits. */
function isLinkList(element: Element): boolean {
  if (!element.matches("ul, ol")) return false;
  const links = [...element.querySelectorAll("a")];
  const length = (element.textContent ?? "").trim().length;
  return links.length > 2 && links.reduce((sum, link) => sum + (link.textContent ?? "").trim().length, 0) > length * LINK_LIST_SHARE;
}

/**
 * The visible prose under `root`, one entry per block. `skip` is only tested on
 * the way down, so someone who selects text inside a code block or a menu, and
 * nothing else, still hears it.
 */
function collect(root: Node, { range, skip, enough = Infinity }: { range?: Range; skip: string; enough?: number }): string[] {
  const blocks: string[] = [];
  let current = "";
  let length = 0;
  const endBlock = () => {
    const text = cleanForSpeech(current);
    if (text) {
      blocks.push(text);
      length += text.length;
    }
    current = "";
  };

  const visit = (node: Node, parentVisible: boolean) => {
    if (length >= enough || range && !range.intersectsNode(node)) return;
    if (node.nodeType === Node.TEXT_NODE) {
      if (!parentVisible) return;
      let text = (node as Text).data;
      if (range?.endContainer === node) text = text.slice(0, range.endOffset);
      if (range?.startContainer === node) text = text.slice(range.startOffset);
      // Source line breaks are only spaces, except where the page shows them.
      const { whiteSpace } = window.getComputedStyle(node.parentElement!);
      current += /^(pre|break-spaces)/.test(whiteSpace) ? text : text.replace(/\s+/g, " ");
      return;
    }
    if (!(node instanceof Element)) return;
    let block = false;
    let visible = parentVisible;
    if (node !== root) {
      if (node.matches("br")) {
        current += "\n";
        return;
      }
      const style = window.getComputedStyle(node);
      if (node.matches(skip) || isHidden(node, style) || isLinkList(node) && !range) return;
      visible = style.visibility !== "hidden" && style.visibility !== "collapse";
      block = !/^(inline|contents|ruby)/.test(style.display || "inline");
      if (style.display === "table-cell") {
        block = false;
        current += " ";
      }
      // A block of code that isn't in a <pre>.
      if (block && node.matches("code")) return;
    }
    if (block) endBlock();
    node.childNodes.forEach(child => visit(child, visible));
    if (block) endBlock();
  };
  visit(root, true);
  endBlock();
  return blocks;
}

/** Say "example.com", not every letter of a long address, and drop leftover symbols. */
export function cleanForSpeech(text: string): string {
  return text
    .replace(/[\u00ad\u200b\u2060\ufeff]/g, "")
    .replace(/<?\b(?:https?:\/\/|www\.)[^\s<>]+/gi, address => {
      const [, punctuation] = /([.,;:!?)\]}»”’'"]*)$/.exec(address)!;
      const site = /^<?(?:https?:\/\/)?(?:[^/@\s]*@)?(?:www\.)?([^/:?#\s]+)/i.exec(address.slice(0, address.length - punctuation.length));
      return (site?.[1] ?? "") + punctuation;
    })
    // Numbered citations, such as [12], and Wikipedia's [citation needed] links.
    .replace(/\s?\[\d{1,3}\]/g, "")
    .replace(/[^\S\n]+/g, " ")
    .replace(/ ?\n\s*/g, "\n")
    .trim();
}

/** Something a voice could say. */
const isSpeakable = (paragraph: string) => /[\p{L}\p{N}]/u.test(paragraph);

function languageOf(node: Node | null | undefined): string {
  const element = node instanceof Element ? node : node?.parentElement;
  const declared = element?.closest("[lang]")?.getAttribute("lang") || document.documentElement.lang;
  return /^([a-z]{2,3})(?:[-_]|$)/i.exec(declared.trim())?.[1].toLowerCase() ?? "en";
}

const reading = (paragraphs: string[], node?: Node | null): Reading =>
  ({ paragraphs: paragraphs.filter(isSpeakable), lang: languageOf(node) });

/** Plain text, from a text box or an embedded frame. */
const fromPlainText = (text: string, node?: Node | null) => reading(text.split(/\n+/).map(cleanForSpeech), node);

/**
 * What the user has selected, or undefined if nothing is. A password, payment
 * or code field is never read. `reported` is the browser's own account of the
 * selection, for the places we can't look into.
 */
export function selectedReading(reported = ""): Reading | undefined {
  const focused = focusedElement();
  if (isSensitiveField(focused)) return undefined;

  if (focused instanceof HTMLTextAreaElement || focused instanceof HTMLInputElement) {
    let selected = "";
    // Reading the selection of a checkbox or a date throws in some browsers.
    try { selected = focused.value.slice(focused.selectionStart ?? 0, focused.selectionEnd ?? 0); } catch {}
    if (selected.trim()) return spoken(fromPlainText(selected, focused));
  }

  const selection = isFrame(focused) ? null : window.getSelection();
  if (selection?.rangeCount && !selection.isCollapsed) {
    const range = selection.getRangeAt(0);
    const { commonAncestorContainer: root } = range;
    const inside = root instanceof Element ? root : root.parentElement;
    if (isSensitiveField(inside)) return undefined;
    const found = spoken(reading(collect(root, { range, skip: `${NOT_PROSE}, ${NAVIGATION}` }), root));
    if (found) return found;
  }
  // A card number typed into an embedded payment form has no letters in it.
  return /\p{L}/u.test(reported) ? spoken(fromPlainText(reported)) : undefined;
}

const spoken = (found: Reading) => found.paragraphs.length ? found : undefined;
const lengthOf = (paragraphs: string[]) => paragraphs.reduce((sum, paragraph) => sum + paragraph.length, 0);

/** How much running text sits directly in a container's paragraphs. */
const proseIn = (element: Element) =>
  [...element.querySelectorAll("p")].reduce((sum, { textContent }) => {
    const { length } = (textContent ?? "").trim();
    return length > 40 ? sum + length : sum;
  }, 0);

const longest = (elements: Iterable<Element>) =>
  [...elements].map(element => ({ element, prose: proseIn(element) })).sort((a, b) => b.prose - a.prose)[0];

/** The part of the page that holds the story: what the page says it is, else the parent of most of its paragraphs. */
function articleRoot(): Element | undefined {
  const body = longest(document.querySelectorAll("[itemprop~=articleBody]"));
  if (body?.prose) return body.element;
  const main = document.querySelector("main, [role=main]");
  const articles = [...document.querySelectorAll("article, [role=article]")];
  const article = longest(articles);
  // One of many similar articles is a teaser on a front page, or a comment.
  if (article?.prose && article.prose > articles.reduce((sum, other) => sum + (other.contains(article.element) || article.element.contains(other) ? 0 : proseIn(other)), 0)) {
    return article.element;
  }
  if (main && proseIn(main)) return main;

  const scores = new Map<Element, number>();
  for (const { parentElement: parent, textContent } of document.querySelectorAll("p")) {
    const { length } = (textContent ?? "").trim();
    if (!parent || length < 40) continue;
    scores.set(parent, (scores.get(parent) ?? 0) + length);
    const above = parent.parentElement;
    if (above && above !== document.documentElement) scores.set(above, (scores.get(above) ?? 0) + length / 2);
  }
  return [...scores].sort((a, b) => b[1] - a[1])[0]?.[0] ?? main ?? undefined;
}

/** The main text of the page, or undefined if it has none to speak of. `enough` characters is enough. */
export function articleReading(enough: number): Reading | undefined {
  const root = articleRoot();
  if (!root) return undefined;
  const paragraphs = collect(root, { skip: `${NOT_PROSE}, ${NAVIGATION}`, enough }).filter(isSpeakable);
  if (lengthOf(paragraphs) < MIN_ARTICLE) return undefined;
  const title = document.querySelector("h1");
  if (title && !root.contains(title)) {
    const heading = collect(title, { skip: NOT_PROSE }).join(" ");
    if (isSpeakable(heading)) paragraphs.unshift(heading);
  }
  return reading(paragraphs, root);
}
