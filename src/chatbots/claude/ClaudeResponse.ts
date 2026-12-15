import { AssistantResponse, MessageControls } from "../../dom/MessageElements";
import EventBus from "../../events/EventBus";
import { AddedText, ElementTextStream, InputStreamOptions } from "../../tts/InputStream";
import { TTSControlsModule } from "../../tts/TTSControlsModule";
import { logger } from "../../LoggingModule";

/**
 * Claude-specific utilities and classes for extracting readable text and
 * streaming assistant responses. Isolated here to keep fragile DOM parsing
 * logic cohesive and easy to test in isolation.
 */

// Reusable text extractor so all Claude entry points share filters.
//
// `sr-only` is Tailwind's visually-hidden utility: text present only for screen
// readers. SayPi reads the *visible* response aloud, so sr-only content must be
// skipped. Critically, claude.ai's extended-thinking disclosure mirrors its
// streaming summary headline ("Thinking about…", "Deciphering…") into a sibling
// `span.sr-only` that sits OUTSIDE the `transition-colors` toggle button. Without
// this filter that announcer leaks into the spoken stream — read aloud and
// charged — and, because it cycles through a sequence of headlines while only the
// final one survives into the settled message text, the streamed-vs-message hash
// never matches and the speech is never cached (issue #383).
// The feed mounts this column before any answer words exist. Claude puts
// tool status next to the answer, and a duplicate heading outside the column.
const REPLY_COLUMN = '[data-testid="assistant-message"] > div.flex.flex-col';
export const CLAUDE_RESPONSE_CONTENT = REPLY_COLUMN + ", div[class*='font-claude-response']";
const BLOCKED_CLASSES = new Set(["transition-all", "transition-colors", "code-block__code", "sr-only"]);
const BLOCK_TAGS = new Set(["P", "LI", "BR", "H1", "H2", "H3", "H4", "H5", "H6", "BLOCKQUOTE"]);

export function extractClaudeReadableText(node: Node): string {
  // The host can replace its layout classes mid-answer. The row identity
  // survives that change. Walk through ancestors so a hidden copy of the
  // answer never leaks into either the spoken text or its cache key.
  const feed = node.parentElement?.dataset.testid === "assistant-message";
  const text = readableText(node, feed, !feed);
  return feed ? text.trimEnd() : text;
}

function readableText(node: Node, feed: boolean, insideAnswer: boolean): string {
  let startOfBlock = false;
  if (node.nodeType === Node.ELEMENT_NODE) {
    const el = node as HTMLElement;
    if (el.hasAttribute("hidden") || el.getAttribute("aria-hidden") === "true") return "";
    startOfBlock = feed && !insideAnswer && el.dataset?.replyWords === "true";
    insideAnswer ||= startOfBlock;
    if (el.tagName === "PRE" ||
        (el.classList.contains("ease-out") && el.classList.contains("border-border-300"))) {
      return "";
    }
    for (const cls of el.classList) {
      if (BLOCKED_CLASSES.has(cls)) {
        return "";
      }
    }
  }

  if (node.nodeType === Node.TEXT_NODE) {
    return insideAnswer ? node.textContent ?? "" : "";
  }

  let text = "";
  node.childNodes.forEach((child) => {
    text += readableText(child, feed, insideAnswer);
  });
  if (feed && insideAnswer && (startOfBlock || BLOCK_TAGS.has(node.nodeName)) && (text || node.nodeName === "BR")) {
    return text.trimEnd() + " ";
  }
  return text;
}

export class ClaudeResponse extends AssistantResponse {
  override readonly streamingOnArrival = this.element.dataset.isStreaming === "true";

  get contentSelector(): string {
    return CLAUDE_RESPONSE_CONTENT;
  }

  createTextStream(
    content: HTMLElement,
    options: InputStreamOptions = { includeInitialText: false }
  ): ElementTextStream {
    return new ClaudeTextStream(content, {
      ...options,
      // Voice setup may finish after a short answer. Never replay a row
      // that was already settled when the user opened the thread.
      includeInitialText: this.streamingOnArrival,
    });
  }

  decorateControls(): MessageControls {
    return new ClaudeMessageControls(this, this.ttsControlsModule);
  }

