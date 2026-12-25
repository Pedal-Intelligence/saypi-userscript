import { JOURNEY_ENABLED } from "./journey/contract";
import { journeyStep } from "./journey/client";
import {
  createDictationMachine,
  DictationTranscribedEvent,
  DictationSpeechStoppedEvent,
  DictationAudioConnectedEvent,
  DictationSessionAssignedEvent,
} from "./state-machines/DictationMachine";
import { canDictateInto, dictationFieldSelector, isEditingHost, isVisiblyRendered, readDictationField } from "./text-insertion/dictationField";
import { formattingParent } from "./text-insertion/captureTextRun";
import { createActor } from "xstate";
import EventBus from "./events/EventBus.js";
import { IconModule } from "./icons/IconModule";
import { logger, logStateTransitions } from "./LoggingModule.js";
import getMessage from "./i18n";
import { isDictationOverlay, isOverlayAction, positionDictationOverlay } from "./ui/dictationOverlay";
import { editorMicPosition } from "./ui/editorMicPosition";
import { offerDictationCopy } from "./ui/DictationCopyNotice";
import { ChatbotIdentifier } from "./chatbots/ChatbotIdentifier";
import { watchCorrections } from "./dictionary/correctionWatcher";

const microphoneSize = 28;

function focusedField(): Element | null {
  let focused = document.activeElement;
  while (focused?.shadowRoot?.activeElement) focused = focused.shadowRoot.activeElement;
  return focused;
}

function unsupportedComponentEditor(element: HTMLElement): boolean {
  return element.getRootNode() instanceof window.ShadowRoot && isEditingHost(element);
}

interface DictationTarget {
  element: HTMLElement;
  button: HTMLElement;
  component?: ShadowRoot;
  stopPositioning?: () => void;
  marginClear?: () => boolean;
  machine?: any;
  originalPlaceholder?: string; // Store original placeholder text
}

function formOwner(element: HTMLElement): HTMLFormElement | null {
  // The form attribute can associate a field with a non-ancestor form.
  if ("form" in element && (element.form instanceof window.HTMLFormElement || element.hasAttribute("form"))) {
    return element.form as HTMLFormElement | null;
  }
  const form = element.closest("form");
  const root = element.getRootNode();
  return !form && root instanceof window.ShadowRoot && root.host instanceof HTMLElement
    ? formOwner(root.host) : form;
}

// A host overlay can intercept clicks even when the button still has a layout box.
function canPressMicrophone(button: HTMLElement): boolean {
  if (!document.elementFromPoint) return true;
  const { left, top, width, height } = button.getBoundingClientRect();
  return button.contains(document.elementFromPoint(left + width / 2, top + height / 2));
}

// Both the field and the out-of-form Stop button must survive a handoff.
// A detached input has already forgotten its previous form owner.
function canKeepRecording({ element, button }: DictationTarget, visible = isVisiblyRendered(element)): boolean {
  return visible && element.isConnected && canDictateInto(element) &&
    button.isConnected && button.parentNode === document.body &&
    !button.matches(':disabled, [inert], [hidden], [aria-disabled="true" i]') &&
    button.style.display !== "none" && button.style.visibility !== "hidden" &&
    isVisiblyRendered(button);
}

export class UniversalDictationModule {
  private static instance: UniversalDictationModule;
  private components = new Map<ShadowRoot, MutationObserver>();
  private observer: MutationObserver | null = null;
  private decoratedElements = new Map<HTMLElement, DictationTarget>();
  private currentActiveTarget: DictationTarget | null = null;
  private recordingForm: HTMLFormElement | null = null;
  private controlObserver: MutationObserver | null = null;
  private mousedownHandler: ((event: Event) => void) | null = null;
  private focusinHandler: ((event: Event) => void) | null = null;
  private messageListener: ((message: any, sender: chrome.runtime.MessageSender, sendResponse: (response?: any) => void) => void) | null = null;

  private stopWatchingCorrections: (() => void) | null = null;

  private readonly stopForNavigation = () => this.stopDictation();
  private readonly stopWhenHidden = () => {
    if (document.hidden) this.stopDictation();
  };

  private constructor() {
    this.setupEventListeners();
  }

  public static getInstance(): UniversalDictationModule {
    if (!UniversalDictationModule.instance) {
      UniversalDictationModule.instance = new UniversalDictationModule();
    }
    return UniversalDictationModule.instance;
  }

  public initialize(): void {
    console.log("Initializing Universal Dictation Module");
    this.startObserving();
    this.decorateExistingElements();
    this.trackFocusedField();
    this.stopWatchingCorrections ??= watchCorrections();
    
    // Emit event to signal that dictation capabilities are needed
    // This will trigger audio module startup for non-chatbot pages
    EventBus.emit("saypi:dictation:initialized");
  }

  public destroy(): void {
    if (this.observer) {
      this.observer.disconnect();
      this.observer = null;
    }
    
    this.stopWatchingCorrections?.();
    this.stopWatchingCorrections = null;
    this.releaseDetachedComponents(true);
    window.removeEventListener("beforeunload", this.stopForNavigation);
    window.removeEventListener("pagehide", this.stopForNavigation);
    document.removeEventListener("visibilitychange", this.stopWhenHidden);
    // Remove global event listeners
    if (this.mousedownHandler) {
      document.removeEventListener("mousedown", this.mousedownHandler, true);
      this.mousedownHandler = null;
    }
    
    if (this.focusinHandler) {
      document.removeEventListener("focusin", this.focusinHandler, true);
      this.focusinHandler = null;
    }
    
    // Remove message listener
    if (this.messageListener) {
      chrome.runtime.onMessage.removeListener(this.messageListener);
      this.messageListener = null;
    }
    
    this.cleanupAllElements();
  }

  private stopIfFormChanged(): void {
    if (this.currentActiveTarget && formOwner(this.currentActiveTarget.element) !== this.recordingForm) {
      this.stopDictation();
    }
  }

