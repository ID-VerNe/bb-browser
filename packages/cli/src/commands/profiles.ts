/**
 * `bb-browser profiles` — list discovered local Chromium-family browser profiles.
 *
 * Strictly read-only: scans local `Local State` files without starting the
 * daemon or launching Chrome.
 */

import {
  discoverChromeProfiles,
  type DiscoverChromeProfilesOptions,
  type DiscoveredChromeProfile,
} from "@bb-browser/shared";
import { getCliLocale, pickLocale, type Locale } from "../i18n.js";

export interface ProfilesCommandOptions {
  json?: boolean;
  locale?: Locale;
  /** Test seam for profile discovery. */
  discover?: (options?: DiscoverChromeProfilesOptions) => DiscoveredChromeProfile[];
  /** Test seam for output stream (defaults to console.log). */
  log?: (line: string) => void;
}

interface ProfilesMessages {
  emptyTitle: string;
  emptyTip: string;
  headers: [string, string, string, string, string];
}

const PROFILES_MESSAGES: Record<Locale, ProfilesMessages> = {
  en: {
    emptyTitle: "No local Chromium profiles found.",
    emptyTip:
      "Tip: you can also use a custom persistent directory with --profile <path> (e.g. --profile ~/.bb-profiles/staging).",
    headers: ["BROWSER", "PROFILE", "DIRECTORY", "SELECTOR", "PATH"],
  },
  "zh-CN": {
    emptyTitle: "未找到本地 Chromium 配置文件。",
    emptyTip:
      "提示：也可以使用 --profile <path> 指定自定义持久化目录（例如 --profile ~/.bb-profiles/staging）。",
    headers: ["浏览器", "配置名称", "目录", "选择器", "路径"],
  },
};

function displayWidth(value: string): number {
  let width = 0;
  for (const ch of value) {
    const code = ch.codePointAt(0) ?? 0;
    // Basic CJK / fullwidth characters occupy 2 terminal columns.
    width += code >= 0x1100 && (code <= 0x115f || (code >= 0x2e80 && code <= 0xa4cf) || (code >= 0xac00 && code <= 0xd7a3) || (code >= 0xf900 && code <= 0xfaff) || (code >= 0xfe10 && code <= 0xfe6f) || (code >= 0xff00 && code <= 0xff60) || (code >= 0xffe0 && code <= 0xffe6)) ? 2 : 1;
  }
  return width;
}

function padRight(value: string, width: number): string {
  const current = displayWidth(value);
  return current >= width ? value : value + " ".repeat(width - current);
}

/**
 * Render discovered profiles as an aligned plain-text table.
 */
export function formatProfilesTable(
  profiles: readonly DiscoveredChromeProfile[],
  locale: Locale = getCliLocale(),
): string {
  const m = pickLocale(PROFILES_MESSAGES, locale);
  if (profiles.length === 0) {
    return `${m.emptyTitle}\n${m.emptyTip}`;
  }

  const headers = m.headers;
  const rows = profiles.map((p) => [
    p.browser,
    p.name,
    p.directory,
    `${p.browserId}:${p.name}`,
    p.profileDir,
  ]);

  const widths = headers.map((header, col) =>
    Math.max(displayWidth(header), ...rows.map((row) => displayWidth(row[col]))),
  );

  const lines: string[] = [];
  lines.push(headers.map((h, i) => (i === headers.length - 1 ? h : padRight(h, widths[i]))).join("  "));
  lines.push(widths.map((w) => "-".repeat(w)).join("  "));
  for (const row of rows) {
    lines.push(row.map((cell, i) => (i === row.length - 1 ? cell : padRight(cell, widths[i]))).join("  "));
  }
  return lines.join("\n");
}

export async function profilesCommand(options: ProfilesCommandOptions = {}): Promise<void> {
  const discover = options.discover ?? discoverChromeProfiles;
  const log = options.log ?? ((line: string) => console.log(line));
  const profiles = discover();

  if (options.json) {
    log(JSON.stringify({ profiles }, null, 2));
    return;
  }

  log(formatProfilesTable(profiles, options.locale ?? getCliLocale()));
}