  // Ensure non-streaming reads (e.g., voice intro) match streaming filters
  protected override extractReadableText(content: HTMLElement): string {
    return extractClaudeReadableText(content).trimEnd();
  }
}

export class ClaudeMessageControls extends MessageControls {
  constructor(message: AssistantResponse, ttsControls: TTSControlsModule) {
    super(message, ttsControls);
  }
  protected getExtraControlClasses(): string[] {
    return ["text-sm"];
  }
  getActionBarSelector(): string {
    return '[data-testid="message-actions"][role="toolbar"], div.flex.items-stretch';
  }
}

/**
 * A ClaudeTextBlockCapture is a simplified ElementTextStream that captures Claude's response
 * as a single block of text, rather than as individual paragraphs or list items.
 * This approach is slower than the ClaudeTextStream, but is more reliable and straightforward.
 */
export class ClaudeTextBlockCapture extends ElementTextStream {
  protected _numAdditions: number = 0;
  protected _textProcessedSoFar: string = "";
  private toolUseRoot: HTMLElement | null = null;
  private toolUseActive = false;
  private activeToolElement: HTMLElement | null = null;
  private seenToolElements = new WeakSet<HTMLElement>();
  private static readonly TOOL_CONTAINER_REQUIRED_CLASSES = [
    "rounded-lg",
    "border-0.5",
    "flex",
    "flex-col",
  ];
  private static readonly TOOL_CONTAINER_RECOMMENDED_CLASSES = [
    "border-border-300",
    "my-3",
  ];
  private static readonly TOOL_HEADER_CLASS_TOKEN = "group/row";

  handleMutationEvent(mutation: MutationRecord): void {
    if (mutation.type === "childList") {
      if (mutation.addedNodes.length > 0) {
        const { toolElement, sawRelevantNode } = this.findToolContainerFromAddedNodes(
          mutation.addedNodes as NodeListOf<Node>
        );
        if (toolElement) {
          this.updateToolUseState(toolElement);
        } else if (sawRelevantNode) {
          this.updateToolUseState(null);
        }
      }

      if (mutation.removedNodes.length > 0) {
        this.handleRemovedNodes(mutation.removedNodes as NodeListOf<Node>);
      }
      return;
    }

    if (mutation.type === "characterData") {
      const target = mutation.target;
      const possibleElement =
        target instanceof HTMLElement ? target : target.parentElement;
      if (!possibleElement) {
        return;
      }
      const container = this.findAncestorToolContainer(possibleElement);
      if (container) {
        this.updateToolUseState(container);
      } else if (this.toolUseActive) {
        this.updateToolUseState(null);
      }
    }
  }

  constructor(
    element: HTMLElement,
    options: InputStreamOptions = { includeInitialText: false }
  ) {
    // The generic initial-text reader would include Claude's thinking UI.
    super(element, { ...options, includeInitialText: false });
    const row = element.parentElement;
    if (row && this.isClaudeTextStream(row)) {
      this.toolUseRoot = row;
      if (this.dataIsStreaming(row)) {
        this.readReply();
      } else if (options.includeInitialText) {
        this.readReply(true);
        this.subject.complete();
        this.disconnect();
        return;
      }
    }
    this.refreshToolUseStateFromDom();
  }

  private announced = false;

  private readReply(final = false): void {
    const text = this.getNestedText(this.element).trimEnd();
    if (text && !this.announced) {
      this.announced = true;
      EventBus.emit("saypi:llm:first-token", { text, time: Date.now() });
    }
    this.handleTextAddition(text, final);
  }

  // A single observer owns both the streaming flag and the text. Reading once
  // per delivery catches edits inside text nodes without rescanning per record.
  protected override registerObserver(): void {
    const row = this.element.parentElement;
    if (!row || !this.isClaudeTextStream(row)) return super.registerObserver();

    const connected = row.isConnected;
    let streaming = this.dataIsStreaming(row);
    this.observer = new MutationObserver(records => {
      if (connected && !row.isConnected) {
        this.disconnect();
        return;
      }
      const active = this.dataIsStreaming(row);
      if (!active && !streaming) return;
      const content = this.element.parentElement === row
        ? this.element
        : row.querySelector<HTMLElement>(CLAUDE_RESPONSE_CONTENT);
      if (content && content !== this.element) {
        this.element = content;
        this.refreshToolUseStateFromDom();
      }
      if (content && !content.classList.contains("content")) content.classList.add("content");
      for (const record of records) {
        if (content?.contains(record.target)) this.handleMutationEvent(record);
      }
      if (content) this.readReply(!active);
      streaming = active;
      if (!active) {
        this.subject.complete();
        this.disconnect();
      }
    });
    this.observer.observe(row, {
      childList: true,
      characterData: true,
      subtree: true,
      attributeFilter: ["data-is-streaming"],
    });
  }