  private startObserving(): void {
    this.observer = new MutationObserver((mutations) => {
      this.stopIfFormChanged();
      mutations.forEach((mutation) => {
        if (mutation.type === "attributes") {
          const field = mutation.target;
          if (!(field instanceof HTMLElement) || !field.isConnected) return;
          // A disabled fieldset locks its descendants except the first legend.
          // Let the browser resolve that inheritance via :disabled.
          if (mutation.attributeName === "inert") {
            this.findAndDecorateInputs(field);
            for (const root of this.components.keys()) this.reconcileComponent(root);
          } else if (field.tagName === "FIELDSET" && mutation.attributeName === "disabled") {
            this.findAndDecorateInputs(field);
          } else if (!this.isExcludedSite() && (this.decoratedElements.has(field) || field.matches(dictationFieldSelector))) {
            this.reconcileField(field);
          }
          return;
        }

        [...mutation.addedNodes]
          .filter((node) => node instanceof HTMLElement)
          .forEach((node) => {
            const addedElement = node as HTMLElement;
            this.findAndDecorateInputs(addedElement);
          });

        [...mutation.removedNodes]
          .filter((node) => node instanceof HTMLElement)
          .forEach((node) => {
            const removedElement = node as HTMLElement;
            this.cleanupRemovedElements(removedElement);
          });
      });
    });

    this.observer.observe(document.documentElement, {
      childList: true,
      subtree: true,
      // Also react when a node BECOMES contenteditable in place (#502).
      attributes: true,
      attributeFilter: ["contenteditable", "maxlength", "type", "readonly", "disabled", "aria-readonly", "aria-disabled", "inert", "form"],
    });
  }

  // Document focus stops at the host. Discover only open components a
  // user actually enters, without scanning or patching any custom elements.
  private trackFocusedField(): void {
    let field = document.activeElement;
    if (this.isExcludedSite()) return;
    while (field?.shadowRoot) {
      const root: ShadowRoot = field.shadowRoot;
      if (!this.components.has(root)) {
        const observer = new MutationObserver(records => {
          this.stopIfFormChanged();
          // A lock in this tree also affects fields inside nested components.
          if (records.some(record => record.attributeName === "inert")) {
            for (const component of this.components.keys()) this.reconcileComponent(component);
          } else {
            this.reconcileComponent(root);
          }
        });
        observer.observe(root, {
          subtree: true, childList: true, attributes: true,
          attributeFilter: ["maxlength", "type", "readonly", "disabled", "aria-readonly", "aria-disabled", "inert", "form"],
        });
        this.components.set(root, observer);
        if (this.focusinHandler) root.addEventListener("focusin", this.focusinHandler, true);
      }
      field = root.activeElement;
    }
    // A framework can append a field and focus it before the observer runs.
    // Only the focus event can route a live session. Decoration alone cannot.
    if (!(field instanceof HTMLElement) || unsupportedComponentEditor(field) ||
        !field.matches(dictationFieldSelector) || !canDictateInto(field)) return;
    this.reconcileField(field);
    const target = this.decoratedElements.get(field);
    if (target && this.currentActiveTarget && this.currentActiveTarget !== target) {
      this.switchDictationTarget(target);
    }
  }

  private reconcileComponent(root: ShadowRoot): void {
    this.releaseDetachedComponents();
    if (!this.components.has(root)) return;
    for (const [field, target] of this.decoratedElements) {
      if (target.component !== root) continue;
      if (field.getRootNode() !== root) {
        this.cleanupElement(field);
      } else if (!canDictateInto(field)) {
        this.reconcileField(field);
      }
    }
    const field = root.activeElement;
    if ((field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement) &&
        canDictateInto(field) && !this.decoratedElements.has(field)) this.reconcileField(field);
  }

  private releaseDetachedComponents(all = false): void {
    for (const [root, observer] of this.components) {
      if (!all && root.host.isConnected) continue;
      observer.disconnect();
      if (this.focusinHandler) root.removeEventListener("focusin", this.focusinHandler, true);
      this.components.delete(root);
      for (const [element, target] of this.decoratedElements) {
        if (target.component === root) this.cleanupElement(element);
      }
    }
  }

  private decorateExistingElements(): void {
    // A field that is already focused gets its button shown by decorateInput(),
    // whichever path decorates it — the initial scan or the observer (#558).
    this.findAndDecorateInputs(document.body);
  }

  private findAndDecorateInputs(searchRoot: Element): void {
    // Skip if we're on pi.ai or claude.ai (they have their own dictation)
    if (this.isExcludedSite()) {
      return;
    }

    // A bare input added by an editor is the root, not a descendant (#502).
    if (searchRoot instanceof HTMLElement && searchRoot.matches(dictationFieldSelector)) {
      this.reconcileField(searchRoot);
    }
    searchRoot.querySelectorAll(dictationFieldSelector).forEach((input) => {
      if (input instanceof HTMLElement) this.reconcileField(input);
    });
  }

  private reconcileField(element: HTMLElement): void {
    if (!canDictateInto(element)) {
      this.cleanupElement(element);
    } else if (!this.decoratedElements.has(element)) {
      this.decorateInput(element);
    }
  }

  private isExcludedSite(): boolean {
    return ChatbotIdentifier.isInChatMode();
  }

  private decorateInput(inputElement: HTMLElement): void {
    try {
      const dictationButton = this.createDictationButton(inputElement);
      const root = inputElement.getRootNode();
      const target: DictationTarget = {
        component: root instanceof window.ShadowRoot ? root : undefined,
        element: inputElement,
        button: dictationButton,
      };

      this.decoratedElements.set(inputElement, target);
      this.setupInputEventListeners(target);

      // A field the host focused before we decorated it will never emit another
      // `focus` event, so the listener just wired up can't reveal the button —
      // check at decoration time instead (#558). Deliberately not routed through
      // the listener's showButton(), which would also switch an active dictation
      // target; decoration is not a user focus gesture.
      if (focusedField() === inputElement) {
        this.showMicrophone(target);
      }

      console.debug("Decorated input element with dictation button:", inputElement);
    } catch (error) {
      console.warn("Failed to decorate input element:", error);
    }
  }

