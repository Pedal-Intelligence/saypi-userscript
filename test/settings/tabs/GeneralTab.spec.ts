import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { GeneralTab } from '../../../entrypoints/settings/tabs/general';
import { setupChromeMock, createTestContainer, cleanupTestContainer, mockUserAgent, restoreUserAgent, setupLocationMock } from '../setup';

describe('GeneralTab', () => {
  let chromeMock: ReturnType<typeof setupChromeMock>;
  let container: HTMLElement;
  let generalTab: GeneralTab;

  beforeEach(() => {
    chromeMock = setupChromeMock();
    container = createTestContainer();
    setupLocationMock();
    generalTab = new GeneralTab(container);
  });

  afterEach(() => {
    cleanupTestContainer(container);
    chromeMock.cleanup();
    restoreUserAgent();
  });

  describe('initialization', () => {
    it('should initialize with container', async () => {
      expect(generalTab.container).toBe(container);
    });

    it('should inject HTML template on init', async () => {
      await generalTab.init();

      expect(container.innerHTML).toContain('sound-effects');
      expect(container.innerHTML).toContain('share-data');
    });

    it('should setup all components on init', async () => {
      await generalTab.init();

      const soundEffectsInput = container.querySelector<HTMLInputElement>('#sound-effects');
      const shareDataInput = container.querySelector<HTMLInputElement>('#share-data');
      const clearBtn = container.querySelector('#clear-preferences');

      expect(soundEffectsInput).toBeTruthy();
      expect(shareDataInput).toBeTruthy();
      expect(clearBtn).toBeTruthy();
    });
  });

  describe('sound effects toggle', () => {
    it('should load saved sound effects preference', async () => {
      await chromeMock.storage.set({ soundEffects: true });

      await generalTab.init();

      const input = container.querySelector<HTMLInputElement>('#sound-effects');
      expect(input?.checked).toBe(true);
      expect(input?.parentElement?.classList.contains('checked')).toBe(true);
    });

    it('should default to true when no preference saved', async () => {
      await generalTab.init();

      const input = container.querySelector<HTMLInputElement>('#sound-effects');
      expect(input?.checked).toBe(true);
    });

    it('should save preference when toggled', async () => {
      await generalTab.init();

      const input = container.querySelector<HTMLInputElement>('#sound-effects');
      if (input) {
        input.checked = false;
        input.dispatchEvent(new Event('change'));
      }

      // Wait for async storage operation
      await new Promise(resolve => setTimeout(resolve, 10));

      const stored = chromeMock.storage._getState();
      expect(stored.soundEffects).toBe(false);
    });

    it('should update checked class on toggle', async () => {
      await generalTab.init();

      const input = container.querySelector<HTMLInputElement>('#sound-effects');
      if (input) {
        input.checked = false;
        input.dispatchEvent(new Event('change'));

        await new Promise(resolve => setTimeout(resolve, 10));

        expect(input.parentElement?.classList.contains('checked')).toBe(false);
      }
    });

    it('should disable sound effects in Firefox', async () => {
      mockUserAgent('Mozilla/5.0 (X11; Linux x86_64; rv:109.0) Gecko/20100101 Firefox/115.0');

      await generalTab.init();

      const input = container.querySelector<HTMLInputElement>('#sound-effects');
      const wrapper = input?.closest('.wraper');

      expect(input?.disabled).toBe(true);
      expect(wrapper?.classList.contains('disabled')).toBe(true);
      expect(input?.checked).toBe(false);
    });

    it('should not disable sound effects in Chrome', async () => {
      mockUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36');

      await generalTab.init();

      const input = container.querySelector<HTMLInputElement>('#sound-effects');

      expect(input?.disabled).toBe(false);
    });
  });

  describe('voice playback controls (#96/#117)', () => {
    const tick = () => new Promise(resolve => setTimeout(resolve, 10));

    it('loads the saved speed and volume into the sliders and readouts', async () => {
      await chromeMock.storage.set({ ttsPlaybackRate: 1.5, ttsVolume: 40 });

      await generalTab.init();

      const speed = container.querySelector<HTMLInputElement>('#tts-playback-rate');
      const volume = container.querySelector<HTMLInputElement>('#tts-volume');
      expect(speed?.value).toBe('1.5');
      expect(volume?.value).toBe('40');
      expect(container.querySelector('#tts-playback-rate-value')?.textContent).toContain('1.5');
      expect(container.querySelector('#tts-volume-value')?.textContent).toContain('40');
    });

    it('defaults to 1.0x and 100% when nothing is saved', async () => {
      await generalTab.init();

      expect(container.querySelector<HTMLInputElement>('#tts-playback-rate')?.value).toBe('1');
      expect(container.querySelector<HTMLInputElement>('#tts-volume')?.value).toBe('100');
    });

    it('normalises a corrupt saved value rather than showing it', async () => {
      await chromeMock.storage.set({ ttsPlaybackRate: 99, ttsVolume: 'loud' });

      await generalTab.init();

      expect(container.querySelector<HTMLInputElement>('#tts-playback-rate')?.value).toBe('2');
      expect(container.querySelector<HTMLInputElement>('#tts-volume')?.value).toBe('100');
    });

    it('updates the readout while dragging, without writing to storage on every frame', async () => {
      await generalTab.init();

      const speed = container.querySelector<HTMLInputElement>('#tts-playback-rate')!;
      speed.value = '1.3';
      speed.dispatchEvent(new Event('input'));
      await tick();

      expect(container.querySelector('#tts-playback-rate-value')?.textContent).toContain('1.3');
      expect(chromeMock.storage._getState().ttsPlaybackRate).toBeUndefined();
    });

    it('saves the speed and tells the open chat tab about it', async () => {
      await generalTab.init();

      const speed = container.querySelector<HTMLInputElement>('#tts-playback-rate')!;
      speed.value = '1.5';
      speed.dispatchEvent(new Event('change'));
      await tick();

      expect(chromeMock.storage._getState().ttsPlaybackRate).toBe(1.5);
      expect(chromeMock.tabs.sendMessage).toHaveBeenCalledWith(123, { ttsPlaybackRate: 1.5 });
    });

    it('saves the volume and tells the open chat tab about it', async () => {
      await generalTab.init();

      const volume = container.querySelector<HTMLInputElement>('#tts-volume')!;
      volume.value = '25';
      volume.dispatchEvent(new Event('change'));
      await tick();

      expect(chromeMock.storage._getState().ttsVolume).toBe(25);
      expect(chromeMock.tabs.sendMessage).toHaveBeenCalledWith(123, { ttsVolume: 25 });
    });
  });

  describe('analytics toggle', () => {
    it('should load saved analytics preference', async () => {
      await chromeMock.storage.set({ shareData: true });

      await generalTab.init();

      const input = container.querySelector<HTMLInputElement>('#share-data');
      expect(input?.checked).toBe(true);
      expect(input?.parentElement?.classList.contains('checked')).toBe(true);
    });

    it('should default to false when no preference saved', async () => {
      await generalTab.init();

      const input = container.querySelector<HTMLInputElement>('#share-data');
      expect(input?.checked).toBe(false);
    });

    it('should save preference when toggled', async () => {
      await generalTab.init();

      const input = container.querySelector<HTMLInputElement>('#share-data');
      if (input) {
        input.checked = true;
        input.dispatchEvent(new Event('change'));
      }

      await new Promise(resolve => setTimeout(resolve, 10));

      const stored = chromeMock.storage._getState();
      expect(stored.shareData).toBe(true);
    });

    it('should update checked class on toggle', async () => {
      await generalTab.init();

      const input = container.querySelector<HTMLInputElement>('#share-data');
      if (input) {
        input.checked = true;
        input.dispatchEvent(new Event('change'));

        await new Promise(resolve => setTimeout(resolve, 10));

        expect(input.parentElement?.classList.contains('checked')).toBe(true);
      }
    });
  });

  describe('analytics consent', () => {
    it('prevents Escape before Firefox can close the dialog without a decision', async () => {
      await generalTab.init();
      const heading = container.querySelector<HTMLElement>('#consent-title')!;
      const escape = new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
      heading.dispatchEvent(escape);
      expect(escape.defaultPrevented).toBe(true);
      expect(chromeMock.storage._getState().shareData).toBeUndefined();
    });

    it('never takes focus from the sidebar after the decision is saved', async () => {
      await chromeMock.storage.set({ shareData: false });
      await generalTab.init();
      const sidebar = document.createElement('button');
      container.before(sidebar);
      try {
        sidebar.focus();
        generalTab.onShown();
        expect(document.activeElement).toBe(sidebar);
      } finally {
        sidebar.remove();
      }
    });

    it('keeps the prompt available to retry if the decision cannot be saved', async () => {
      await generalTab.init();
      const log = vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        chromeMock.storage.set.mockRejectedValueOnce(new Error('Storage unavailable'));
        const dialog = container.querySelector<HTMLElement>('#analytics-consent')!;
        dialog.querySelector<HTMLButtonElement>('#opt-in')!.click();
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(dialog.classList.contains('hidden')).toBe(false);
        expect(chromeMock.storage._getState().shareData).toBeUndefined();
        dialog.querySelector<HTMLButtonElement>('#opt-out')!.click();
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(chromeMock.storage._getState().shareData).toBe(false);
        expect(dialog.classList.contains('hidden')).toBe(true);
      } finally {
        log.mockRestore();
      }
    });

    it.each([
      ['opt-in', true],
      ['opt-out', false],
    ] as const)('shows the saved %s choice on the focused analytics switch immediately', async (id, value) => {
      await generalTab.init();
      const input = container.querySelector<HTMLInputElement>('#share-data')!;
      container.querySelector<HTMLButtonElement>(`#${id}`)!.click();
      await new Promise(resolve => setTimeout(resolve, 0));

      expect(input.checked).toBe(value);
      expect(input.parentElement!.classList.contains('checked')).toBe(value);
      expect(document.activeElement).toBe(input);
    });

    it('should show consent dialog when shareData is undefined', async () => {
      // Don't set shareData in storage

      await generalTab.init();

      const consentSection = container.querySelector('#analytics-consent');
      expect(consentSection?.classList.contains('hidden')).toBe(false);
    });

    it('should hide other sections when showing consent', async () => {
      await generalTab.init();

      const premiumStatus = container.querySelector('#premium-status');
      const upgrade = container.querySelector('#upgrade');
      const devtools = container.querySelector('#devtools');

      expect(premiumStatus?.classList.contains('hidden')).toBe(true);
      expect(upgrade?.classList.contains('hidden')).toBe(true);
      expect(devtools?.classList.contains('hidden')).toBe(true);
    });

    it('should not show consent when shareData is set to true', async () => {
      await chromeMock.storage.set({ shareData: true });

      await generalTab.init();

      const consentSection = container.querySelector('#analytics-consent');
      // Consent section might not be in HTML if not needed, or should be hidden
      if (consentSection) {
        expect(consentSection.classList.contains('hidden')).toBe(true);
      }
    });

    it('should not show consent when shareData is set to false', async () => {
      await chromeMock.storage.set({ shareData: false });

      await generalTab.init();

      const consentSection = container.querySelector('#analytics-consent');
      if (consentSection) {
        expect(consentSection.classList.contains('hidden')).toBe(true);
      }
    });

    it('should save true and hide consent when opt-in clicked', async () => {
      await generalTab.init();

      const optInBtn = container.querySelector('#opt-in');
      if (optInBtn) {
        optInBtn.dispatchEvent(new Event('click'));
      }

      await new Promise(resolve => setTimeout(resolve, 10));

      const stored = chromeMock.storage._getState();
      expect(stored.shareData).toBe(true);

      const consentSection = container.querySelector('#analytics-consent');
      expect(consentSection?.classList.contains('hidden')).toBe(true);
    });

    it('should save false and hide consent when opt-out clicked', async () => {
      await generalTab.init();

      const optOutBtn = container.querySelector('#opt-out');
      if (optOutBtn) {
        optOutBtn.dispatchEvent(new Event('click'));
      }

      await new Promise(resolve => setTimeout(resolve, 10));

      const stored = chromeMock.storage._getState();
      expect(stored.shareData).toBe(false);

      const consentSection = container.querySelector('#analytics-consent');
      expect(consentSection?.classList.contains('hidden')).toBe(true);
    });

    it('should show other sections after opting in', async () => {
      await generalTab.init();

      const optInBtn = container.querySelector('#opt-in');
      if (optInBtn) {
        optInBtn.dispatchEvent(new Event('click'));
      }

      await new Promise(resolve => setTimeout(resolve, 10));

      const premiumStatus = container.querySelector('#premium-status');
      const upgrade = container.querySelector('#upgrade');
      const devtools = container.querySelector('#devtools');

      expect(premiumStatus?.classList.contains('hidden')).toBe(false);
      expect(upgrade?.classList.contains('hidden')).toBe(false);
      expect(devtools?.classList.contains('hidden')).toBe(false);
    });
  });

  describe('clear preferences', () => {
    it('should clear storage when button clicked', async () => {
      // Set some preferences
      await chromeMock.storage.set({
        soundEffects: true,
        shareData: true,
        nickname: 'TestBot'
      });

      await generalTab.init();

      const clearBtn = container.querySelector('#clear-preferences');
      if (clearBtn) {
        clearBtn.dispatchEvent(new Event('click'));
      }

      await new Promise(resolve => setTimeout(resolve, 10));

      expect(chromeMock.storage.clear).toHaveBeenCalled();
    });

    it('should handle clear button when not present in DOM', async () => {
      await generalTab.init();

      // Remove button
      const btn = container.querySelector('#clear-preferences');
      btn?.remove();

      // Should not throw
      expect(() => {
        const testBtn = container.querySelector('#clear-preferences');
        testBtn?.dispatchEvent(new Event('click'));
      }).not.toThrow();
    });
  });

  describe('missing elements handling', () => {
    it('should handle missing sound-effects input gracefully', async () => {
      // Don't inject HTML to simulate missing element
      container.innerHTML = '';

      await expect(generalTab.init()).resolves.not.toThrow();
    });

    it('should handle missing share-data input gracefully', async () => {
      container.innerHTML = '<input id="sound-effects" type="checkbox" />';

      await expect(generalTab.init()).resolves.not.toThrow();
    });

    it('should handle missing consent buttons gracefully', async () => {
      container.innerHTML = `
        <input id="sound-effects" type="checkbox" />
        <input id="share-data" type="checkbox" />
      `;

      await expect(generalTab.init()).resolves.not.toThrow();
    });
  });
});
