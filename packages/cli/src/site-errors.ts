/**
 * Resolve the user-facing hint/action for an adapter-returned error object.
 *
 * Adapter authors know why their request failed, so an explicit hint or action
 * always wins over runtime fallbacks. When the adapter omits `hint` or
 * `action`, we classify the error into one of four categories (rate limit,
 * anti-bot / non-JSON parse failure, authentication, or generic bare error)
 * and fill in actionable recovery guidance. Non-auth errors never receive a
 * login hint. `browserLabel` lets the OpenClaw path keep its own wording.
 */

export interface SiteAdapterErrorShape {
  error?: string;
  hint?: string;
  action?: string;
}

export interface ResolvedSiteErrorHint {
  hint?: string;
  action?: string;
}

const RATE_LIMIT_ERROR_RE =
  /\b429\b|too many requests|rate.?limit|throttl|频次|频繁|限流/i;

const ANTIBOT_ERROR_RE =
  /cloudflare|turnstile|captcha|recaptcha|hcaptcha|anti.?bot|bot.?detect|human verification|verify you are human|just a moment|人机验证|安全验证|风控/i;

const NON_JSON_ERROR_RE =
  /unexpected token\s*['"]?<|is not valid json|unexpected end of json|non-json|syntaxerror.*json|html instead of json/i;

const AUTH_ERROR_RE =
  /401|403|unauthorized|forbidden|not.?logged|login.?required|sign.?in|auth/i;

function classifyFallbackHint(
  errorText: string,
  domain?: string,
  browserLabel = "your browser",
): ResolvedSiteErrorHint {
  const openAction = domain ? `bb-browser open https://${domain}` : "bb-browser tab list";

  if (RATE_LIMIT_ERROR_RE.test(errorText)) {
    return {
      hint: "The site rate-limited this request (HTTP 429). Wait a moment before retrying or reduce request frequency.",
      action: "Wait a few seconds and retry the command.",
    };
  }

  if (ANTIBOT_ERROR_RE.test(errorText)) {
    return {
      hint: domain
        ? `The site triggered an anti-bot or verification check. Complete verification at https://${domain} in ${browserLabel}, then retry.`
        : `The site triggered an anti-bot or verification check. Complete verification in ${browserLabel}, then retry.`,
      action: openAction,
    };
  }

  if (NON_JSON_ERROR_RE.test(errorText)) {
    return {
      hint: domain
        ? `The site returned non-JSON content (often an HTML error or verification page). Open https://${domain} in ${browserLabel} to inspect the page, then retry.`
        : `The site returned non-JSON content (often an HTML error or verification page). Inspect the page in ${browserLabel}, then retry.`,
      action: openAction,
    };
  }

  if (AUTH_ERROR_RE.test(errorText)) {
    return {
      hint: domain
        ? `Please log in to https://${domain} in ${browserLabel} first, then retry.`
        : `Please log in to the site in ${browserLabel} first, then retry.`,
      action: openAction,
    };
  }

  return {
    hint: domain
      ? `The adapter request failed. Check https://${domain} in ${browserLabel} or retry; if the issue persists, report it.`
      : `The adapter request failed. Check the target site in ${browserLabel} or retry; if the issue persists, report it.`,
    action: openAction,
  };
}

export function resolveSiteErrorHint(
  errObj: SiteAdapterErrorShape,
  domain?: string,
  browserLabel = "your browser",
): ResolvedSiteErrorHint {
  const adapterHint =
    typeof errObj.hint === "string" && errObj.hint.trim() ? errObj.hint.trim() : undefined;
  const adapterAction =
    typeof errObj.action === "string" && errObj.action.trim() ? errObj.action.trim() : undefined;

  if (adapterHint && adapterAction) {
    return { hint: adapterHint, action: adapterAction };
  }

  const fallback = classifyFallbackHint(errObj.error ?? "", domain, browserLabel);

  return {
    hint: adapterHint ?? fallback.hint,
    action: adapterAction ?? fallback.action,
  };
}