  private createDictationButton(inputElement: HTMLElement): HTMLElement {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "saypi-dictation-button";
    button.setAttribute("aria-label", "Start dictation");
    button.setAttribute("aria-keyshortcuts", "F2");
    button.setAttribute("title", "Start dictation with Say, Pi (F2 to focus)");
    button.style.cssText = `
      position: fixed;
      margin: 0;
      z-index: 9999;
      width: ${microphoneSize}px;
      height: ${microphoneSize}px;
      border: none;
      border-radius: 6px;
      background: transparent;
      cursor: pointer;
      display: none;
      align-items: center;
      justify-content: center;
      padding: 0;
      transform: translateY(-50%);
    `;

    // Add bubble icon - sized to fill button (idle state: black & white)
    const bubbleIcon = IconModule.bubbleBw.cloneNode(true) as SVGElement;
    bubbleIcon.setAttribute("width", "100%");
    bubbleIcon.setAttribute("height", "100%");
    bubbleIcon.style.cssText = `
      transition: all 0.2s ease;
      filter: drop-shadow(0 2px 4px rgba(0,0,0,0.2));
    `;
    button.appendChild(bubbleIcon);

    // Add hover effects for idle state
    button.addEventListener("mouseenter", () => {
      bubbleIcon.style.transform = "scale(1.1)";
    });

    button.addEventListener("mouseleave", () => {
      bubbleIcon.style.transform = "scale(1)";
    });

    // Add to document body for viewport positioning
    document.body.appendChild(button);

    return button;
  }

  private showMicrophone(target: DictationTarget): void {
    const { element, button } = target;
    if (target.stopPositioning) return;
    button.style.display = "flex";

    // Only the shown field needs tracking. A layout shift can move it
    // without resizing it, scrolling, or changing the visible fraction.
    let last: DOMRectReadOnly | undefined;
    let frame: number | undefined;
    let nextControlCheck = 0;
    let fieldVisible = false;
    let placedWhileRecording = false;
    const follow = (now: number) => {
      // Opacity can change without a resize or blur. Only check the field
      // already being tracked. Only an external slot can be taken by
      // a newly revealed neighbour without a change inside the editor.
      if (now >= nextControlCheck) {
        nextControlCheck = now + 200;
        const visible = isVisiblyRendered(element);
        if (this.currentActiveTarget === target && (!canKeepRecording(target, visible) || !canPressMicrophone(button))) {
          this.stopDictation();
          if (target.stopPositioning !== stop) return;
        }
        if (visible !== fieldVisible || (visible && target.marginClear?.() === false)) return refresh();
      }
      const rect = element.getBoundingClientRect();
      if (!last || (placedWhileRecording && this.currentActiveTarget !== target) ||
          rect.right !== last.right || rect.top !== last.top ||
          rect.width !== last.width || rect.height !== last.height) {
        refresh();
      } else {
        frame = requestAnimationFrame(follow);
      }
    };
    // Ask the browser for the new intersection, including all clipping
    // ancestors. Resize and scroll can change that box even if the field
    // itself stays still. Idle, stationary fields need no hit tests or writes.
    const refresh = () => {
      if (target.stopPositioning !== stop) return;
      observer.unobserve(element);
      observer.observe(element);
    };
    const observer = new IntersectionObserver(entries => {
      if (target.stopPositioning !== stop) return;
      const entry = entries[entries.length - 1];
      last = entry.boundingClientRect;
      if (frame !== undefined) cancelAnimationFrame(frame);
      frame = entry.isIntersecting ? requestAnimationFrame(follow) : undefined;
      fieldVisible = entry.isIntersecting && isVisiblyRendered(element);
      placedWhileRecording = this.currentActiveTarget === target;
      const shown = fieldVisible && this.positionButton(target, entry.intersectionRect);
      if (!shown && fieldVisible && focusedField() === button) element.focus({ preventScroll: true });
      button.style.visibility = shown ? "visible" : "hidden";
      // Never leave a running microphone without an accessible Stop button.
      if (!shown && this.currentActiveTarget === target) this.stopDictation();
    });
    // Editors can replace a line without changing the box. Reuse the
    // existing frame loop so a burst of edits needs just one layout check.
    const edits = isEditingHost(element) ? new MutationObserver(records => {
      // The entire body can be editable, including our floating control.
      if (records.some(({ target }) => !button.contains(target) && !isDictationOverlay(target))) last = undefined;
    }) : undefined;
    edits?.observe(element, {
      childList: true, characterData: true, subtree: true,
      attributeFilter: ["style", "class", "dir", "align"],
    });
    const resize = new ResizeObserver(refresh);
    const stop = () => {
      target.marginClear = undefined;
      edits?.disconnect();
      observer.disconnect();
      resize.disconnect();
      window.removeEventListener("scroll", refresh, true);
      window.removeEventListener("resize", refresh);
      if (frame !== undefined) cancelAnimationFrame(frame);
    };
    target.stopPositioning = stop;
    for (let parent = element.parentElement; parent; parent = parent.parentElement) {
      resize.observe(parent);
    }
    window.addEventListener("scroll", refresh, { capture: true, passive: true });
    window.addEventListener("resize", refresh);
    // Keep the new control immediately reachable with Tab and F2.
    button.style.visibility = this.positionButton(target, element.getBoundingClientRect())
      ? "visible" : "hidden";
    observer.observe(element);
  }

  private hideMicrophone(target: DictationTarget): void {
    target.stopPositioning?.();
    target.stopPositioning = undefined;
    target.button.style.display = "none";
  }

