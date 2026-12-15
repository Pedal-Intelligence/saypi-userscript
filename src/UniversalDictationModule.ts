import {
  createDictationMachine,
  DictationTranscribedEvent,
  DictationSpeechStoppedEvent,
  DictationAudioConnectedEvent,
  DictationSessionAssignedEvent,
} from "./state-machines/DictationMachine";
import { canDictateInto, dictationFieldSelector } from "./text-insertion/dictationField";
import { createActor } from "xstate";
import EventBus from "./events/EventBus.js";
import { IconModule } from "./icons/IconModule";
import { logger, logStateTransitions } from "./LoggingModule.js";
import getMessage from "./i18n";
import { ChatbotIdentifier } from "./chatbots/ChatbotIdentifier";

interface DictationTarget {
  element: HTMLElement;
  button: HTMLElement | null;
  decorated: boolean;
  machine?: any;
  originalPlaceholder?: string; // Store original placeholder text
}

export class UniversalDictationModule {
  private static instance: UniversalDictationModule;
  private observer: MutationObserver | null = null;
  private decoratedElements = new Map<HTMLElement, DictationTarget>();
  private currentActiveTarget: DictationTarget | null = null;
  private mousedownHandler: ((event: Event) => void) | null = null;
  private focusinHandler: ((event: Event) => void) | null = null;
  private messageListener: ((message: any, sender: chrome.runtime.MessageSender, sendResponse: (response?: any) => void) => void) | null = null;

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
    
