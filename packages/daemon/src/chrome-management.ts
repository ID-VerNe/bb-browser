/**
 * Chrome ownership decisions (#83).
 *
 * The daemon can either own a Chrome process (launch + kill it) or attach to
 * one somebody else owns. `--cdp-host` pointing off-machine is the clearest
 * case of the latter, and it must win over the "download Chrome for Testing"
 * step: `ensureBinary()` runs before any reachability probe, so a remote host
 * used to cost a full download and then still fail to connect.
 */

/** Loopback-only check. Shared by the daemon's discovery and Chrome ownership. */
export function isLocalHost(host: string): boolean {
  return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
}

/**
 * True when the daemon should download/launch/own Chrome.
 *
 * - `--no-chrome` / `BB_BROWSER_NO_CHROME=1` — caller asked for no management.
 * - `--cdp-ws-url` — an explicit browser-level endpoint means an external browser.
 * - non-loopback `--cdp-host` — managed Chrome always listens on the local
 *   machine, so it can never serve a remote host (#83).
 */
export function shouldManageChrome(options: {
  noChrome: boolean;
  cdpWsUrl?: string;
  cdpHost: string;
}): boolean {
  if (options.noChrome) return false;
  if (options.cdpWsUrl) return false;
  return isLocalHost(options.cdpHost);
}
