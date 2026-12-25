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

  it("a dark build only requests deletion when a prior extension consent exists",async()=>{
    await chromeMock.storage.set({firstUseSharingV1:{ key:"private-synthetic" }});
    chromeMock.runtime.sendMessage.mockResolvedValueOnce(false);
    await generalTab.init();
    expect(chromeMock.runtime.sendMessage).toHaveBeenCalledExactlyOnceWith({type:"SAYPI_JOURNEY_V1", action:"revoke"});
    expect(container.querySelector("#journey-share")).toBeNull();
  });

  it("keeps the deletion handle when preferences are cleared before the report is deleted", async () => {
    const receipt = { key: "private-synthetic", until: 1 };
    await chromeMock.storage.set({ firstUseSharingV1: receipt, nickname: "TestBot" });
    chromeMock.runtime.sendMessage.mockResolvedValue(null);
    await generalTab.init();
    container.querySelector("#clear-preferences")!.dispatchEvent(new Event("click"));
    await vi.waitFor(() => expect(chromeMock.storage.clear).toHaveBeenCalled());
    await vi.waitFor(() =>
      expect(chromeMock.storage._getState()).toEqual({
        firstUseSharingV1: { ...receipt, stopped: true, pendingRevoke: true },
      }),
    );
  });

  it("clears everything once the report is confirmed deleted", async () => {
    await chromeMock.storage.set({ firstUseSharingV1: { key: "private-synthetic" }, nickname: "TestBot" });
    chromeMock.runtime.sendMessage.mockResolvedValue(false);
    await generalTab.init();
    container.querySelector("#clear-preferences")!.dispatchEvent(new Event("click"));
    await vi.waitFor(() => expect(chromeMock.storage._getState()).toEqual({}));
  });

  it("still asks for deletion when the report can't be read before clearing", async () => {
    const receipt = { key: "private-synthetic", until: 1 };
    chromeMock.runtime.sendMessage.mockResolvedValue(null);
    await generalTab.init();
    await chromeMock.storage.set({ firstUseSharingV1: receipt, nickname: "TestBot" });
    chromeMock.storage.get.mockRejectedValueOnce(Error("unreadable"));
    container.querySelector("#clear-preferences")!.dispatchEvent(new Event("click"));
    await vi.waitFor(() =>
      expect(chromeMock.storage._getState()).toEqual({
        firstUseSharingV1: { ...receipt, stopped: true, pendingRevoke: true },
      }),
    );
    expect(chromeMock.runtime.sendMessage).toHaveBeenCalledExactlyOnceWith({
      type: "SAYPI_JOURNEY_V1",
      action: "revoke",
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

  describe('inline analytics choice', () => {
    it.each([undefined, false, true])('preserves %s without taking focus or hiding other settings', async saved => {
      if (saved !== undefined) await chromeMock.storage.set({ shareData: saved });
      const sidebar = document.createElement('button');
      container.before(sidebar);
      try {
        sidebar.focus();
        await generalTab.init();
        expect(document.activeElement).toBe(sidebar);
        expect(container.querySelector('dialog')).toBeNull();
        expect(container.querySelector('#premium-status')!.classList.contains('hidden')).toBe(false);
        expect(container.querySelector('#devtools')!.classList.contains('hidden')).toBe(true);
        const input = container.querySelector<HTMLInputElement>('#share-data')!;
        expect(input.checked).toBe(saved === true);
        expect(input.disabled).toBe(false);
        expect(chromeMock.storage._getState().shareData).toBe(saved);
      } finally {
        sidebar.remove();
      }
    });

    it('does not present a failed read as an opt-out', async () => {
      const read = chromeMock.storage.get.getMockImplementation()!;
      chromeMock.storage.get.mockImplementation((keys: string[], callback?: () => void) =>
        keys.includes('shareData') ? Promise.reject(new Error('unavailable')) : read(keys, callback)
      );
      try {
        await generalTab.init();
      } finally {
        chromeMock.storage.get.mockImplementation(read);
      }
      const input = container.querySelector<HTMLInputElement>('#share-data')!;
      expect(input.disabled).toBe(true);
      expect(input.indeterminate).toBe(true);
      expect(container.querySelector<HTMLElement>('#analytics-load-error')!.hidden).toBe(false);
      expect(chromeMock.storage.set).not.toHaveBeenCalled();
    });

    it('keeps focus and suppresses duplicate clicks while saving', async () => {
      await generalTab.init();
      const input = container.querySelector<HTMLInputElement>('#share-data')!;
      input.focus();
      input.click();
      input.click();
      expect(chromeMock.storage.set).toHaveBeenCalledTimes(1);
      await vi.waitFor(() => expect(input.hasAttribute('aria-busy')).toBe(false));
      expect(input.checked).toBe(true);
      expect(document.activeElement).toBe(input);
    });

    it.each([false, true])('restores %s after a failed save and allows retry', async saved => {
      await chromeMock.storage.set({ shareData: saved });
      await generalTab.init();
      const input = container.querySelector<HTMLInputElement>('#share-data')!;
      const error = container.querySelector<HTMLElement>('#analytics-error')!;
      const log = vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        chromeMock.storage.set.mockRejectedValueOnce(new Error('Storage unavailable'));
        input.focus();
        input.click();
        await vi.waitFor(() => expect(input.checked).toBe(saved));
        expect(input.parentElement!.classList.contains('checked')).toBe(saved);
        expect(chromeMock.storage._getState().shareData).toBe(saved);
        expect(error.hidden).toBe(false);
        input.click();
        await vi.waitFor(() => expect(chromeMock.storage._getState().shareData).toBe(!saved));
        expect(error.hidden).toBe(true);
        await vi.waitFor(() => expect(input.parentElement!.classList.contains('checked')).toBe(!saved));
        expect(document.activeElement).toBe(input);
      } finally {
        log.mockRestore();
      }
    });

    it('never treats a truthy non-boolean preference as consent', async () => {
      await chromeMock.storage.set({ shareData: 'false' });
      await generalTab.init();
      expect(container.querySelector<HTMLInputElement>('#share-data')!.checked).toBe(false);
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

    it('mounts the inline preference without extra buttons', async () => {
      container.innerHTML = `
        <input id="sound-effects" type="checkbox" />
        <input id="share-data" type="checkbox" />
      `;

      await expect(generalTab.init()).resolves.not.toThrow();
    });
  });
});
