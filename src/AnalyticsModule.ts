import { logger } from "./LoggingModule.js";
import { UserPreferenceModule } from "./prefs/PreferenceModule";

class AnalyticsService {
  private readonly endpoint: string =
    "https://www.google-analytics.com/mp/collect";
  private readonly measurementId: string;
  private readonly apiKey: string;
  private clientId: string | null = null;
  private readonly userPreferences: UserPreferenceModule;

  constructor(measurementId: string, apiKey: string, endpoint?: string) {
    this.measurementId = measurementId;
    this.apiKey = apiKey;
    if (endpoint) {
      this.endpoint = endpoint;
    }
    this.userPreferences = UserPreferenceModule.getInstance();
  }

  async sendEvent(eventName: string, params: Record<string, unknown>) {
    try {
      if ((await this.userPreferences.getDataSharing()) !== true) {
        this.clientId = null;
        return;
      }
      // A page-scoped ID keeps events together without reading or writing
      // an identifier in the chat site's storage.
      this.clientId ??= crypto.randomUUID();
    } catch {
      // Blocked storage must never interfere with a conversation.
      return;
    }
    const payload = {
      client_id: this.clientId,
      events: [
        {
          name: eventName,
          params,
        },
      ],
    };

    /* content-type is text/plain to avoid CORS preflight */
    const headers = {
      "Content-Type": "text/plain",
    };

    const url = `${this.endpoint}?measurement_id=${this.measurementId}&api_secret=${this.apiKey}`;
    try {
      const response = await fetch(url, {
        method: "POST",
        headers,
        body: JSON.stringify(payload),
      });

      // Check if the response is not ok (status outside 200-299 range)
      if (!response.ok) {
        const status = response.status;
        if (status >= 500) {
          logger.warn("[AnalyticsService] Server error while sending analytics event", {
            eventName,
            status,
            statusText: response.statusText
          });
        } else {
          logger.info("[AnalyticsService] Non-fatal analytics error", {
            eventName,
            status,
            statusText: response.statusText
          });
        }
      }
    } catch (error) {
      // Network errors or blocked requests
      if (error instanceof TypeError) {
        // TypeError typically indicates network errors or CORS issues
        logger.debug("[AnalyticsService] Analytics request blocked or unreachable", {
          eventName,
          message: error.message
        });
        return;
      }

      logger.error("[AnalyticsService] Unexpected error sending event", error);
    }
  }
}

export default AnalyticsService;
