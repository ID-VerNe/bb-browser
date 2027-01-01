/**
 * Chrome ownership decisions (#83).
 *
 * The daemon can either own a Chrome process (launch + kill it) or attach to
 * one somebody else owns. `--cdp-host` pointing off-machine is the clearest
 * case of the latter, and it must win over the "download Chrome for Testing"
 * step: `ensureBinary()` runs before any reachability probe, so a remote host
 * used to cost a full download and then still fail to connect.
 */

import { isLocalHost, type CdpProtocol } from "@bb-browser/shared";

export { isLocalHost };

/**
 * True when the daemon should download/launch/own Chrome.
 *
 * - `--no-chrome` / `BB_BROWSER_NO_CHROME=1` — caller asked for no management.
 * - `--cdp-ws-url` — an explicit browser-level endpoint means an external browser.
 * - `https` CDP protocol — local managed Chrome only serves plain HTTP CDP.
 * - non-loopback `--cdp-host` — managed Chrome always listens on the local
 *   machine, so it can never serve a remote host (#83).
 */
export function shouldManageChrome(options: {
  noChrome: boolean;
  cdpWsUrl?: string;
  cdpHost: string;
  cdpProtocol?: CdpProtocol;
}): boolean {
  if (options.noChrome) return false;
  if (options.cdpWsUrl) return false;
  if (options.cdpProtocol === "https") return false;
  return isLocalHost(options.cdpHost);
}