  private positionButton(target: DictationTarget, rect: DOMRectReadOnly): boolean {
    const { element, button } = target;
    target.marginClear = undefined;
    const gap = 4;
    const size = Math.min(element.getBoundingClientRect().height * 0.8, microphoneSize);
    // Keep at least the central click target clear, even in CSS-only PIN cells.
    if (!size || rect.height < size || rect.width <= 2 * (microphoneSize + gap)) return false;
    const centerY = rect.top + rect.height / 2;
    positionDictationOverlay(centerY);
    const hitAt = (x: number, y: number) => {
      let hit = document.elementsFromPoint(x, y).find(node => !button.contains(node));
      while (hit?.shadowRoot) {
        const child = hit.shadowRoot.elementsFromPoint(x, y).find(node => !button.contains(node));
        if (!child || child === hit || child.getRootNode() !== hit.shadowRoot) break;
        hit = child;
      }
      return hit;
    };
    // Leave room for password managers and search controls. Never cover a
    // sticky heading, even when the field is still behind it in the hit list.
    let position: { left: number; y: number } | undefined;
    let stopFallback: number | undefined;
    const editor = isEditingHost(element);
    for (let slot = 1; slot <= 3; slot++) {
      const left = rect.right - slot * (size + gap);
      if (left <= rect.left + rect.width / 2) break;
      const x = left + size / 2;
      const hit = hitAt(x, centerY);
      if (!hit || !element.contains(hit)) continue;
      const blocked = hit.closest("button, a, [role=button]");
      if (editor) {
        if (!blocked && this.currentActiveTarget === target) stopFallback ??= left;
        const clear = editorMicPosition(element, rect, left, size, hitAt);
        if (!clear) continue;
        position = clear;
        target.marginClear = clear.marginClear;
      } else {
        if (blocked) continue;
        position = { left, y: centerY };
      }
      break;
    }
    // Only Stop takes priority over a completely full editor. Recheck
    // on hang-up even if neither the text nor the box changes.
    if (!position && stopFallback !== undefined) position = { left: stopFallback, y: centerY };
    if (!position) return false;
    if (position.y !== centerY) positionDictationOverlay(position.y);
    button.style.width = button.style.height = `${size}px`;
    button.style.left = `${position.left}px`;
    button.style.top = `${position.y}px`;
    return true;
  }

  private setupInputEventListeners(target: DictationTarget): void {
    const { element, button } = target;

    // Show/hide button on focus/blur with dictation switching support
    const showButton = () => {
      if (!canDictateInto(element)) return;
      button.tabIndex = 0;
      this.showMicrophone(target);
      
      // If dictation is active on another field, switch to this field
      if (this.currentActiveTarget && this.currentActiveTarget !== target) {
        this.switchDictationTarget(target);
      }
    };

    const hideWhenUnfocused = (event: FocusEvent) => {
      if (event.relatedTarget === element || event.relatedTarget === button) return;
      if (this.currentActiveTarget !== target) {
        // A quick Tab must never land on the previous field's button.
        button.tabIndex = -1;
        if (event.relatedTarget) {
          this.hideMicrophone(target);
          return;
        }
      }
      // Moving between the field and its button is still inside this control.
      setTimeout(() => {
        if (this.currentActiveTarget !== target &&
            focusedField() !== element && focusedField() !== button) {
          this.hideMicrophone(target);
        }
      }, 150);
    };

    const hideButton = (event: FocusEvent) => {
      if (event.relatedTarget === button) return;
      if (this.currentActiveTarget === target && isOverlayAction(event.relatedTarget)) return;
      // Trigger refinement if dictation is active for this element
      if (target.machine) {
        const state = target.machine.getSnapshot();
        // Check if machine is in a state where refinement makes sense
        if (state.matches("listening")) {
          console.debug("[UniversalDictation] Field blur - triggering refinement for element:", element);
          target.machine.send({
            type: "saypi:refineTranscription",
            targetElement: element,
          });
        }
      }

      hideWhenUnfocused(event);
    };

    // Track last known dictated content to detect manual edits
    let lastDictatedContent = readDictationField(element);
    let isUpdatingFromDictation = false;

    // Listen for content changes to detect manual edits
    const handleContentChange = () => {
      // Skip if we're currently updating from dictation (event-level debounce)
      if (isUpdatingFromDictation) {
        return;
      }
      // Skip if this element is flagged as being updated programmatically by dictation
      // The flag is set by the text insertion code and cleared on the next tick
      if ((element as any).__dictationUpdateInProgress) {
        return;
      }

      const currentContent = readDictationField(element);
      
      if (currentContent !== lastDictatedContent && this.currentActiveTarget === target) {
        target.machine?.send({
          type: "saypi:manualEdit",
          targetElement: element,
          newContent: currentContent,
          oldContent: lastDictatedContent,
        });
      }

      lastDictatedContent = currentContent;
    };

    // Mark when we're updating from dictation to avoid false positives
    const markDictationUpdate = () => {
      isUpdatingFromDictation = true;
      setTimeout(() => {
        isUpdatingFromDictation = false;
        lastDictatedContent = readDictationField(element);
      }, 0);
    };

    element.addEventListener("focus", showButton);
    element.addEventListener("blur", hideButton);
    
    // Listen for input events to detect manual changes
    element.addEventListener("input", handleContentChange);
    
    // Listen for dictation updates to track dictated content
    const onContentUpdated = (data: { targetElement: HTMLElement }) => {
      if (data.targetElement === element) {
        markDictationUpdate();
      }
    };
    EventBus.on("dictation:contentUpdated", onContentUpdated);

    // Listen for dictation termination due to manual edit
    const onManualEdit = (data: { targetElement: HTMLElement; reason: string }) => {
      if (data.targetElement === element && this.currentActiveTarget?.element === element) {
        console.debug("Dictation terminated due to manual edit on element:", element);
        // Clean up the active dictation state
        this.stopDictation();
      }
    };
    EventBus.on("dictation:terminatedByManualEdit", onManualEdit);

    // Keep the selection on press, but wait for a completed activation.
    // Native clicks cover taps, keyboard and accessibility actions too.
    const retainSelection = (event: MouseEvent) => {
      if (event.button === 0) event.preventDefault();
      event.stopPropagation();
    };
    const activate = (event: MouseEvent) => {
      event.preventDefault();
      event.stopPropagation();
      if (!event.isTrusted || event.button !== 0 || event.ctrlKey) return;
      // The old field's button can linger briefly during a focus change.
      if (this.getCurrentTarget() !== element &&
          focusedField() !== element && focusedField() !== button) return;
      this.toggleDictation(target);
    };

    // Buttons live outside the host form. Keep its ordinary Tab order,
    // with an explicit way to focus this mic before moving to another field.
    const onKeyDown = (event: KeyboardEvent) => {
      const fromButton = event.currentTarget === button;
      // Enter auto-repeat generates a fresh native click even after Stop
      // changes back to Start. Only the initial press should toggle the mic.
      if (event.repeat) {
        if (fromButton && event.key === "Enter") event.preventDefault();
        return;
      }
      if (event.defaultPrevented || event.isComposing || event.altKey || event.metaKey ||
          event.ctrlKey || !event.isTrusted) return;
      const toggle = event.key === "F2" && !event.shiftKey;
      const back = fromButton && event.shiftKey && event.key === "Tab";
      if ((!toggle && !back) || focusedField() !== event.currentTarget) return;
      if (!fromButton && (!isVisiblyRendered(element) || button.style.visibility === "hidden")) return;
      event.preventDefault();
      (fromButton ? element : button).focus({ preventScroll: true });
    };
    element.addEventListener("keydown", onKeyDown);
    button.addEventListener("keydown", onKeyDown);
    button.addEventListener("mousedown", retainSelection);
    button.addEventListener("click", activate);
    button.addEventListener("blur", hideWhenUnfocused);

    // Store cleanup function
    (element as any).__dictationCleanup = () => {
      element.removeEventListener("focus", showButton);
      element.removeEventListener("blur", hideButton);
      element.removeEventListener("input", handleContentChange);
      element.removeEventListener("keydown", onKeyDown);
      button.removeEventListener("keydown", onKeyDown);
      button.removeEventListener("mousedown", retainSelection);
      button.removeEventListener("click", activate);
      button.removeEventListener("blur", hideWhenUnfocused);
      EventBus.off("dictation:contentUpdated", onContentUpdated);
      EventBus.off("dictation:terminatedByManualEdit", onManualEdit);

      this.hideMicrophone(target);
    };
  }

