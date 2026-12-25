/**
 * Bot-challenge interstitial detection (#192).
 *
 * Cloudflare / Turnstile interstitials replace the target page with a short
 * verification document. Observation commands then succeed and return the
 * challenge HTML as if it were the requested content. This module flags the
 * page so the CLI can warn the caller; it never attempts to bypass or solve
 * the challenge.
 */

import type { CdpConnection } from "./cdp-connection.js";
import type { TabState } from "./tab-state.js";

export interface ChallengeSignals {
  title: string;
  bodyText: string;
  /** Interstitial-specific DOM containers that are safe to match by id. */
  domMarkers: string[];
}

const BODY_TEXT_LIMIT = 4000;

const STRONG_TITLE_PATTERNS: RegExp[] = [
  /just a moment/i,
  /attention required.*cloudflare/i,
  /确认您是人类|确认你是人类/,
  /let'?s confirm you are human/i,
  /verify you are human/i,
  /checking your browser/i,
  /human verification/i,
];

const WEAK_TITLE_PATTERNS: RegExp[] = [
  /security check/i,
  /安全检查|安全验证/,
];

const BODY_PATTERNS: RegExp[] = [
  /确认您是人类|确认你是人类/,
  /let'?s confirm you are human/i,
  /verify you are human/i,
  /checking if the site connection is secure/i,
  /complete the security check/i,
  /请完成安全验证|请验证您是真人/,
];

/** Challenge pages are short; long article text quoting a phrase is not one. */
const SHORT_CHALLENGE_TEXT_CHARS = 1200;

/**
 * Read-only page probe. Returns PRIMITIVE data only so the result survives
 * `returnByValue`; failures are handled on the daemon side.
 */
export const COLLECT_CHALLENGE_SIGNALS_SCRIPT = `(() => {
  const limit = ${BODY_TEXT_LIMIT};
  const markerIds = [
    "cf-chl",
    "challenge-form",
    "challenge-stage",
    "challenge-running",
    "cf-chl-widget",
    "cf-please-wait",
  ];
  const skipTags = { SCRIPT: 1, STYLE: 1, NOSCRIPT: 1, TEMPLATE: 1 };
  let bodyText = "";
  try {
    const root = document.body;
    if (root && typeof document.createTreeWalker === "function") {
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      const chunks = [];
      let len = 0;
      let node;
      while ((node = walker.nextNode())) {
        let skip = false;
        let el = node.parentElement;
        while (el && el !== root) {
          if (skipTags[el.tagName]) {
            skip = true;
            break;
          }
          el = el.parentElement;
        }
        if (skip) continue;
        const raw = node.nodeValue;
        if (!raw) continue;
        const trimmed = raw.trim();
        if (!trimmed) continue;
        const sep = chunks.length > 0 ? 1 : 0;
        const remaining = limit - len - sep;
        if (remaining <= 0) break;
        const piece = trimmed.length > remaining ? trimmed.slice(0, remaining) : trimmed;
        chunks.push(piece);
        len += sep + piece.length;
        if (len >= limit) break;
      }
      bodyText = chunks.join(" ");
    }
  } catch (e) {
    bodyText = "";
  }
  const domMarkers = [];
  for (const id of markerIds) {
    try {
      if (document.getElementById(id)) domMarkers.push("#" + id);
    } catch (e) {}
  }
  return {
    title: String(document.title || "").slice(0, 300),
    bodyText,
    domMarkers,
  };
})()`;

export async function collectChallengeSignals(
  cdp: CdpConnection,
  targetId: string,
): Promise<ChallengeSignals | undefined> {
  try {
    const raw = await cdp.evaluate<Partial<ChallengeSignals> | null>(
      targetId,
      COLLECT_CHALLENGE_SIGNALS_SCRIPT,
    );
    if (!raw || typeof raw !== "object") return undefined;
    return {
      title: typeof raw.title === "string" ? raw.title : "",
      bodyText: typeof raw.bodyText === "string" ? raw.bodyText : "",
      domMarkers: Array.isArray(raw.domMarkers)
        ? raw.domMarkers.filter((item): item is string => typeof item === "string")
        : [],
    };
  } catch {
    // Navigation, closed tab, detached frame: detection is best-effort.
    return undefined;
  }
}

function matchLabel(signals: ChallengeSignals): string | undefined {
  const title = signals.title.trim();
  const text = signals.bodyText.trim();
  const markers = signals.domMarkers;

  for (const pattern of STRONG_TITLE_PATTERNS) {
    if (pattern.test(title)) return `title 匹配 ${pattern.source}`;
  }

  for (const pattern of BODY_PATTERNS) {
    if (!pattern.test(text)) continue;
    if (markers.length > 0 || text.length <= SHORT_CHALLENGE_TEXT_CHARS) {
      return `页面文本匹配 ${pattern.source}`;
    }
  }

  if (markers.length >= 2) return `DOM 特征 ${markers.join(", ")}`;

  if (markers.length > 0 && WEAK_TITLE_PATTERNS.some((pattern) => pattern.test(title))) {
    return `title 与 DOM 特征 ${markers[0]}`;
  }

  return undefined;
}

/**
 * Turn collected page signals into a user-facing warning, or `undefined` when
 * the page does not look like a challenge interstitial.
 */
export function classifyChallengePage(
  signals: ChallengeSignals | undefined,
): string | undefined {
  if (!signals) return undefined;
  const evidence = matchLabel(signals);
  if (!evidence) return undefined;
  return (
    `疑似命中人机验证/风控插屏（${evidence}）：当前页面可能不是目标内容，` +
    "eval/snap/get 的结果不可信。请人工完成验证后重试，或降低请求频率 / 改用站点官方 API。"
  );
}

/** Best-effort detection for observation commands; never throws. */
export async function detectChallengeWarning(
  cdp: CdpConnection,
  targetId: string,
  tab?: TabState,
  now?: number,
): Promise<string | undefined> {
  if (tab) {
    const cached = tab.getCachedChallengeWarning(now);
    if (cached.hit) return cached.warning;
  }
  const epoch = tab?.navigationEpoch;
  const signals = await collectChallengeSignals(cdp, targetId);
  if (signals === undefined) return undefined;
  const warning = classifyChallengePage(signals);
  if (tab && epoch !== undefined) {
    tab.setCachedChallengeWarning(epoch, warning, now ?? Date.now());
  }
  return warning;
}
