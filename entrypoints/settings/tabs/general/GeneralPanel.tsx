/**
 * General-tab panel (Preact) — the last settings tab migrated off html?raw.
 *
 * Faithful render of the former general.html?raw: same element ids, classes,
 * `data-i18n` keys, inline styles, and `data-lucide` placeholders, so the
 * imperative wiring run after mount is untouched — the GeneralTab controller
 * binds `#sound-effects` / `#share-data` / `#opt-in` / `#opt-out` /
 * `#clear-preferences` and toggles the `#analytics-consent` / `#premium-status`
 * / `#upgrade` / `#devtools` sections, sets the consent hero image on
 * `#analytics-consent .consent-hero`, and the quota/premium modules + the
 * orchestrator's `updateQuotaDisplayForAuthState` update `#premium-status` etc.
 *
 * NOTE: the two `#upgrade-button` ids (in #upgrade and #premium-upsell) are a
 * pre-existing duplicate; reproduced verbatim to keep this a no-change migration.
 */
export function GeneralPanel() {
  return (
    <>
      <h2 class="panel-heading" data-i18n="sectionHeadingGeneral">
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
            <input type="checkbox" id="share-data" name="shareAnalytics" />
            <div class="switch"></div>
          </div>
        </label>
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

      <section id="upgrade" class="hidden">
        <div class="flex items-center justify-center w-full max-w-lg">
          <button
            id="upgrade-button"
            class="px-4 py-1.5 text-sm font-medium text-white bg-blue-600 rounded-md hover:bg-blue-700 focus:outline-none focus:ring-2 focus:ring-offset-2 focus:ring-blue-500"
            data-i18n="upgradeButton"
          >
            Upgrade Plan
          </button>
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

      <dialog
        id="analytics-consent"
        class="hidden"
        aria-labelledby="consent-title"
        aria-describedby="consent-purpose"
      >
        <div class="consent-card">
          <div class="consent-hero" aria-hidden="true"></div>
          <div class="consent-content">
            <h1 id="consent-title" tabIndex={-1} autofocus data-i18n="consentBetterTogether">
              Let's improve Say, Pi together
            </h1>
            <p id="consent-purpose" data-i18n="consentSharingPurpose">
              Sharing your usage data will help us understand how people use Say,
              Pi so we can make it better for everyone.
            </p>
            <ul>
              <li data-i18n="consentNoPii">
                We won't collect or see personal data, like messages or names.
              </li>
              <li data-i18n="consentPrivacyParamount">
                Your privacy is paramount. Anything you say remains between you
                and Pi.
              </li>
              <li data-i18n="consentDataDeidentified">
                Analytics are not tied to individuals. Any data used is
                de-identified.
              </li>
              <li data-i18n="consentNoSale">
                We won't sell your data to third parties, or use it for
                advertising.
              </li>
              <li data-i18n="consentRightToRevoke">
                You can change your mind at any time.
              </li>
            </ul>
            <a
              href="https://www.saypi.ai/legal/privacy"
              target="_blank"
              rel="noopener"
              data-i18n="consentPrivacyPolicy"
            >
              Read our Privacy Policy
            </a>
            <h2 data-i18n="consentAskParticipate">
              Would you like to participate?
            </h2>
            <div class="buttons">
              <button
                id="opt-out"
                type="button"
                class="btn btn-primary"
                data-i18n="consentOptOut"
              >
                No thanks
              </button>
              <button
                id="opt-in"
                type="button"
                class="btn btn-primary"
                data-i18n="consentOptIn"
              >
                I'm in!
              </button>
            </div>
          </div>
        </div>
      </dialog>

      <section id="premium-upsell" class="hidden">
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
          <button id="upgrade-button" data-i18n="upgradeButton">
            See plans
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