  private toggleDictation(target: DictationTarget): void {
    const stopping = this.getCurrentTarget() === target.element;
    // A failed pickup has released capture. Retire its feedback timer before
    // starting a fresh attempt, including a retry on the same field.
    this.stopDictation();
    if (!stopping) this.startDictation(target);
  }

  private watchControl(target: DictationTarget): void {
    // Limit style observation to one button during recording. Hosts can
    // change the control without changing the field or its geometry.
    this.controlObserver?.disconnect();
    this.controlObserver = new MutationObserver(() => {
      this.stopIfFormChanged();
      if (this.currentActiveTarget === target && !canKeepRecording(target)) this.stopDictation();
    });
    // A field associated via form="..." loses its owner if that ID changes.
    if (this.recordingForm) {
      this.controlObserver.observe(this.recordingForm, { attributes: true, attributeFilter: ["id"] });
    }
    this.controlObserver.observe(target.button, {
      attributes: true,
      attributeFilter: ["disabled", "inert", "hidden", "aria-disabled", "style", "class"],
    });
  }

  private startDictation(target: DictationTarget): void {
    const { element } = target;

    // The context menu can request a start without clicking the button.
    // A clipped field must have a reachable Stop control before acquisition.
    if (!canKeepRecording(target) || !canPressMicrophone(target.button) || target.marginClear?.() === false) return;

    console.log("Starting dictation for element:", element);

    // Create and start state machine
    const machine = createDictationMachine(element);
    const service = createActor(machine);
    logStateTransitions(service, `Dictation Machine [${element.tagName}]`);
    target.machine = service;
    this.currentActiveTarget = target;
    this.recordingForm = formOwner(element);
    this.watchControl(target);

    // Register dictation events with the machine
    this.registerDictationEvents(service);

    // Skip the initial idle snapshot. A later return to idle can also be
    // caused by a timeout or manual edit, without a click on the microphone.
    service.start();
    service.subscribe((snapshot) => {
      const active = this.currentActiveTarget;
      if (active?.machine !== service) return;
      if (snapshot.matches("idle")) {
        this.stopDictation();
        return;
      }
      if (snapshot.context.startupFailed) {
        journeyStep("mic_unavailable");
        this.notifyDictationStateChanged(false);
      }
      this.updateButtonForState(active, snapshot);
      this.updatePlaceholderForState(active, snapshot);
    });
    this.notifyDictationStateChanged(true);
    service.send({ type: "saypi:startDictation", targetElement: element });

    console.log("Dictation started for:", element);
  }

  private switchDictationTarget(newTarget: DictationTarget): void {
    if (!this.currentActiveTarget) return;
    if (!this.isDictationActive()) {
      this.stopDictation();
      return;
    }

    // The target's focus listener fires before the document focusin
    // listener. Check ownership while we still know the original form.
    this.showMicrophone(newTarget);
    // Showing the new mic moves the status panel over the old one on small
    // screens. Only the destination must still be clickable at this point.
    if (!canKeepRecording(this.currentActiveTarget) || !canKeepRecording(newTarget) ||
        !canPressMicrophone(newTarget.button) || newTarget.marginClear?.() === false ||
        formOwner(this.currentActiveTarget.element) !== this.recordingForm ||
        formOwner(newTarget.element) !== this.recordingForm) {
      this.stopDictation();
      return;
    }

    const previousTarget = this.currentActiveTarget;
    const { machine } = previousTarget;

    if (!machine) return;

    console.log("Switching dictation target from", previousTarget.element, "to", newTarget.element);

    // Get current machine state to preserve it
    const currentState = machine.getSnapshot();
    
    machine.send({ 
      type: "saypi:switchTarget", 
      targetElement: newTarget.element 
    });

    // Transfer the machine to the new target
    newTarget.machine = machine;
    this.currentActiveTarget = newTarget;
    this.watchControl(newTarget);

    // Remove machine from previous target
    previousTarget.machine = null;

    this.updateButtonForState(newTarget, currentState);
    this.updatePlaceholderForState(newTarget, currentState);
    this.hideMicrophone(previousTarget);
    this.updateButtonForIdleState(previousTarget);
    this.restoreOriginalPlaceholder(previousTarget);

    console.log("Dictation target switched successfully");
  }

