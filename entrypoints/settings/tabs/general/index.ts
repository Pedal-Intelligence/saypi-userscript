import { browser } from "wxt/browser";
import { JOURNEY_ENABLED, JOURNEY_MESSAGE, JOURNEY_STORAGE } from "../../../../src/journey/contract";
import { retireJourney } from "../../../../src/journey/choice";
import { h } from 'preact';
import { TabController } from '../../shared/types';
import { getStoredValue, setStoredValue } from '../../shared/storage';
import { sendMessageToActiveTab } from '../../shared/messaging';
import { mountInto, unmountFrom } from '../../../../src/ui/preact/mount';
import {
  DEFAULT_TTS_PLAYBACK_RATE,
  resolveTtsPlaybackRate,
} from '../../../../src/tts/playbackRate';
import {
  DEFAULT_TTS_VOLUME,
  resolveTtsVolumeLevel,
} from '../../../../src/tts/quietVolume';
import { GeneralPanel } from './GeneralPanel';
import { setupCallShortcut } from './callShortcut';
import { setupListenVoice } from './listenVoice';
import './general.css';

export class GeneralTab implements TabController {
  constructor(public container: HTMLElement) {}
  
  async init(): Promise<void> {
    // Render the panel with Preact, then wire the controls imperatively —
    // behaviour unchanged: the setup methods operate on the rendered DOM by id.
    mountInto(this.container, h(GeneralPanel, {}));

    // Initialize components
    await this.setupSoundEffects();
    await this.setupQuietMode();
    await setupCallShortcut(this.container);
    await setupListenVoice(this.container);
    await this.setupVoicePlayback();
    await this.setupAnalytics();
    this.setupClearPreferences();
  }

  /**
   * Clean up when the tab is destroyed. Defensive — the orchestrator keeps tabs
   * mounted (init runs once), but unmount the Preact tree if it is ever called.
   */
  destroy(): void {
    unmountFrom(this.container);
  }

  private async setupSoundEffects(): Promise<void> {
    const input = this.container.querySelector<HTMLInputElement>('#sound-effects');
    if (!input) return;
    
    // Check Firefox
    if (/Firefox/.test(navigator.userAgent)) {
      input.disabled = true;
      input.closest('.wraper')?.classList.add('disabled');
      input.checked = false;
    } else {
      const value = await getStoredValue('soundEffects', true);
      input.checked = value;
      if (value) input.parentElement?.classList.add('checked');
    }
    
    input.addEventListener('change', async () => {
      try {
        await setStoredValue('soundEffects', input.checked);
        input.parentElement?.classList.toggle('checked', input.checked);
      } catch (error) {
        // Error already logged by setStoredValue, just prevent unhandled rejection
      }
    });
  }
  
  /**
   * Quiet/whisper mode (#437): a more sensitive VAD preset plus quieter TTS
   * playback, so the user can speak softly (e.g. around others). The content
   * script reacts live via the broadcast preference message.
   */
  private async setupQuietMode(): Promise<void> {
    const input = this.container.querySelector<HTMLInputElement>('#quiet-mode');
    if (!input) return;

    const value = await getStoredValue('quietMode', false);
    input.checked = value;
    if (value) input.parentElement?.classList.add('checked');

    input.addEventListener('change', async () => {
      try {
        await setStoredValue('quietMode', input.checked);
        input.parentElement?.classList.toggle('checked', input.checked);
        sendMessageToActiveTab({ quietMode: input.checked });
      } catch (error) {
        // Error already logged by setStoredValue; prevent unhandled rejection.
      }
    });
  }

  /**
   * Voice playback (#96 speed / #117 volume). Two sliders over the same
   * preference plumbing as the toggles: persist on `change` (not on every
   * `input` frame, which would hammer storage while dragging) and broadcast to
   * the open chat tab so it applies from its next utterance.
   */
  private async setupVoicePlayback(): Promise<void> {
    await this.setupRangePreference({
      inputId: 'tts-playback-rate',
      readoutId: 'tts-playback-rate-value',
      storageKey: 'ttsPlaybackRate',
      defaultValue: DEFAULT_TTS_PLAYBACK_RATE,
      resolve: resolveTtsPlaybackRate,
      format: (rate) =>
        `${new Intl.NumberFormat(undefined, {
          minimumFractionDigits: 1,
          maximumFractionDigits: 1,
        }).format(rate)}\u00d7`,
    });

    await this.setupRangePreference({
      inputId: 'tts-volume',
      readoutId: 'tts-volume-value',
      storageKey: 'ttsVolume',
      defaultValue: DEFAULT_TTS_VOLUME,
      resolve: resolveTtsVolumeLevel,
      format: (level) => `${level}%`,
    });
  }