  override disconnect(): void {
    super.disconnect();
    this.toolUseRoot = null;
  }

  getNestedText(node: Node): string {
    return extractClaudeReadableText(node);
  }

  dataIsStreaming(element: HTMLElement | null): boolean {
    return (
      element !== null &&
      element.hasAttribute("data-is-streaming") &&
      element.getAttribute("data-is-streaming") === "true"
    );
  }

  override closed(): boolean {
    return super.closed() || !this.dataIsStreaming(this.toolUseRoot);
  }

  isClaudeTextStream(element: HTMLElement | null): boolean {
    return element !== null && element.hasAttribute("data-is-streaming");
  }

  handleTextAddition(allText: string, isFinal: boolean = false): void {
    this._textProcessedSoFar = allText;
    if (isFinal) {
      this.subject.next(new AddedText(allText));
    }
  }

  private updateToolUseState(nextElement: HTMLElement | null): void {
    if (nextElement) {
      if (this.toolUseActive && this.activeToolElement === nextElement) {
        return;
      }

      if (this.seenToolElements.has(nextElement)) {
        return;
      }

      this.toolUseActive = true;
      this.activeToolElement = nextElement;
      this.seenToolElements.add(nextElement);
      const label = this.extractToolLabel(nextElement);
      logger.debug("Detected Claude tool use start", {
        label: label ?? "(unknown tool)",
        element: nextElement,
      });
      this.toolUseSubject.next({
        state: "start",
        label,
        element: nextElement,
      });
      return;
    }

    if (!this.toolUseActive) {
      return;
    }

    const activeLabel = this.activeToolElement
      ? this.extractToolLabel(this.activeToolElement)
      : undefined;
    this.toolUseActive = false;
    this.activeToolElement = null;
    logger.debug("Detected Claude tool use end", {
      label: activeLabel ?? "(unknown tool)",
    });
    this.toolUseSubject.next({ state: "stop" });
  }

  private handleRemovedNodes(removed: NodeListOf<Node>): void {
    if (!this.toolUseActive || !this.activeToolElement) {
      return;
    }
    for (const node of Array.from(removed)) {
      if (node.nodeType !== Node.ELEMENT_NODE) {
        continue;
      }
      const element = node as HTMLElement;
      if (element === this.activeToolElement || element.contains(this.activeToolElement)) {
        this.updateToolUseState(null);
        return;
      }
    }
  }

  private findToolContainerFromAddedNodes(nodes: NodeListOf<Node>): {
    toolElement: HTMLElement | null;
    sawRelevantNode: boolean;
  } {
    const observedRoot = this.getObservedRoot();
    const addedNodes = Array.from(nodes);
    let sawRelevantNode = false;

    for (let i = addedNodes.length - 1; i >= 0; i--) {
      const node = addedNodes[i];
      const element = this.getElementFromNode(node);
      if (!element) {
        continue;
      }

      if (!observedRoot.contains(element)) {
        continue;
      }

      sawRelevantNode = true;
      const toolContainer = this.findAncestorToolContainer(element);
      if (toolContainer) {
        return { toolElement: toolContainer, sawRelevantNode: true };
      }
    }

    return { toolElement: null, sawRelevantNode };
  }

  private getElementFromNode(node: Node): HTMLElement | null {
    if (node.nodeType === Node.ELEMENT_NODE) {
      return node as HTMLElement;
    }
    if (node.nodeType === Node.TEXT_NODE) {
      return (node as Text).parentElement;
    }
    return null;
  }