  private stopDictation(): void {
    if (!this.currentActiveTarget) return;
    journeyStep("stopped");

    const currentTarget = this.currentActiveTarget;
    const { machine } = currentTarget;

    // Detach first. Sending stop synchronously delivers the idle snapshot.
    this.currentActiveTarget = null;
    this.recordingForm = null;
    this.controlObserver?.disconnect();
    this.controlObserver = null;
    currentTarget.machine = null;
    if (machine) {
      const state = machine.getSnapshot();
      if (!state.matches("idle") && !state.context.startupFailed) machine.send({ type: "saypi:stopDictation" });
      machine.stop();
    }

    // Restore original placeholder text
    this.restoreOriginalPlaceholder(currentTarget);

    // Explicitly update button to idle state to ensure it's updated properly
    // even when machine transitions don't trigger the normal state update
    this.updateButtonForIdleState(currentTarget);
    if (focusedField() !== currentTarget.element && focusedField() !== currentTarget.button) {
      this.hideMicrophone(currentTarget);
    }

    // Notify background script that dictation stopped
    this.notifyDictationStateChanged(false);
    
    console.log("Dictation stopped");
  }

  private cleanupRemovedElements(removedElement: HTMLElement): void {
    this.releaseDetachedComponents();
    // The host can remove our body-level button without removing the field.
    // Retire that target too. Recreate it only on a later focus gesture.
    this.decoratedElements.forEach(({ button }, element) => {
      if (!button.isConnected || button.parentNode !== document.body ||
          !element.isConnected || removedElement.contains(element)) {
        this.cleanupElement(element);
      }
    });
  }

  private cleanupElement(element: HTMLElement): void {
    const target = this.decoratedElements.get(element);
    if (!target) return;

    // A prior field may still have speech in flight. Drop its routing
    // before a host can reuse the locked or detached node for a new draft.
    this.currentActiveTarget?.machine?.send({ type: "saypi:retireTarget", targetElement: element });
    if (this.currentActiveTarget === target) {
      this.stopDictation();
    }

    // Cleanup event listeners
    if ((element as any).__dictationCleanup) {
      (element as any).__dictationCleanup();
      delete (element as any).__dictationCleanup;
    }

    // Restore original placeholder text
    this.restoreOriginalPlaceholder(target);

    // Remove button
    target.button.remove();

    this.decoratedElements.delete(element);
    console.debug("Cleaned up dictation for element:", element);
  }

  private cleanupAllElements(): void {
    this.decoratedElements.forEach((_, element) => {
      this.cleanupElement(element);
    });
  }

  private updateButtonForState(target: DictationTarget, state: any): void {
    const { button } = target;
    // Extract the current state value for color mapping
    const stateValue = state.value?.errors ? "errors" : state.value;
    let color = '#bdbdbd'; // Default grey
    let ariaLabel = 'Dictation';
    let title = 'Dictation';

    // Map state machine states to colors (following VADStatusIndicator pattern)
    if (typeof stateValue === 'string') {
      switch (stateValue) {
        case 'idle':
          color = '#bdbdbd'; // Grey - no fill, natural b&w icon
          ariaLabel = 'Start dictation';
          title = 'Start dictation with Say, Pi';
          break;
        case 'starting':
          color = '#ffa726'; // Orange - initializing/connecting
          ariaLabel = 'Starting dictation...';
          title = 'Initializing voice input';
          break;
        case 'listening':
          color = '#66bb6a'; // Green - ready/listening
          ariaLabel = 'Stop dictation';
          title = 'Stop dictation';
          break;
        case 'errors':
          color = '#ef5350'; // Red - error
          ariaLabel = state.context.startupFailed
            ? 'Dictation error - Retry dictation'
            : 'Dictation error - Stop dictation';
          title = ariaLabel;
          break;
      }
    } else if (typeof stateValue === 'object' && stateValue.listening) {
      // Handle nested listening states
      const listeningState = stateValue.listening;
      
      if (listeningState.recording) {
        if (listeningState.recording === 'userSpeaking') {
          color = '#66bb6a'; // Green - user speaking
          ariaLabel = 'Speaking detected - Stop dictation';
          title = 'Speaking detected - Stop dictation';
        } else {
          color = '#66bb6a'; // Green - listening but not speaking
          ariaLabel = 'Listening - Stop dictation';
          title = 'Listening for speech - Stop dictation';
        }
      }
      
      if (listeningState.converting) {
        if (listeningState.converting === 'transcribing') {
          color = '#42a5f5'; // Blue - processing/transcribing
          ariaLabel = 'Transcribing speech - Stop dictation';
          title = ariaLabel;
        } else if (listeningState.converting === 'accumulating') {
          color = '#66bb6a'; // Green - accumulating transcriptions
          ariaLabel = 'Processing speech into text - Stop dictation';
          title = ariaLabel;
        }
      }
    }

    // Update button icon and color using IconModule.bubble()
    button.innerHTML = "";
    
    let icon: SVGElement;
    if (color === '#bdbdbd') {
      // For idle state, use natural b&w icon (no color applied)
      icon = IconModule.bubbleBw.cloneNode(true) as SVGElement;
    } else {
      // For active states, use IconModule.bubble() to apply the color
      icon = IconModule.bubble(color);
    }
    
    icon.setAttribute("width", "100%");
    icon.setAttribute("height", "100%");
    icon.style.cssText = `
      transition: all 0.2s ease;
      filter: drop-shadow(0 2px 4px rgba(0,0,0,0.2));
    `;
    
    button.appendChild(icon);

    // Update hover effects
    button.onmouseenter = () => {
      icon.style.transform = "scale(1.1)";
    };
    button.onmouseleave = () => {
      icon.style.transform = "scale(1)";
    };

    // Update accessibility attributes
    button.setAttribute("aria-label", ariaLabel);
    button.setAttribute("title", title);
  }

  private updateButtonForIdleState(target: DictationTarget): void {
    const { button } = target;
    // Set button to idle state (grey/black & white)
    button.innerHTML = "";
    
    const icon = IconModule.bubbleBw.cloneNode(true) as SVGElement;
    icon.setAttribute("width", "100%");
    icon.setAttribute("height", "100%");
    icon.style.cssText = `
      transition: all 0.2s ease;
      filter: drop-shadow(0 2px 4px rgba(0,0,0,0.2));
    `;
    
    button.appendChild(icon);

    // Update hover effects
    button.onmouseenter = () => {
      icon.style.transform = "scale(1.1)";
    };
    button.onmouseleave = () => {
      icon.style.transform = "scale(1)";
    };

    // Update accessibility attributes for idle state
    button.setAttribute("aria-label", "Start dictation");
    button.setAttribute("aria-keyshortcuts", "F2");
    button.setAttribute("title", "Start dictation with Say, Pi (F2 to focus)");
  }