  /**
   * Wire one numeric range preference: load, show, normalise, persist, publish.
   * Everything the slider emits goes through `resolve`, so neither the readout
   * nor storage can ever hold a value the audio path would reject.
   */
  private async setupRangePreference(options: {
    inputId: string;
    readoutId: string;
    storageKey: string;
    defaultValue: number;
    resolve: (value: unknown) => number;
    format: (value: number) => string;
  }): Promise<void> {
    const { inputId, readoutId, storageKey, defaultValue, resolve, format } = options;
    const input = this.container.querySelector<HTMLInputElement>(`#${inputId}`);
    if (!input) return;
    const readout = this.container.querySelector<HTMLElement>(`#${readoutId}`);

    const show = (value: number) => {
      input.value = String(value);
      input.style.setProperty("--filled", ((value - Number(input.min)) / (Number(input.max) - Number(input.min))) * 100 + "%");
      if (readout) readout.textContent = format(value);
    };

    show(resolve(await getStoredValue(storageKey, defaultValue)));

    // Live feedback while dragging; storage only settles on release.
    input.addEventListener('input', () => {
      show(resolve(input.value));
    });

    input.addEventListener('change', async () => {
      const value = resolve(input.value);
      show(value);
      try {
        await setStoredValue(storageKey, value);
        sendMessageToActiveTab({ [storageKey]: value });
      } catch (error) {
        // Error already logged by setStoredValue; prevent unhandled rejection.
      }
    });
  }

  private async setupAnalytics(): Promise<void> {
    const input = this.container.querySelector<HTMLInputElement>('#share-data');
    if (!input) return;

    const error = this.container.querySelector<HTMLElement>('#analytics-error')!;
    let saved: boolean;
    try {
      // Same single settings read. After rollback, only a previous grant
      // can trigger a key-only deletion. No grant ever comes from shareData.
      const values = await browser.storage.local.get(["shareData", JOURNEY_STORAGE]);
      saved = values.shareData === true;
      if (!JOURNEY_ENABLED && values[JOURNEY_STORAGE] && !browser.extension?.inIncognitoContext) {
        void retireJourney(this.container.querySelector<HTMLElement>('#analytics-consent-preference-item')!);
      }
    } catch {
      input.indeterminate = true;
      this.container.querySelector<HTMLElement>('#analytics-load-error')!.hidden = false;
      return;
    }
    const showSavedChoice = () => {
      input.checked = saved;
      input.parentElement?.classList.toggle('checked', saved);
    };
    showSavedChoice();
    input.disabled = false;

    // Keep keyboard focus while the write is pending, and prevent a second
    // click from racing the first. Never assume a withdrawal succeeded.
    input.addEventListener('click', event => {
      if (input.hasAttribute('aria-busy')) event.preventDefault();
    });
    input.addEventListener('change', async () => {
      const choice = input.checked;
      input.setAttribute('aria-busy', 'true');
      error.hidden = true;
      try {
        await setStoredValue('shareData', choice);
        saved = choice;
      } catch {
        error.hidden = false;
      } finally {
        showSavedChoice();
        input.removeAttribute('aria-busy');
      }
    });
  }

  private setupClearPreferences(): void {
    const btn = this.container.querySelector('#clear-preferences');
    btn?.addEventListener('click', async () => {
      const report = await this.withdrawJourney();
      chrome.storage.local.clear(async () => {
        console.log('Preferences cleared');
        // Not a preference. Without this key the report can't be deleted.
        if (report) await browser.storage.local.set({ [JOURNEY_STORAGE]: report }).catch(() => {});
        location.reload();
      });
    });
  }

  // Returns what a later visit needs to retry an unconfirmed deletion.
  private async withdrawJourney(): Promise<object | undefined> {
    const read = async () => (await browser.storage.local.get(JOURNEY_STORAGE))[JOURNEY_STORAGE];
    // Null means there may be a report that we couldn't read.
    let report = await read().catch(() => null);
    if (report === undefined) return;
    // The worker takes no requests from private windows. Retry later.
    const result = browser.extension?.inIncognitoContext ? null : await browser.runtime
      .sendMessage({ type: JOURNEY_MESSAGE, action: "revoke" })
      .catch(() => null);
    if (result === false) return;
    report ??= await read().catch(() => undefined);
    return report && { ...report, stopped: true, pendingRevoke: true };
  }
}