  private findAncestorToolContainer(start: HTMLElement | null): HTMLElement | null {
    const observedRoot = this.getObservedRoot();
    let current: HTMLElement | null = start;

    while (current && observedRoot.contains(current)) {
      if (this.isToolUseContainer(current)) {
        return current;
      }
      current = current.parentElement;
    }

    return null;
  }

  private getObservedRoot(): HTMLElement {
    return this.toolUseRoot ?? this.element;
  }

  private refreshToolUseStateFromDom(): void {
    const observedRoot = this.getObservedRoot();
    const candidates = Array.from(observedRoot.querySelectorAll("div"));
    let lastTool: HTMLElement | null = null;

    for (const candidate of candidates) {
      if (!(candidate instanceof HTMLElement)) {
        continue;
      }
      if (!this.isToolUseContainer(candidate)) {
        continue;
      }
      lastTool = candidate;
    }

    if (lastTool) {
      this.updateToolUseState(lastTool);
    } else if (this.toolUseActive) {
      this.updateToolUseState(null);
    }
  }

  private isToolUseContainer(element: HTMLElement): boolean {
    const classList = element.classList;
    const hasRequiredClasses = ClaudeTextBlockCapture.TOOL_CONTAINER_REQUIRED_CLASSES.every((cls) =>
      classList.contains(cls)
    );

    if (!hasRequiredClasses) {
      return false;
    }

    const hasRecommendedClasses = ClaudeTextBlockCapture.TOOL_CONTAINER_RECOMMENDED_CLASSES.every((cls) =>
      classList.contains(cls)
    );

    if (!hasRecommendedClasses) {
      return false;
    }

    const headerButton = this.findHeaderButton(element);

    if (!headerButton) {
      return false;
    }

    const headerClass = headerButton.getAttribute("class") ?? "";
    if (!headerClass.includes(ClaudeTextBlockCapture.TOOL_HEADER_CLASS_TOKEN)) {
      return false;
    }

    return true;
  }

  private extractToolLabel(element: HTMLElement): string | undefined {
    const ariaLabel = element.getAttribute("aria-label");
    if (ariaLabel && ariaLabel.trim().length > 0) {
      return ariaLabel.trim();
    }

    const headerButton = this.findHeaderButton(element);

    const textSource = headerButton ?? element;
    const textContent = textSource.textContent?.trim();
    if (!textContent) {
      return undefined;
    }

    const normalized = textContent.replace(/\s+/g, " ").trim();
    if (normalized.length === 0) {
      return undefined;
    }

    return normalized.length > 120 ? `${normalized.slice(0, 117)}...` : normalized;
  }

  private findHeaderButton(element: HTMLElement): HTMLElement | null {
    for (const child of Array.from(element.children)) {
      if (!(child instanceof HTMLElement)) {
        continue;
      }
      if (child.tagName === "BUTTON") {
        return child;
      }
    }
    return null;
  }
}

export class ClaudeTextStream extends ClaudeTextBlockCapture {
  constructor(element: HTMLElement, options: InputStreamOptions = { includeInitialText: false }) {
    super(element, options);
  }
  override handleTextAddition(allText: string, _isFinal: boolean = false): void {
    const unseenText = this.computeUnseenText(allText);
    this._numAdditions++;

    if (!unseenText) {
      return; // some chunks may be empty
    }
    this.subject.next(new AddedText(unseenText));
    this._textProcessedSoFar = allText;
  }

  private computeUnseenText(allText: string): string {
    if (!this._textProcessedSoFar) {
      return allText;
    }

    const indexOfPrevious = allText.indexOf(this._textProcessedSoFar);
    if (indexOfPrevious !== -1) {
      const prefix = allText.slice(0, indexOfPrevious);
      const suffix = allText.slice(indexOfPrevious + this._textProcessedSoFar.length);
      return prefix + suffix;
    }

    let commonPrefixLength = 0;
    const maxComparableLength = Math.min(this._textProcessedSoFar.length, allText.length);
    while (
      commonPrefixLength < maxComparableLength &&
      this._textProcessedSoFar.charAt(commonPrefixLength) === allText.charAt(commonPrefixLength)
    ) {
      commonPrefixLength++;
    }

    return allText.slice(commonPrefixLength);
  }
}
