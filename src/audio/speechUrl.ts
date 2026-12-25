import { config } from "../ConfigModule";

/**
 * Spoken audio served by our API: a reply (`/speak/<id>` or `/speak/<id>/stream`)
 * or a voice's preview clip (`/voices/<id>/sample`).
 */
const SPEECH_PATH = /^\/(?:speak\/[^/]+(?:\/stream)?|voices\/[^/]+\/sample)$/;

/**
 * Whether a player outside the page may load this URL.
 *
 * The request reaches the background page from a content script, i.e. from the
 * same process as the host page. Playing whatever it names would let a hostile
 * page use the extension to fetch any address, free of the page's own CSP.
 */
export function isSpeechUrl(url: unknown, apiServerUrl: string | undefined = config.apiServerUrl): url is string {
  if (typeof url !== "string" || !apiServerUrl) return false;
  try {
    const target = new URL(url);
    return target.origin === new URL(apiServerUrl).origin &&
      !target.username && !target.password && SPEECH_PATH.test(target.pathname);
  } catch {
    return false;
  }
}
