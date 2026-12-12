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
import dataSharingPortraitUrl from '../../../../src/popup/data-sharing-portrait.jpg';
import './general.css';

export class GeneralTab implements TabController {
  constructor(public container: HTMLElement) {}
  
  async init(): Promise<void> {
    // Render the panel with Preact, then wire the controls imperatively —
    // behaviour unchanged: the setup methods operate on the rendered DOM by id.
    mountInto(this.container, h(GeneralPanel, {}));

    // Resolve consent imagery before user may see it
    this.setConsentHeroImage();

    // Initialize components
    await this.setupSoundEffects();
    await this.setupQuietMode();
    await this.setupVoicePlayback();
    await this.setupAnalytics();
    this.setupClearPreferences();
  }

  // Wait for the panel to be visible and translated before moving focus. A
  // native modal makes the whole page, including the sidebar, inert (#616).
  onShown(): void {
    const dialog = this.container.querySelector<HTMLDialogElement>('#analytics-consent:not(.hidden)');
    if (dialog && !dialog.open && !this.container.classList.contains('hidden')) {
      dialog.showModal();
    }
  }

  /**
   * Clean up when the tab is destroyed. Defensive — the orchestrator keeps tabs
   * mounted (init runs once), but unmount the Preact tree if it is ever called.
   */
  destroy(): void {
    unmountFrom(this.container);
  }

  private setConsentHeroImage(): void {
    const hero = this.container.querySelector<HTMLElement>('#analytics-consent .consent-hero');
    if (!hero) return;
    hero.style.setProperty('--consent-hero-url', `url("${dataSharingPortraitUrl}")`);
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
      if (readout) readout.textContent = format(value);
    };

    show(resolve(await getStoredValue(storageKey, defaultValue)));

    // Live feedback while dragging; storage only settles on release.
    input.addEventListener('input', () => {
      if (readout) readout.textContent = format(resolve(input.value));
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

    let saved = await getStoredValue<boolean | undefined>('shareData', undefined);
    const showSavedChoice = () => {
      input.checked = saved === true;
      input.parentElement?.classList.toggle('checked', input.checked);
    };
    showSavedChoice();

    const save = async (choice: boolean) => {
      try {
        await setStoredValue('shareData', choice);
        saved = choice;
        return true;
      } catch {
        // Storage logged the failure. Keep the last confirmed state and allow retry.
        return false;
      } finally {
        showSavedChoice();
      }
    };
    input.addEventListener('change', () => void save(input.checked));
    if (saved !== undefined) return;

    const dialog = this.container.querySelector<HTMLDialogElement>('#analytics-consent')!;
    const yes = dialog.querySelector<HTMLButtonElement>('#opt-in')!;
    const no = dialog.querySelector<HTMLButtonElement>('#opt-out')!;
    const privacy = dialog.querySelector<HTMLAnchorElement>('a')!;
    const setPromptVisible = (visible: boolean) => {
      dialog.classList.toggle('hidden', !visible);
      this.container.querySelectorAll('#premium-status, #upgrade, #devtools')
        .forEach(section => section.classList.toggle('hidden', visible));
    };
    setPromptVisible(true);

    // Neither Escape nor the initial focus on the heading implies an answer.
    dialog.addEventListener('cancel', event => event.preventDefault());
    dialog.addEventListener('keydown', event => {
      // Firefox can close the first-run dialog despite the cancel handler.
      if (event.key === 'Escape') {
        event.preventDefault();
        return;
      }
      if (event.key !== 'Tab') return;
      // Keep Tab inside the card even when the next stop would be browser chrome.
      if (event.shiftKey && (event.target === privacy || event.target === dialog.querySelector('h1'))) {
        event.preventDefault();
        yes.focus();
      } else if (!event.shiftKey && event.target === yes) {
        event.preventDefault();
        privacy.focus();
      }
    });

    let saving = false;
    const decide = async (choice: boolean) => {
      if (saving) return;
      saving = true;
      if (await save(choice)) {
        if (dialog.open) dialog.close();
        setPromptVisible(false);
        input.focus();
      }
      saving = false;
    };
    yes.addEventListener('click', () => void decide(true));
    no.addEventListener('click', () => void decide(false));
  }
  
  private setupClearPreferences(): void {
    const btn = this.container.querySelector('#clear-preferences');
    btn?.addEventListener('click', () => {
      chrome.storage.local.clear(() => {
        console.log('Preferences cleared');
        location.reload();
      });
    });
  }
}