  private updatePlaceholderForState(target: DictationTarget, state: any): void {
    const { element } = target;
    if (!this.supportsPlaceholder(element)) return;

    // Store original placeholder if not already stored
    if (target.originalPlaceholder === undefined) {
      target.originalPlaceholder = this.getPlaceholder(element) || "";
    }

    // Extract the current state value for placeholder mapping
    const stateValue = state.value?.errors ? "errors" : state.value;
    let placeholder = target.originalPlaceholder; // Default to original

    // Map state machine states to placeholder texts
    if (typeof stateValue === 'string') {
      switch (stateValue) {
        case 'idle':
          placeholder = target.originalPlaceholder;
          break;
        case 'starting':
          placeholder = getMessage("dictationPlaceholderStarting");
          break;
        case 'listening':
          placeholder = getMessage("dictationPlaceholderListening");
          break;
        case 'errors':
          placeholder = getMessage(state.context.startupFailed ? "dictationPlaceholderError" : "vadStatusError");
          break;
      }
    } else if (typeof stateValue === 'object' && stateValue.listening) {
      // Handle nested listening states
      const listeningState = stateValue.listening;
      
      if (listeningState.recording) {
        if (listeningState.recording === 'userSpeaking') {
          placeholder = getMessage("dictationPlaceholderRecording");
        } else {
          placeholder = getMessage("dictationPlaceholderListening");
        }
      }
      
      if (listeningState.converting) {
        if (listeningState.converting === 'transcribing') {
          placeholder = getMessage("dictationPlaceholderTranscribing");
        } else if (listeningState.converting === 'accumulating') {
          placeholder = getMessage("dictationPlaceholderProcessing");
        }
      }
    }

    // Update the placeholder
    this.setPlaceholder(element, placeholder);
  }

  private supportsPlaceholder(element: HTMLElement): boolean {
    return element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement;
  }