    // Emit event to signal that dictation capabilities are needed
    // This will trigger audio module startup for non-chatbot pages
    EventBus.emit("saypi:dictation:initialized");
  }

  public destroy(): void {
    if (this.observer) {
      this.observer.disconnect();
      this.observer = null;
    }
    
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

  private startObserving(): void {
    this.observer = new MutationObserver((mutations) => {
      mutations.forEach((mutation) => {
        if (mutation.type === "attributes") {
          const field = mutation.target;
          if (!(field instanceof HTMLElement) || !field.isConnected) return;
          // A disabled fieldset locks its descendants except the first legend.
          // Let the browser resolve that inheritance via :disabled.
          if (field.tagName === "FIELDSET" && mutation.attributeName === "disabled") {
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

    this.observer.observe(document.body, {
      childList: true,
      subtree: true,
      // Also react when a node BECOMES contenteditable in place (#502).
      attributes: true,
      attributeFilter: ["contenteditable", "type", "readonly", "disabled", "aria-readonly", "aria-disabled"],
    });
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
      // A pending turn may belong to a previous field in the same session.
      // Retire its work even if the host unlocks it before the reply arrives.
      if (this.decoratedElements.has(element)) {
        this.currentActiveTarget?.machine?.send({ type: "saypi:retireTarget", targetElement: element });
        this.cleanupElement(element);
      }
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
      const target: DictationTarget = {
        element: inputElement,
        button: dictationButton,
        decorated: true,
      };

      this.decoratedElements.set(inputElement, target);
      this.positionButton(inputElement, dictationButton);
      this.setupInputEventListeners(target);

      // A field the host focused before we decorated it will never emit another
      // `focus` event, so the listener just wired up can't reveal the button —
      // check at decoration time instead (#558). Deliberately not routed through
      // the listener's showButton(), which would also switch an active dictation
      // target; decoration is not a user focus gesture.
      if (document.activeElement === inputElement) {
        dictationButton.style.display = "flex";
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
      position: absolute;
      z-index: 9999;
      width: 28px;
      height: 28px;
      border: none;
      border-radius: 6px;
      background: transparent;
      cursor: pointer;
      display: none;
      align-items: center;
      justify-content: center;
      transition: all 0.2s ease;
      padding: 0;
      transform: translateY(-50%);
    `;

    // Add bubble icon - sized to fill button (idle state: black & white)
    const bubbleIcon = IconModule.bubbleBw.cloneNode(true) as SVGElement;
    bubbleIcon.setAttribute("width", "28");
    bubbleIcon.setAttribute("height", "28");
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

    // Add to document body for absolute positioning
    document.body.appendChild(button);

    return button;
  }

  private positionButton(inputElement: HTMLElement, button: HTMLElement): void {
    const BTN_W = 28; // Default button width
    const GAP = 4;    // Gap from field edge

    const updatePosition = () => {
      const rect = inputElement.getBoundingClientRect();
      const scrollX = window.pageXOffset || document.documentElement.scrollLeft;
      const scrollY = window.pageYOffset || document.documentElement.scrollTop;

      // Dynamic button sizing for small inputs
      const buttonSize = Math.min(rect.height * 0.8, BTN_W);
      button.style.width = `${buttonSize}px`;
      button.style.height = `${buttonSize}px`;
      
      // Update SVG icon size to match button
      const icon = button.querySelector('svg');
      if (icon) {
        icon.setAttribute('width', buttonSize.toString());
        icon.setAttribute('height', buttonSize.toString());
      }

      // Position button with proper centering using CSS transforms
      button.style.left = `${rect.right - buttonSize - GAP + scrollX}px`;
      button.style.top = `${rect.top + rect.height / 2 + scrollY}px`;
      button.style.transform = 'translateY(-50%)';
      
      // Basic overlap detection - check if another button/icon occupies this space
      if (this.isPositionOccupied(button, buttonSize)) {
        // Nudge left if occupied
        button.style.left = `${rect.right - (buttonSize * 2) - (GAP * 2) + scrollX}px`;
      }
    };

    // Initial positioning
    updatePosition();

    // Update position on scroll/resize with intersection observer for visibility
    const resizeObserver = new ResizeObserver(updatePosition);
    resizeObserver.observe(inputElement);

    const intersectionObserver = new IntersectionObserver(
      ([entry]) => {
        button.style.visibility = entry.isIntersecting ? 'visible' : 'hidden';
      },
      { root: null, threshold: 0 }
    );
    intersectionObserver.observe(inputElement);

    window.addEventListener("scroll", updatePosition, { passive: true });
    window.addEventListener("resize", updatePosition, { passive: true });

    // Store cleanup functions
    (button as any).__positionCleanup = () => {
      resizeObserver.disconnect();
      intersectionObserver.disconnect();
      window.removeEventListener("scroll", updatePosition);
      window.removeEventListener("resize", updatePosition);
    };
  }

  private isPositionOccupied(button: HTMLElement, buttonSize: number): boolean {
    const rect = button.getBoundingClientRect();
    const centerX = rect.x + buttonSize / 2;
    const centerY = rect.y + buttonSize / 2;
    
    const elementsAtPosition = document.elementsFromPoint(centerX, centerY);
    
    return elementsAtPosition.some(el => {
      if (el === button) return false; // Ignore our own button
      
      const tagName = el.tagName.toLowerCase();
      const element = el as HTMLElement;
      
      // Check for other buttons, icons, or small interactive elements
      if (['svg', 'button', 'img'].indexOf(tagName) !== -1) {
        // Consider it occupied if it's a small element (likely an icon/button)
        return element.offsetWidth <= 40 && element.offsetHeight <= 40;
      }
      
      // Check for known extension button classes
      const classList = element.classList;
      if (classList) {
        const knownExtensionClasses = [
          'onepassword-button',
          'voicy-speech-input-button',
          '_1PasswordExtensionButton',
          'bitwarden-browser-extension-button'
        ];
        return knownExtensionClasses.some(className => classList.contains(className));
      }
      
      return false;
    });
  }

  private setupInputEventListeners(target: DictationTarget): void {
    const { element, button } = target;

    if (!button) return;

    // Show/hide button on focus/blur with dictation switching support
    const showButton = () => {
      if (!canDictateInto(element)) return;
      button.tabIndex = 0;
      button.style.display = "flex";
      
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
          button.style.display = "none";
          return;
        }
      }
      // Moving between the field and its button is still inside this control.
      setTimeout(() => {
        if (this.currentActiveTarget !== target &&
            document.activeElement !== element && document.activeElement !== button) {
          button.style.display = "none";
        }
      }, 150);
    };

    const hideButton = (event: FocusEvent) => {
      if (event.relatedTarget === button) return;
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
    let lastDictatedContent = this.getElementContent(element);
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

      const currentContent = this.getElementContent(element);
      
      // Only process if this element has been used for dictation
      if (this.hasTranscriptionHistory(element)) {
        // Check if content changed manually (not from dictation)
        if (currentContent !== lastDictatedContent) {
          console.debug("Manual edit detected in element:", element, {
            from: lastDictatedContent,
            to: currentContent
          });
          
          // Send manual edit event to the dictation machine
          this.handleManualEdit(element, currentContent, lastDictatedContent);
        }
      }
      
      lastDictatedContent = currentContent;
    };

    // Mark when we're updating from dictation to avoid false positives
    const markDictationUpdate = () => {
      isUpdatingFromDictation = true;
      setTimeout(() => {
        isUpdatingFromDictation = false;
        lastDictatedContent = this.getElementContent(element);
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
      if (this.currentActiveTarget !== target &&
          document.activeElement !== element && document.activeElement !== button) return;
      this.toggleDictation(target);
    };

    // Buttons live outside the host form. Keep its ordinary Tab order,
    // with an explicit way to focus this mic before moving to another field.
    const moveFocus = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.altKey || event.metaKey ||
          event.ctrlKey || event.repeat || !event.isTrusted) return;
      const fromButton = event.currentTarget === button;
      const toggle = event.key === "F2" && !event.shiftKey;
      const back = fromButton && event.shiftKey && event.key === "Tab";
      if ((!toggle && !back) || document.activeElement !== event.currentTarget) return;
      event.preventDefault();
      (fromButton ? element : button).focus({ preventScroll: true });
    };
    element.addEventListener("keydown", moveFocus);
    button.addEventListener("keydown", moveFocus);
    button.addEventListener("mousedown", retainSelection);
    button.addEventListener("click", activate);
    button.addEventListener("blur", hideWhenUnfocused);

    // Store cleanup function
    (element as any).__dictationCleanup = () => {
      element.removeEventListener("focus", showButton);
      element.removeEventListener("blur", hideButton);
      element.removeEventListener("input", handleContentChange);
      element.removeEventListener("keydown", moveFocus);
      button.removeEventListener("keydown", moveFocus);
      button.removeEventListener("mousedown", retainSelection);
      button.removeEventListener("click", activate);
      button.removeEventListener("blur", hideWhenUnfocused);
      EventBus.off("dictation:contentUpdated", onContentUpdated);
      EventBus.off("dictation:terminatedByManualEdit", onManualEdit);
      
      if ((button as any).__positionCleanup) {
        (button as any).__positionCleanup();
      }
    };
  }

  private toggleDictation(target: DictationTarget): void {
    if (this.currentActiveTarget === target) {
      // Stop current dictation
      this.stopDictation();
    } else {
      // Start new dictation (stop current if any)
      if (this.currentActiveTarget) {
        this.stopDictation();
      }
      this.startDictation(target);
    }
  }

  private startDictation(target: DictationTarget): void {
    const { element, button } = target;

    if (!button || !canDictateInto(element)) return;

    console.log("Starting dictation for element:", element);

    // Create and start state machine
    const machine = createDictationMachine(element);
    const service = createActor(machine);
    logStateTransitions(service, `Dictation Machine [${element.tagName}]`);
    target.machine = service;
    this.currentActiveTarget = target;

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
      this.updateButtonForState(active, snapshot);
      this.updatePlaceholderForState(active, snapshot);
    });
    service.send({ type: "saypi:startDictation", targetElement: element });

    // Notify background script that dictation started
    this.notifyDictationStateChanged(true);

    console.log("Dictation started for:", element);
  }

  private switchDictationTarget(newTarget: DictationTarget): void {
    if (!this.currentActiveTarget) return;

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

    // Remove machine from previous target
    previousTarget.machine = null;

    // Update button appearances - hide all buttons except the new target
    this.decoratedElements.forEach((target) => {
      if (target.button) {
        if (target === newTarget) {
          // Show and update the new target button with current state
          target.button.style.display = "flex";
          this.updateButtonForState(target, currentState);
          this.updatePlaceholderForState(target, currentState);
        } else {
          // Hide all other buttons and set them to idle state
          target.button.style.display = "none";
          this.updateButtonForIdleState(target);
          this.restoreOriginalPlaceholder(target);
        }
      }
    });

    console.log("Dictation target switched successfully");
  }

  private stopDictation(): void {
    if (!this.currentActiveTarget) return;

    const currentTarget = this.currentActiveTarget;
    const { machine } = currentTarget;

    // Detach first. Sending stop synchronously delivers the idle snapshot.
    this.currentActiveTarget = null;
    if (machine && !machine.getSnapshot().matches("idle")) {
      machine.send({ type: "saypi:stopDictation" });
    }

    // Restore original placeholder text
    this.restoreOriginalPlaceholder(currentTarget);

    // Explicitly update button to idle state to ensure it's updated properly
    // even when machine transitions don't trigger the normal state update
    this.updateButtonForIdleState(currentTarget);

    // Notify background script that dictation stopped
    this.notifyDictationStateChanged(false);
    
    console.log("Dictation stopped");
  }

  private cleanupRemovedElements(removedElement: HTMLElement): void {
    // Check if any of our decorated elements were removed
    this.decoratedElements.forEach((_, element) => {
      if (!document.contains(element) || removedElement.contains(element)) {
        this.cleanupElement(element);
      }
    });
  }

  private cleanupElement(element: HTMLElement): void {
    const target = this.decoratedElements.get(element);
    if (!target) return;

    // Stop dictation if this is the current active target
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
    if (target.button && target.button.parentNode) {
      target.button.parentNode.removeChild(target.button);
    }

    // Stop machine if running
    if (target.machine) {
      target.machine.stop();
    }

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
    if (!button) return;

    // Extract the current state value for color mapping
    const stateValue = state.value;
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
          ariaLabel = 'Dictation error';
          title = 'Dictation error - click to retry';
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
          ariaLabel = 'Transcribing speech...';
          title = 'Transcribing speech to text';
        } else if (listeningState.converting === 'accumulating') {
          color = '#66bb6a'; // Green - accumulating transcriptions
          ariaLabel = 'Processing speech into text...';
          title = 'Transcribing speech to text';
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
    
    icon.setAttribute("width", "28");
    icon.setAttribute("height", "28");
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
    if (!button) return;

    // Set button to idle state (grey/black & white)
    button.innerHTML = "";
    
    const icon = IconModule.bubbleBw.cloneNode(true) as SVGElement;
    icon.setAttribute("width", "28");
    icon.setAttribute("height", "28");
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
    const stateValue = state.value;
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
          placeholder = getMessage("dictationPlaceholderError");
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
    // Listen for page visibility changes
    document.addEventListener("visibilitychange", () => {
      if (document.hidden && this.currentActiveTarget) {
        // Stop dictation when page loses focus
        this.stopDictation();
      }
    });

    // Listen for beforeunload
    window.addEventListener("beforeunload", () => {
      this.destroy();
    });

    // Stop dictation when user clicks outside of form inputs
    this.mousedownHandler = (event: Event) => {
      this.handleInteractionOutsideInputs(event);
    };
    document.addEventListener("mousedown", this.mousedownHandler, true);

    // Stop dictation when user focuses elements outside of form inputs
    this.focusinHandler = (event: Event) => {
      this.handleInteractionOutsideInputs(event);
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
    const activeElement = document.activeElement as HTMLElement;
    
    if (!activeElement) {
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
    
    if (this.currentActiveTarget === target) {
      // Already active on this target, stop it
      this.stopDictation();
    } else {
      // Start dictation on this target
      if (this.currentActiveTarget) {
        // Stop current dictation first
        this.stopDictation();
      }
      this.startDictation(target);
    }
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

    const target = event.target as HTMLElement;
    if (!target) return;

    // Check if the interaction is with our dictation button
    const isDictationButton = target.closest('.saypi-dictation-button');
    if (isDictationButton) {
      return;
    }

    // Check if the interaction is with any form element within the same form as the current target
    if (target.matches('input[type="password"]') ||
        (target.matches(dictationFieldSelector) && !canDictateInto(target))) {
      this.stopDictation();
      return;
    }
    const isFormElement = this.isFormElement(target);
    const isWithinSameForm = this.isWithinSameForm(target, this.currentActiveTarget.element);
    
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
    // Check if element is any form control element
    const formSelectors = [
      'input',
      'textarea', 
      'select',
      'button',
      'fieldset',
      'legend',
      'label',
      '[contenteditable="true"]',
    ];

    return formSelectors.some(selector => {
      try {
        return element.matches(selector);
      } catch (e) {
        return false;
      }
    });
  }

  private isWithinSameForm(targetElement: HTMLElement, currentElement: HTMLElement): boolean {
    // Find the closest form for both elements
    const targetForm = targetElement.closest('form');
    const currentForm = currentElement.closest('form');
    
    // If both elements are within forms, check if they're the same form
    if (targetForm && currentForm) {
      return targetForm === currentForm;
    }
    
    // If neither element is within a form, consider them to be in the same "virtual form"
    // This handles cases where form elements exist outside of <form> tags
    if (!targetForm && !currentForm) {
      return true;
    }
    
    // If only one is within a form, they're not in the same form context
    return false;
  }

  private registerDictationEvents(dictationService: any): void {
    // Register EventBus listeners that forward events to the dictation machine
    // This mirrors the functionality in EventModule.js for conversation events

    const CALL_READY = "saypi:callReady";
    const USER_SPEAKING = "saypi:userSpeaking";
    const USER_STOPPED_SPEAKING = "saypi:userStoppedSpeaking";
    const USER_FINISHED_SPEAKING = "saypi:userFinishedSpeaking";
    const AUDIO_DEVICE_CONNECTED = "saypi:audio:connected";
    const SESSION_ASSIGNED = "saypi:session:assigned";

    // Simple events (no additional data)
    [CALL_READY, USER_SPEAKING, USER_FINISHED_SPEAKING].forEach((eventName) => {
      EventBus.on(eventName, () => {
        logger.debug(`[UniversalDictationModule] Forwarding ${eventName} to dictation machine`);
        dictationService.send({ type: eventName });
      });
    });

    // Events with additional data
    [USER_STOPPED_SPEAKING, AUDIO_DEVICE_CONNECTED, SESSION_ASSIGNED].forEach((eventName) => {
      EventBus.on(eventName, (detail: Omit<DictationSpeechStoppedEvent, 'type'> | Omit<DictationAudioConnectedEvent, 'type'> | Omit<DictationSessionAssignedEvent, 'type'>) => {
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

    // Listen for transcription events
    EventBus.on("saypi:transcription:completed", (detail: Omit<DictationTranscribedEvent, 'type'>) => {
      logger.debug(`[UniversalDictationModule] Forwarding transcription to dictation machine`, detail);
      dictationService.send({ type: "saypi:transcribed", ...detail });
    });

    EventBus.on("saypi:transcribeFailed", () => {
      logger.debug(`[UniversalDictationModule] Forwarding transcription failure to dictation machine`);
      dictationService.send({ type: "saypi:transcribeFailed" });
    });

    // Listen for refinement events (Phase 2 dual-phase transcription)
    // Refinements are handled internally by DictationMachine via Promise callbacks
    // These listeners are for telemetry/debugging only
    EventBus.on("saypi:refinement:completed", (detail: {requestId: string, text: string}) => {
      logger.debug(`[UniversalDictationModule] Refinement ${detail.requestId} completed: ${detail.text.substring(0, 50)}...`);
    });

    EventBus.on("saypi:refinement:failed", (detail: {requestId: string, error: any}) => {
      logger.warn(`[UniversalDictationModule] Refinement ${detail.requestId} failed:`, detail.error);
    });

    EventBus.on("saypi:transcribedEmpty", () => {
      logger.debug(`[UniversalDictationModule] Forwarding empty transcription to dictation machine`);
      dictationService.send({ type: "saypi:transcribedEmpty" });
    });

    // Handle call failures
    EventBus.on("saypi:callFailed", () => {
      logger.debug(`[UniversalDictationModule] Forwarding call failure to dictation machine`);
      dictationService.send({ type: "saypi:callFailed" });
    });
  }

  // Public API for other modules
  public isDictationActive(): boolean {
    return this.currentActiveTarget !== null;
  }

  public getCurrentTarget(): HTMLElement | null {
    return this.currentActiveTarget?.element || null;
  }

  private getElementContent(element: HTMLElement): string {
    if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) {
      return element.value;
    } else if (element.contentEditable === 'true') {
      // For contenteditable elements, convert <br> tags back to \n characters
      // so the system can work with logical newlines consistently
      const innerHTML = element.innerHTML || '';
      
      // Handle contenteditable paragraph spacing quirk BEFORE general br conversion:
      // When user presses Enter once, browser creates <br><br> as temporary paragraph spacing
      // This should be normalized to a single newline since the second <br> gets replaced 
      // when user continues typing (it's just a placeholder)
      let normalizedHTML = innerHTML
        .replace(/<br\s*\/?>\s*<br\s*\/?>/gi, '\n'); // Convert <br><br> pairs to single \n
      
      // Convert remaining single <br> tags to \n (these represent intentional single line breaks)
      let contentWithNewlines = normalizedHTML
        .replace(/<br\s*\/?>/gi, '\n')  // Match remaining <br>, <br/>, <br />
        .replace(/<div>/gi, '\n')       // <div> elements often represent line breaks too
        .replace(/<\/div>/gi, '')       // Remove closing div tags
        .replace(/<[^>]*>/g, '')        // Remove any other HTML tags
        .replace(/&nbsp;/g, ' ')        // Convert non-breaking spaces
        .replace(/&lt;/g, '<')          // Decode common HTML entities
        .replace(/&gt;/g, '>')
        .replace(/&amp;/g, '&');       // Decode & last to avoid double-decoding
      
      return contentWithNewlines;
    }
    return '';
  }

  private hasTranscriptionHistory(element: HTMLElement): boolean {
    // Check if this element has any transcription history by looking for an active machine
    // or by checking if it's been used in dictation before
    const target = this.decoratedElements.get(element);
    return target?.machine !== null || this.currentActiveTarget?.element === element;
  }

  private handleManualEdit(element: HTMLElement, newContent: string, oldContent: string): void {
    // Send manual edit event to the dictation machine if it exists
    const target = this.decoratedElements.get(element);
    
    if (target?.machine) {
      console.debug("Sending manual edit event to dictation machine", {
        element,
        newContent,
        oldContent
      });
      
      target.machine.send({
        type: "saypi:manualEdit",
        targetElement: element,
        newContent,
        oldContent
      });
    } else if (this.currentActiveTarget?.element === element && this.currentActiveTarget.machine) {
      // Handle case where element is the current active target
      console.debug("Sending manual edit event to active dictation machine", {
        element,
        newContent,
        oldContent
      });
      
      this.currentActiveTarget.machine.send({
        type: "saypi:manualEdit",
        targetElement: element,
        newContent,
        oldContent
      });
    }
  }
}