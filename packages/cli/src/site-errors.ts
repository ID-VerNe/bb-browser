/**
 * Resolve the user-facing hint/action for an adapter-returned error object.
 *
 * Adapter authors know why their request failed, so an explicit hint or action
 * always wins over runtime fallbacks. When the adapter omits `hint` or
 * `action`, we classify the error into one of four categories (rate limit,
 * anti-bot / non-JSON parse failure, authentication, or generic bare error)
 * and fill in actionable recovery guidance. Non-auth errors never receive a
 * login hint.
 */

import { getCliLocale, pickLocale, type Locale } from "./i18n.js";

export interface SiteAdapterErrorShape {
  error?: string;
  hint?: string;
  action?: string;
}

export interface ResolvedSiteErrorHint {
  hint?: string;
  action?: string;
  reportable: boolean;
}

const RATE_LIMIT_ERROR_RE =
  /\b429\b|too many requests|rate.?limit|throttl|频次|频繁|限流/i;

const ANTIBOT_ERROR_RE =
  /cloudflare|turnstile|captcha|recaptcha|hcaptcha|anti.?bot|bot.?detect|human verification|verify you are human|just a moment|人机验证|安全验证|风控/i;

const NON_JSON_ERROR_RE =
  /unexpected token\s*['"]?<|is not valid json|unexpected end of json|non-json|syntaxerror.*json|html instead of json/i;

const AUTH_ERROR_RE =
  /401|403|unauthorized|forbidden|not.?logged|login.?required|sign.?in|auth/i;

export type SiteBrowserMode = "personal" | "managed" | "unknown";

export interface ResolveSiteErrorOptions {
  browserLabel?: string;
  browserMode?: SiteBrowserMode;
  locale?: Locale;
}

interface SiteErrorMessages {
  browserLabels: {
    managed: string;
    personal: string;
    default: string;
  };
  rateLimitHint: string;
  rateLimitAction: string;
  antibotHint: (browserLabel: string, domain?: string) => string;
  nonJsonHint: (browserLabel: string, domain?: string) => string;
  authManagedHint: (browserLabel: string, domain?: string) => string;
  authHint: (browserLabel: string, domain?: string) => string;
  genericHint: (browserLabel: string, domain?: string) => string;
}

const SITE_ERROR_MESSAGES: Record<Locale, SiteErrorMessages> = {
  en: {
    browserLabels: {
      managed: "the bb-browser Chrome window (isolated managed profile)",
      personal: "your personal Chrome browser",
      default: "your browser",
    },
    rateLimitHint:
      "The site rate-limited this request (HTTP 429). Wait a moment before retrying or reduce request frequency.",
    rateLimitAction: "Wait a few seconds and retry the command.",
    antibotHint: (browserLabel, domain) =>
      domain
        ? `The site triggered an anti-bot or verification check. Complete verification at https://${domain} in ${browserLabel}, then retry.`
        : `The site triggered an anti-bot or verification check. Complete verification in ${browserLabel}, then retry.`,
    nonJsonHint: (browserLabel, domain) =>
      domain
        ? `The site returned non-JSON content (often an HTML error or verification page). Open https://${domain} in ${browserLabel} to inspect the page, then retry.`
        : `The site returned non-JSON content (often an HTML error or verification page). Inspect the page in ${browserLabel}, then retry.`,
    authManagedHint: (browserLabel, domain) =>
      domain
        ? `Please log in to https://${domain} in ${browserLabel} first (or enable Chrome remote debugging to attach your personal Chrome), then retry.`
        : `Please log in to the site in ${browserLabel} first (or enable Chrome remote debugging to attach your personal Chrome), then retry.`,
    authHint: (browserLabel, domain) =>
      domain
        ? `Please log in to https://${domain} in ${browserLabel} first, then retry.`
        : `Please log in to the site in ${browserLabel} first, then retry.`,
    genericHint: (browserLabel, domain) =>
      domain
        ? `The adapter request failed. Check https://${domain} in ${browserLabel} or retry; if the issue persists, report it.`
        : `The adapter request failed. Check the target site in ${browserLabel} or retry; if the issue persists, report it.`,
  },
  "zh-CN": {
    browserLabels: {
      managed: "bb-browser 专用 Chrome 窗口（独立托管配置）",
      personal: "你的个人 Chrome 浏览器",
      default: "浏览器",
    },
    rateLimitHint: "目标网站对当前请求触发了限流（HTTP 429）。请稍等片刻后重试，或降低请求频率。",
    rateLimitAction: "请等待几秒后重试命令。",
    antibotHint: (browserLabel, domain) =>
      domain
        ? `目标网站触发了反爬或人机验证。请在${browserLabel}中打开 https://${domain} 完成验证后重试。`
        : `目标网站触发了反爬或人机验证。请在${browserLabel}中完成验证后重试。`,
    nonJsonHint: (browserLabel, domain) =>
      domain
        ? `目标网站返回了非 JSON 内容（通常是 HTML 错误页或验证页）。请在${browserLabel}中打开 https://${domain} 检查页面状态后重试。`
        : `目标网站返回了非 JSON 内容（通常是 HTML 错误页或验证页）。请在${browserLabel}中检查页面状态后重试。`,
    authManagedHint: (browserLabel, domain) =>
      domain
        ? `请先在${browserLabel}中登录 https://${domain}（或开启 Chrome 远程调试以复用个人 Chrome 登录态），然后重试。`
        : `请先在${browserLabel}中登录目标网站（或开启 Chrome 远程调试以复用个人 Chrome 登录态），然后重试。`,
    authHint: (browserLabel, domain) =>
      domain
        ? `请先在${browserLabel}中登录 https://${domain}，然后重试。`
        : `请先在${browserLabel}中登录目标网站，然后重试。`,
    genericHint: (browserLabel, domain) =>
      domain
        ? `adapter 请求失败。请在${browserLabel}中检查 https://${domain} 或重试；如问题持续存在，请提交反馈。`
        : `adapter 请求失败。请在${browserLabel}中检查目标网站或重试；如问题持续存在，请提交反馈。`,
  },
};

function defaultBrowserLabelForMode(mode: SiteBrowserMode | undefined, locale: Locale): string {
  const m = pickLocale(SITE_ERROR_MESSAGES, locale);
  switch (mode) {
    case "managed":
      return m.browserLabels.managed;
    case "personal":
      return m.browserLabels.personal;
    default:
      return m.browserLabels.default;
  }
}

function classifyFallbackHint(
  errorText: string,
  domain: string | undefined,
  browserLabel: string,
  browserMode: SiteBrowserMode | undefined,
  locale: Locale,
): ResolvedSiteErrorHint {
  const m = pickLocale(SITE_ERROR_MESSAGES, locale);
  const openAction = domain ? `bb-browser open https://${domain}` : "bb-browser tab list";

  if (RATE_LIMIT_ERROR_RE.test(errorText)) {
    return {
      hint: m.rateLimitHint,
      action: m.rateLimitAction,
      reportable: false,
    };
  }

  if (ANTIBOT_ERROR_RE.test(errorText)) {
    return {
      hint: m.antibotHint(browserLabel, domain),
      action: openAction,
      reportable: false,
    };
  }

  if (NON_JSON_ERROR_RE.test(errorText)) {
    return {
      hint: m.nonJsonHint(browserLabel, domain),
      action: openAction,
      reportable: true,
    };
  }

  if (AUTH_ERROR_RE.test(errorText)) {
    if (browserMode === "managed") {
      return {
        hint: m.authManagedHint(browserLabel, domain),
        action: openAction,
        reportable: false,
      };
    }
    return {
      hint: m.authHint(browserLabel, domain),
      action: openAction,
      reportable: false,
    };
  }

  return {
    hint: m.genericHint(browserLabel, domain),
    action: openAction,
    reportable: true,
  };
}

export function resolveSiteErrorHint(
  errObj: SiteAdapterErrorShape,
  domain?: string,
  browserLabelOrOptions?: string | ResolveSiteErrorOptions,
): ResolvedSiteErrorHint {
  const adapterHint =
    typeof errObj.hint === "string" && errObj.hint.trim() ? errObj.hint.trim() : undefined;
  const adapterAction =
    typeof errObj.action === "string" && errObj.action.trim() ? errObj.action.trim() : undefined;

  const locale =
    (typeof browserLabelOrOptions === "object" ? browserLabelOrOptions?.locale : undefined) ??
    getCliLocale();
  const browserMode =
    typeof browserLabelOrOptions === "object" ? browserLabelOrOptions?.browserMode : undefined;
  const browserLabel =
    typeof browserLabelOrOptions === "string"
      ? browserLabelOrOptions
      : browserLabelOrOptions?.browserLabel ?? defaultBrowserLabelForMode(browserMode, locale);

  const fallback = classifyFallbackHint(errObj.error ?? "", domain, browserLabel, browserMode, locale);

  return {
    hint: adapterHint ?? fallback.hint,
    action: adapterAction ?? fallback.action,
    reportable: fallback.reportable,
  };
}
