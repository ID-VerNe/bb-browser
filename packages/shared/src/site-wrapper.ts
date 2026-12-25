/**
 * Runtime error boundary wrapper for site adapter execution.
 *
 * Wraps adapter JS bodies (both the daemon CDP IIFE and the OpenClaw
 * evaluation arrow function) in a `try { return await ... } catch` boundary
 * so uncaught exceptions (such as `SyntaxError` from `resp.json()` on an HTML
 * login/challenge page or `TypeError` from `fetch`) are converted into
 * structured `{ error, hint, action }` objects instead of raw evaluation
 * crashes.
 *
 * Challenge detection is strictly read-only and never attempts automated
 * bypasses.
 */

export interface SiteWrapperOptions {
  /** Optional shared _helper.js source prepended inside the execution scope. */
  helperScript?: string;
  /** Adapter domain from @meta, used to construct recovery actions. */
  domain?: string;
  /** Human-readable browser label (e.g. "your browser" or "your OpenClaw browser"). */
  browserLabel?: string;
}

/**
 * Build the JS catch-block body that converts an uncaught exception `__err`
 * into a structured `{ error, hint, action }` object.
 */
function buildCatchBody(domain?: string, browserLabel = "your browser"): string {
  const siteUrlJson = JSON.stringify(domain ? `https://${domain}` : "");
  const browserLabelJson = JSON.stringify(browserLabel);

  return `
    if (__err && typeof __err === "object" && typeof __err.error === "string" && __err.error.trim()) {
      return {
        error: __err.error.trim(),
        ...(typeof __err.hint === "string" && __err.hint.trim() ? { hint: __err.hint.trim() } : {}),
        ...(typeof __err.action === "string" && __err.action.trim() ? { action: __err.action.trim() } : {}),
      };
    }
    const __errName = (__err && typeof __err === "object" && "name" in __err && __err.name) ? String(__err.name) : "";
    const __errMsg = (__err && typeof __err === "object" && "message" in __err && __err.message) ? String(__err.message) : String(__err ?? "Unknown error");
    const __rawError = __errName && !__errMsg.startsWith(__errName) ? (__errName + ": " + __errMsg) : __errMsg;
    const __browserLabel = ${browserLabelJson};
    let __siteUrl = ${siteUrlJson};
    if (!__siteUrl && typeof location !== "undefined" && location && typeof location.href === "string" && /^https?:\\/\\//i.test(location.href)) {
      __siteUrl = location.href;
    }
    const __openAction = __siteUrl ? ("bb-browser open " + __siteUrl) : "bb-browser tab list";

    let __challengeDetected = false;
    if (typeof document !== "undefined" && document) {
      try {
        const __selectors = [
          "#cf-chl",
          "#challenge-form",
          "#challenge-stage",
          "#challenge-running",
          "#cf-chl-widget",
          "#cf-please-wait",
          'iframe[src*="challenges.cloudflare.com"]',
          ".cf-turnstile",
        ];
        for (const __sel of __selectors) {
          if (typeof document.querySelector === "function" && document.querySelector(__sel)) {
            __challengeDetected = true;
            break;
          }
        }
        if (!__challengeDetected) {
          const __title = String(document.title || "").slice(0, 300);
          if (/just a moment|attention required.*cloudflare|checking your browser|human verification|verify you are human|let'?s confirm you are human|确认您是人类|确认你是人类|安全验证|人机验证/i.test(__title)) {
            __challengeDetected = true;
          }
        }
        if (!__challengeDetected && document.body) {
          const __bodyText = String(document.body.innerText || "").slice(0, 4000).trim();
          if (__bodyText.length <= 1200 && /checking if the site connection is secure|complete the security check|verify you are human|let'?s confirm you are human|确认您是人类|确认你是人类|请完成安全验证|请验证您是真人/i.test(__bodyText)) {
            __challengeDetected = true;
          }
        }
      } catch (_probeErr) {}
    }

    if (__challengeDetected) {
      return {
        error: "Anti-bot or verification challenge detected (" + __rawError + ")",
        hint: "The page appears to be showing an anti-bot or Cloudflare Turnstile verification challenge. Complete the verification manually in " + __browserLabel + ", then retry.",
        action: __openAction,
      };
    }

    if (/\\b429\\b|too many requests|rate.?limit/i.test(__rawError)) {
      return {
        error: __rawError,
        hint: "The site rate-limited this request (HTTP 429). Wait a moment before retrying or reduce request frequency.",
        action: "Wait a few seconds and retry the command.",
      };
    }

    if (__errName === "SyntaxError" || /unexpected token|is not valid json|unexpected end of json/i.test(__errMsg)) {
      return {
        error: __rawError,
        hint: "The site returned non-JSON content (often an HTML login page, expired session, or temporary error page). Open the site in " + __browserLabel + " to verify your session, then retry.",
        action: __openAction,
      };
    }

    if (__errName === "TypeError" && /fetch|network|load failed/i.test(__errMsg)) {
      return {
        error: __rawError,
        hint: "Network request failed while running the adapter. Check your connection or open the site in " + __browserLabel + " to confirm it is reachable, then retry.",
        action: __openAction,
      };
    }

    if (/401|403|unauthorized|forbidden|not.?logged|login.?required|sign.?in|auth/i.test(__rawError)) {
      return {
        error: __rawError,
        hint: __siteUrl
          ? ("Please log in to " + __siteUrl + " in " + __browserLabel + " first, then retry.")
          : ("Please log in to the site in " + __browserLabel + " first, then retry."),
        action: __openAction,
      };
    }

    return {
      error: __rawError,
      hint: "Adapter threw an uncaught runtime error. The site may have changed its page structure or API, or your session may have expired.",
      action: __openAction,
    };
  `;
}

/**
 * Compose the daemon CDP evaluation IIFE with a runtime error boundary.
 */
export function buildSiteAdapterScript(
  jsBody: string,
  argsJson: string,
  options: SiteWrapperOptions = {},
): string {
  const helperScript = options.helperScript ?? "";
  const catchBody = buildCatchBody(options.domain, options.browserLabel);
  return `(async function(){try{${helperScript}\nreturn await (${jsBody})(${argsJson});}catch(__err){${catchBody}}})()`;
}

/**
 * Compose the OpenClaw evaluation arrow function with a runtime error boundary.
 */
export function buildOpenClawAdapterFn(
  jsBody: string,
  argsJson: string,
  options: SiteWrapperOptions = {},
): string {
  const catchBody = buildCatchBody(options.domain, options.browserLabel ?? "your OpenClaw browser");
  return `async () => { try { const __fn = ${jsBody}; return await __fn(${argsJson}); } catch (__err) {${catchBody}} }`;
}
