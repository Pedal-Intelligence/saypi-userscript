/** GeneralTab wires these controls after mount. The quota and premium
 * modules update their own sections independently of analytics. */
export function GeneralPanel() {
  return (
    <>
      <h2 class="panel-heading" hidden data-i18n="sectionHeadingGeneral">
        General
      </h2>

      <div
        class="user-preference-item w-full max-w-lg"
        id="sounds-effects-preference"
      >
        <label class="wraper" for="sound-effects">
          <span class="label-text" data-i18n="soundEffects">
            Sound Effects
          </span>
          <div class="switch-wrap control">
            <input type="checkbox" id="sound-effects" name="soundEffects" />
            <div class="switch"></div>
          </div>
        </label>
      </div>

      <div
        class="user-preference-item w-full max-w-lg"
        id="quiet-mode-preference"
      >
        <label
          class="wraper"
          for="quiet-mode"
          data-i18n-attr="title:quietModeTooltip"
        >
          <span class="label-text" data-i18n="quietModeLabel">
            Quiet mode
          </span>
          <div class="switch-wrap control">
            <input type="checkbox" id="quiet-mode" name="quietMode" />
            <div class="switch"></div>
          </div>
        </label>
      </div>

      {/* Shown once the browser reports a shortcut. Each kbd holds a live
        value, so like the readouts below it carries no `data-i18n`. */}
      <div
        class="user-preference-item w-full max-w-lg"
        id="call-shortcut-preference"
        hidden
      >
        <div class="wraper">
          <span class="label-text" data-i18n="commandToggleCall">
            Start or end a call
          </span>
          <div class="control">
            <kbd id="call-shortcut-keys"></kbd>
            <button type="button" id="call-shortcut-change" data-i18n="shortcutChange" aria-describedby="call-shortcut-help">
              Change
            </button>
          </div>
        </div>
        <p id="call-shortcut-help" data-i18n="shortcutHelp">
          Works from any tab in your browser.
        </p>
        <div class="wraper" id="edit-shortcut" hidden>
          <span class="label-text" data-i18n="commandEditSelection">
            Edit the selected text with your voice
          </span>
          <div class="control">
            <kbd id="edit-shortcut-keys"></kbd>
          </div>
        </div>
        <div class="wraper" id="listen-shortcut" hidden>
          <span class="label-text" data-i18n="commandListen">
            Listen to the selected text or the page
          </span>
          <div class="control">
            <kbd id="listen-shortcut-keys"></kbd>
          </div>
        </div>
        <p id="call-shortcut-firefox" data-i18n="shortcutChangeFirefox" hidden>
          To change it, open about:addons and look for extension shortcuts in the gear menu.
        </p>
      </div>

      {/* Shown and filled in by listenVoice.ts. */}
      <div
        class="user-preference-item w-full max-w-lg"
        id="listen-voice-preference"
        hidden
      >
        <label class="wraper" for="listen-voice">
          <span class="label-text" data-i18n="listenVoiceLabel">
            Voice for reading pages aloud
          </span>
          <div class="control">
            <select id="listen-voice" aria-describedby="listen-voice-note" disabled>
              <option value="" data-i18n="listenVoiceAuto">
                Recommended everyday voice
              </option>
            </select>
          </div>
        </label>
        <p id="listen-voice-note" data-i18n="hdVoicesAllowanceNote" hidden>
          HD voices use more of your monthly allowance. Samples are free.
        </p>
      </div>

      {/*
        Voice playback (#96 speed / #117 volume). A quiet section label over two
        rows that keep the same card + `.wraper` shape as the toggles above, so
        the group reads as part of the list rather than a new kind of control.
        The readouts carry NO `data-i18n`: replaceI18n() rewrites every such
        element's text on each tab load and would wipe the value out.
      */}
      <div id="voice-playback-preference" class="preference-group">
        <h3
          class="preference-group-heading"
          data-i18n="voicePlaybackHeading"
        >
          Voice playback
        </h3>

        <div
          class="user-preference-item w-full max-w-lg"
          id="tts-playback-rate-preference"
        >
          <label
            class="wraper"
            for="tts-playback-rate"
            data-i18n-attr="title:ttsPlaybackRateTooltip"
            title="How fast Say, Pi's voices speak. Takes effect from the next reply."
          >
            <span class="label-text" data-i18n="ttsPlaybackRateLabel">
              Speed
            </span>
            <div class="control range-control">
              <input
                type="range"
                class="range-slider"
                id="tts-playback-rate"
                name="ttsPlaybackRate"
                min="0.5"
                max="2"
                step="0.1"
                value="1"
              />
              <output class="range-readout" id="tts-playback-rate-value" for="tts-playback-rate">
                1.0&#215;
              </output>
            </div>
          </label>
        </div>

        <div
          class="user-preference-item w-full max-w-lg"
          id="tts-volume-preference"
        >
          <label
            class="wraper"
            for="tts-volume"
            data-i18n-attr="title:ttsVolumeTooltip"
            title="How loud Say, Pi's voices are, relative to your system volume."
          >
            <span class="label-text" data-i18n="ttsVolumeLabel">
              Volume
            </span>
            <div class="control range-control">
              <input
                type="range"
                class="range-slider"
                id="tts-volume"
                name="ttsVolume"
                min="0"
                max="100"
                step="5"
                value="100"
              />
              <output class="range-readout" id="tts-volume-value" for="tts-volume">
                100%
              </output>
            </div>
          </label>
        </div>
      </div>

      <div
        class="user-preference-item w-full max-w-lg"
        id="analytics-consent-preference-item"
      >
        <label class="wraper" for="share-data">
          <span class="label-text" data-i18n="shareAnalytics">
            Share analytics
          </span>
          <div class="switch-wrap control">
            <input
              type="checkbox"
              id="share-data"
              name="shareAnalytics"
              aria-describedby="analytics-purpose"
              disabled
            />
            <div class="switch"></div>
          </div>
        </label>
        <p id="analytics-purpose" data-i18n="analyticsPurpose">
          Google Analytics is paused in this version. We’ll remember your choice.
        </p>
        <a
          href="https://saypi.ai/legal/privacy"
          target="_blank"
          rel="noopener noreferrer"
          data-i18n="consentPrivacyPolicy"
        >
          Read our Privacy Policy
        </a>
        <p id="analytics-load-error" role="alert" hidden data-i18n="analyticsLoadError">
          We couldn’t load your choice. Please reload Settings.
        </p>
        <p id="analytics-error" role="alert" hidden data-i18n="analyticsSaveError">
          Your choice couldn’t be saved. Please try again.
        </p>
      </div>

      <section id="premium-status">
        <div class="quota-progress tts">
          <div class="progress-label">
            <span class="label" data-i18n="ttsQuotaRemaining">
              Voice Generation
            </span>
            <span class="value" style={{ display: "none" }}>
              <span id="tts-quota-remaining-value" class="quota-remaining-value">
                0
              </span>
              <span data-i18n="ttsQuotaCharacters">credits</span>
            </span>
          </div>
          <div class="progress-bar">
            <div class="share used"></div>
            <div class="share remaining"></div>
          </div>
          <div
            class="text-xs text-gray-500 text-right mt-1 quota-percentage"
            aria-hidden="true"
          ></div>
          <div id="tts-quota-state" class="text-xs text-gray-500 mt-2"></div>
        </div>
        <div class="quota-progress stt">
          <div class="progress-label">
            <span class="label" data-i18n="sttQuotaRemaining">
              Dictation Time
            </span>
            <span class="value" style={{ display: "none" }}>
              <span id="stt-quota-remaining-value" class="quota-remaining-value">
                0
              </span>
              <span data-i18n="sttQuotaMinutes">minutes</span>
            </span>
          </div>
          <div class="progress-bar">
            <div class="share used"></div>
            <div class="share remaining"></div>
          </div>
          <div
            class="text-xs text-gray-500 text-right mt-1 quota-percentage"
            aria-hidden="true"
          ></div>
          <div id="stt-quota-state" class="text-xs text-gray-500 mt-2"></div>
        </div>
        <div class="flex justify-between items-center mt-2 quota-footer">
          <a
            id="view-quota-details"
            class="view-details"
            data-i18n="viewDetails"
            href="#"
          >
            View details
          </a>
          <span
            id="quota-reset-date"
            class="reset-date text-xs text-gray-500"
          ></span>
        </div>
      </section>

      <section id="devtools" class="hidden">
        <div class="user-preference-item w-full max-w-lg">
          <label class="wraper">
            <span class="label-text" data-i18n="clearPreferencesButton">
              Clear Preferences
            </span>
            <button type="button" id="clear-preferences" class="btn btn-primary">
              <i data-lucide="trash-2"></i>
            </button>
          </label>
        </div>
      </section>

      <section id="upgrade" class="hidden">
        <div class="premium-banner">
          <div class="premium-copy">
            <strong data-i18n="premiumBannerTitle">
              Upgrade for premium features
            </strong>
            <p data-i18n="premiumBannerDescription">
              Unlock more voice conversation time, higher quality responses, and
              powerful agent tools with a Say, Pi plan.
            </p>
          </div>
          <button
            id="upgrade-button"
            class="px-4 py-1.5 text-sm font-medium text-white bg-blue-600 rounded-md hover:bg-blue-700 focus:outline-none focus:ring-2 focus:ring-offset-2 focus:ring-blue-500"
            data-i18n="upgradeButton"
          >
            Upgrade Plan
          </button>
        </div>
      </section>

      <div id="premium-status-loading" class="premium-status loading hidden">
        <div class="spinner"></div>
        <p data-i18n="loadingPremiumStatus">Checking premium status…</p>
      </div>
      <div id="premium-status-error" class="premium-status error hidden">
        <div class="icon"></div>
        <div>
          <p data-i18n="premiumStatusErrorTitle">Can't reach Say, Pi</p>
          <p data-i18n="premiumStatusErrorDescription">
            Check your internet connection, then try reloading the popup.
          </p>
        </div>
      </div>
    </>
  );
}
