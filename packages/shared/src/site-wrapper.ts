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
 * Build the read-only `__bbCheckHtmlResponse(resp, html, doc)` helper injected
 * into both daemon and OpenClaw adapter wrappers.
 *
 * Inspects response status, final URL path/host, challenge selectors, page
 * title, and short body text using the same read-only signals as
 * `buildCatchBody`. Returns `null` for normal HTML pages or a structured
 * `{ error, hint, action }` object when an anti-bot, rate-limit, or login wall
 * is detected.
 */
function buildHtmlWallCheckHelper(domain?: string, browserLabel = "your browser"): string {
  const expectedDomainJson = JSON.stringify((domain || "").trim().toLowerCase());
  const siteUrlJson = JSON.stringify(domain ? `https://${domain}` : "");
  const browserLabelJson = JSON.stringify(browserLabel);

  return `function __bbCheckHtmlResponse(__resp, __html, __doc) {
  const __expectedDomain = ${expectedDomainJson};
  const __browserLabel = ${browserLabelJson};
  let __siteUrl = ${siteUrlJson};
  if (!__siteUrl && typeof location !== "undefined" && location && typeof location.href === "string" && /^https?:\\/\\//i.test(location.href)) {
    __siteUrl = location.href;
  }
  const __openAction = __siteUrl ? ("bb-browser open " + __siteUrl) : "bb-browser tab list";
  const __status = (__resp && typeof __resp === "object" && typeof __resp.status === "number") ? __resp.status : 0;
  const __finalUrl = (__resp && typeof __resp === "object" && typeof __resp.url === "string") ? __resp.url : "";
  const __rawHtml = typeof __html === "string" ? __html : "";

  if (__status === 429) {
    return {
      error: "HTTP 429: Rate limit exceeded",
      hint: "The site rate-limited this request (HTTP 429). Wait a moment before retrying or reduce request frequency.",
      action: "Wait a few seconds and retry the command.",
    };
  }

  let __challengeDetected = false;
  const __challengeSelectors = [
    "#cf-chl",
    "#challenge-form",
    "#challenge-stage",
    "#challenge-running",
    "#cf-chl-widget",
    "#cf-please-wait",
    'iframe[src*="challenges.cloudflare.com"]',
    ".cf-turnstile",
    ".g-recaptcha",
    ".h-captcha",
    'iframe[src*="turnstile"]',
  ];
  const __challengeTitleRe = /just a moment|attention required.*cloudflare|checking your browser|human verification|verify you are human|let'?s confirm you are human|captcha|access denied|are you a robot|确认您是人类|确认你是人类|安全验证|人机验证/i;
  const __challengeBodyRe = /checking if the site connection is secure|complete the security check|verify you are human|let'?s confirm you are human|enable javascript and cookies to continue|performing security verification|确认您是人类|确认你是人类|请完成安全验证|请验证您是真人/i;
  const __challengeHtmlRe = /id=["'](?:cf-chl|challenge-form|challenge-stage|challenge-running|cf-chl-widget|cf-please-wait)["']|class=["'][^"']*(?:cf-turnstile|g-recaptcha|h-captcha)[^"']*["']|challenges\\.cloudflare\\.com/i;

  let __title = "";
  let __bodyText = "";

  if (__doc && typeof __doc === "object") {
    try {
      for (const __sel of __challengeSelectors) {
        if (typeof __doc.querySelector === "function" && __doc.querySelector(__sel)) {
          __challengeDetected = true;
          break;
        }
      }
      __title = String(__doc.title || "").slice(0, 300);
      if (!__challengeDetected && __challengeTitleRe.test(__title)) {
        __challengeDetected = true;
      }
      if (__doc.body) {
        __bodyText = String(__doc.body.innerText || __doc.body.textContent || "").slice(0, 4000).trim();
        if (!__challengeDetected && __bodyText.length <= 1200 && __challengeBodyRe.test(__bodyText)) {
          __challengeDetected = true;
        }
      }
    } catch (_probeErr) {}
  }

  if (!__challengeDetected && __rawHtml) {
    if (__challengeHtmlRe.test(__rawHtml)) {
      __challengeDetected = true;
    } else {
      if (!__title) {
        const __tm = __rawHtml.match(/<title[^>]*>([\\s\\S]*?)<\\/title>/i);
        if (__tm) __title = __tm[1].replace(/\\s+/g, " ").trim().slice(0, 300);
      }
      if (__title && __challengeTitleRe.test(__title)) {
        __challengeDetected = true;
      }
      if (!__challengeDetected && !__bodyText) {
        const __stripped = __rawHtml
          .replace(/<script[\\s\\S]*?<\\/script>/gi, " ")
          .replace(/<style[\\s\\S]*?<\\/style>/gi, " ")
          .replace(/<[^>]+>/g, " ")
          .replace(/\\s+/g, " ")
          .trim()
          .slice(0, 4000);
        __bodyText = __stripped;
        if (__bodyText.length <= 1200 && __challengeBodyRe.test(__bodyText)) {
          __challengeDetected = true;
        }
      }
    }
  }

  if (__challengeDetected) {
    return {
      error: __status ? ("Anti-bot or verification challenge detected (HTTP " + __status + ")") : "Anti-bot or verification challenge detected",
      hint: "The page appears to be showing an anti-bot, captcha, or Cloudflare Turnstile verification challenge. Complete the verification manually in " + __browserLabel + ", then retry.",
      action: __openAction,
    };
  }

  if (__status === 401 || __status === 403) {
    return {
      error: "HTTP " + __status + ": Authentication required or access forbidden",
      hint: __siteUrl
        ? ("Please log in to " + __siteUrl + " in " + __browserLabel + " first, then retry.")
        : ("Please log in to the site in " + __browserLabel + " first, then retry."),
      action: __openAction,
    };
  }

  if (__finalUrl) {
    try {
      const __parsedUrl = new URL(__finalUrl);
      const __host = __parsedUrl.hostname.toLowerCase();
      const __path = __parsedUrl.pathname.toLowerCase();
      if (/(?:^|\\/)(?:captcha|challenge|verify|checkpoint|bot-check)(?:\\/|$)/i.test(__path)) {
        return {
          error: "Anti-bot or verification challenge redirect detected (" + __finalUrl + ")",
          hint: "The request was redirected to a verification page. Complete the check in " + __browserLabel + ", then retry.",
          action: __openAction,
        };
      }
      const __isLoginPath = /(?:^|\\/)(?:login|log-in|signin|sign-in|auth\\/login|oauth|sso|session\\/new)(?:\\/|$)/i.test(__path);
      const __isOffDomainAuthHost =
        Boolean(__expectedDomain) &&
        __host !== __expectedDomain &&
        !__host.endsWith("." + __expectedDomain) &&
        /(?:^|\\.)(?:login|signin|auth|sso|accounts?|id)\\./i.test(__host);
      if (__isLoginPath || __isOffDomainAuthHost) {
        return {
          error: "Login required (redirected to " + __finalUrl + ")",
          hint: __siteUrl
            ? ("Please log in to " + __siteUrl + " in " + __browserLabel + " first, then retry.")
            : ("Please log in to the site in " + __browserLabel + " first, then retry."),
          action: __openAction,
        };
      }
    } catch (_urlErr) {}
  }

  const __loginTitleRe = /^(?:sign\\s*in|log\\s*in|login|登录|登入)\\b|\\b(?:sign\\s*in\\s+to|log\\s*in\\s+to)\\b/i;
  const __loginBodyRe = /(?:please\\s+(?:log\\s*in|sign\\s*in)|sign\\s*in\\s+to\\s+continue|log\\s*in\\s+to\\s+continue|authentication\\s+required|请先登录|登录后查看)/i;
  if (__bodyText.length <= 1200 && (__loginTitleRe.test(__title) || __loginBodyRe.test(__bodyText))) {
    return {
      error: "Login required",
      hint: __siteUrl
        ? ("Please log in to " + __siteUrl + " in " + __browserLabel + " first, then retry.")
        : ("Please log in to the site in " + __browserLabel + " first, then retry."),
      action: __openAction,
    };
  }

  return null;
}`;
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
  const wallCheckHelper = buildHtmlWallCheckHelper(options.domain, options.browserLabel);
  const catchBody = buildCatchBody(options.domain, options.browserLabel);
  return `(async function(){try{${wallCheckHelper}\n${helperScript}\nreturn await (${jsBody})(${argsJson});}catch(__err){${catchBody}}})()`;
}

/**
 * Compose the OpenClaw evaluation arrow function with a runtime error boundary.
 */
export function buildOpenClawAdapterFn(
  jsBody: string,
  argsJson: string,
  options: SiteWrapperOptions = {},
): string {
  const browserLabel = options.browserLabel ?? "your OpenClaw browser";
  const wallCheckHelper = buildHtmlWallCheckHelper(options.domain, browserLabel);
  const catchBody = buildCatchBody(options.domain, browserLabel);
  return `async () => { try { ${wallCheckHelper}\nconst __fn = ${jsBody}; return await __fn(${argsJson}); } catch (__err) {${catchBody}} }`;
}