  private getPlaceholder(element: HTMLElement): string | null {
    if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) {
      return element.placeholder;
    }
    return null;
  }

  private setPlaceholder(element: HTMLElement, placeholder: string): void {
    if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) {
      element.placeholder = placeholder;
    }
  }

  private restoreOriginalPlaceholder(target: DictationTarget): void {
    if (target.originalPlaceholder !== undefined) {
      this.setPlaceholder(target.element, target.originalPlaceholder);
    }
  }

  private setupEventListeners(): void {
    // Navigation can be cancelled, and a cached page can be restored.
    // Release audio immediately but leave idle controls usable in both cases.
    document.addEventListener("visibilitychange", this.stopWhenHidden);
    window.addEventListener("beforeunload", this.stopForNavigation);
    window.addEventListener("pagehide", this.stopForNavigation);

    // Stop dictation when user clicks outside of form inputs
    this.mousedownHandler = (event: Event) => {
      this.handleInteractionOutsideInputs(event);
    };
    document.addEventListener("mousedown", this.mousedownHandler, true);

    // Stop dictation when user focuses elements outside of form inputs
    this.focusinHandler = (event: Event) => {
      // Focus transitions inside a component do not reach the document.
      // On entry, only the outermost listener needs to handle the event.
      const path = event.composedPath();
      if (event.currentTarget !== document && path.includes(document)) return;
      this.handleInteractionOutsideInputs(event);
      this.trackFocusedField();
    };
    document.addEventListener("focusin", this.focusinHandler, true);

    // Listen for messages from background script (context menu)
    this.messageListener = (message, _, sendResponse) => {
      if (message.type === "start-dictation-from-context-menu") {
        this.handleContextMenuDictation();
        sendResponse({ success: true });
      } else if (message.type === "stop-dictation-from-context-menu") {
        this.handleContextMenuStop();
        sendResponse({ success: true });
      }
    };
    chrome.runtime.onMessage.addListener(this.messageListener);
  }

  private handleContextMenuDictation(): void {
    // Find the currently focused element
    const activeElement = focusedField();
    
    if (!(activeElement instanceof HTMLElement) || unsupportedComponentEditor(activeElement)) {
      console.log("No active element found for context menu dictation");
      return;
    }

    // Check if the active element is a valid input element
    if (!canDictateInto(activeElement)) {
      console.log("Active element is not a valid input for dictation", activeElement);
      return;
    }

    // Skip if we're on excluded sites
    if (this.isExcludedSite()) {
      console.log("Context menu dictation not available on excluded sites");
      return;
    }

    // Find or create the dictation target for this element
    let target = this.decoratedElements.get(activeElement);
    
    if (!target) {
      // Element hasn't been decorated yet, decorate it now
      this.decorateInput(activeElement);
      target = this.decoratedElements.get(activeElement);
    }

    if (!target) {
      console.error("Failed to create dictation target for context menu");
      return;
    }

    // Start dictation on this element
    console.log("Starting dictation from context menu for element:", activeElement);
    
    this.toggleDictation(target);
  }

  private handleContextMenuStop(): void {
    // Simply stop dictation if it's active
    if (this.currentActiveTarget) {
      console.log("Stopping dictation from context menu");
      this.stopDictation();
    } else {
      console.log("No active dictation to stop from context menu");
    }
  }

  private notifyDictationStateChanged(isActive: boolean): void {
    // Notify background script of dictation state change
    chrome.runtime.sendMessage({
      type: "DICTATION_STATE_CHANGED",
      isDictationActive: isActive
    }).catch((error) => {
      console.debug("Failed to notify background script of dictation state change:", error);
    });
  }

  private handleInteractionOutsideInputs(event: Event): void {
    // Only check if dictation is currently active
    if (!this.currentActiveTarget) return;

    let target = event.composedPath()[0] ?? event.target;
    if (!(target instanceof Element)) return;

    // Check if the interaction is with our dictation button
    const isDictationButton = target.closest('.saypi-dictation-button');
    if (isDictationButton || isOverlayAction(target)) {
      return;
    }

    if (event instanceof window.MouseEvent && event.button === 0 && !event.ctrlKey && target instanceof HTMLElement) {
      const parent = formattingParent(target);
      if (isEditingHost(parent)) target = parent;
    }

    // Check if the interaction is with any form element within the same form as the current target
    if (!(target instanceof HTMLElement) || unsupportedComponentEditor(target) ||
        target.matches('input[type="password"]') ||
        (target.matches(dictationFieldSelector) && !canDictateInto(target))) {
      this.stopDictation();
      return;
    }
    const isFormElement = this.isFormElement(target);
    const isWithinSameForm = formOwner(target) === formOwner(this.currentActiveTarget.element);
    
    // If the user interacted with a form element within the same form, don't stop
    if (isFormElement && isWithinSameForm) {
      return;
    }

    // If we reach here, the user interacted with something outside of the current form
    // Stop dictation to prevent "hot mic" situation
    console.log("User interacted outside of current form, stopping dictation");
    this.stopDictation();
  }

  private isFormElement(element: HTMLElement): boolean {
    return element.matches("input, textarea, select, button, fieldset, legend, label") || isEditingHost(element);
  }

  private registerDictationEvents(dictationService: any): void {
    const unsubscribe: Array<() => void> = [];
    const on = (name: string, handler: (detail: any) => void) => {
      EventBus.on(name, handler);
      unsubscribe.push(() => EventBus.off(name, handler));
    };
    dictationService.subscribe({ complete: () => unsubscribe.forEach(off => off()) });

    const CALL_READY = "saypi:callReady";
    const USER_SPEAKING = "saypi:userSpeaking";
    const USER_STOPPED_SPEAKING = "saypi:userStoppedSpeaking";
    const USER_FINISHED_SPEAKING = "saypi:userFinishedSpeaking";
    const AUDIO_DEVICE_CONNECTED = "saypi:audio:connected";
    const SESSION_ASSIGNED = "saypi:session:assigned";

    // Simple events (no additional data)
    [CALL_READY, USER_SPEAKING, USER_FINISHED_SPEAKING].forEach((eventName) => {
      on(eventName, () => {
        logger.debug(`[UniversalDictationModule] Forwarding ${eventName} to dictation machine`);
        dictationService.send({ type: eventName });
      });
    });

    // Events with additional data
    [USER_STOPPED_SPEAKING, AUDIO_DEVICE_CONNECTED, SESSION_ASSIGNED].forEach((eventName) => {
      on(eventName, (detail: Omit<DictationSpeechStoppedEvent, 'type'> | Omit<DictationAudioConnectedEvent, 'type'> | Omit<DictationSessionAssignedEvent, 'type'>) => {
        if (detail) {
          // sanitise the detail object to replace any `frames` property with `[REDACTED]`
          const sanitisedDetail: any = { ...detail };
          if (sanitisedDetail.frames) {
            sanitisedDetail.frames = "[REDACTED]";
          }
          logger.debug(`[UniversalDictationModule] Forwarding ${eventName} with data to dictation machine`, sanitisedDetail);
          dictationService.send({ type: eventName, ...detail });
        } else {
          logger.warn(`[UniversalDictationModule] Received ${eventName} without details.`);
        }
      });
    });

    on("dictation:statusDismissed", () => {
      this.currentActiveTarget?.element.focus({ preventScroll: true });
    });

    on("dictation:phraseTooLong", ({ targetElement, phrase }) => {
      offerDictationCopy(targetElement, phrase, () => this.currentActiveTarget?.element);
    });

    // Only the sequence-bearing terminal events identify whose request
    // failed. An older dictation may have finished while this one started.
    if (JOURNEY_ENABLED) {
      for (const kind of ["empty", "failed"] as const) {
        on("saypi:transcription:" + kind, ({ sequenceNumber }) => {
          if (dictationService.getSnapshot().context.transcriptionTargets[sequenceNumber]) {
            journeyStep(kind === "empty" ? "transcription_empty" : "transcription_failed");
          }
        });
      }
    }

    // Listen for transcription events
    on("saypi:transcription:completed", (detail: Omit<DictationTranscribedEvent, 'type'>) => {
      logger.debug(`[UniversalDictationModule] Forwarding transcription to dictation machine`, detail);
      dictationService.send({ type: "saypi:transcribed", ...detail });
    });

    on("saypi:transcribeFailed", () => {
      logger.debug(`[UniversalDictationModule] Forwarding transcription failure to dictation machine`);
      dictationService.send({ type: "saypi:transcribeFailed" });
    });

    // Listen for refinement events (Phase 2 dual-phase transcription)
    // Refinements are handled internally by DictationMachine via Promise callbacks
    // These listeners are for telemetry/debugging only
    on("saypi:refinement:completed", (detail: {requestId: string, text: string}) => {
      logger.debug(`[UniversalDictationModule] Refinement ${detail.requestId} completed: ${detail.text.substring(0, 50)}...`);
    });

    on("saypi:refinement:failed", (detail: {requestId: string, error: any}) => {
      logger.warn(`[UniversalDictationModule] Refinement ${detail.requestId} failed:`, detail.error);
    });

    on("saypi:transcribedEmpty", () => {
      logger.debug(`[UniversalDictationModule] Forwarding empty transcription to dictation machine`);
      dictationService.send({ type: "saypi:transcribedEmpty" });
    });

    // Handle call failures
    on("saypi:callFailed", () => {
      logger.debug(`[UniversalDictationModule] Forwarding call failure to dictation machine`);
      dictationService.send({ type: "saypi:callFailed" });
    });
  }

  // Public API for other modules
  /** Release the microphone for another feature on this page. */
  public endDictation(): void {
    this.stopDictation();
  }

  public isDictationActive(): boolean {
    return this.getCurrentTarget() !== null;
  }

  public getCurrentTarget(): HTMLElement | null {
    // The failed startup actor stays alive only to dismiss the error.
    const target = this.currentActiveTarget;
    return target && !target.machine?.getSnapshot().context.startupFailed ? target.element : null;
  }

}
