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

export interface ProfilesCommandOptions {
  json?: boolean;
  /** Test seam for profile discovery. */
  discover?: (options?: DiscoverChromeProfilesOptions) => DiscoveredChromeProfile[];
  /** Test seam for output stream (defaults to console.log). */
  log?: (line: string) => void;
}

function padRight(value: string, width: number): string {
  return value.length >= width ? value : value + " ".repeat(width - value.length);
}

/**
 * Render discovered profiles as an aligned plain-text table.
 */
export function formatProfilesTable(profiles: readonly DiscoveredChromeProfile[]): string {
  if (profiles.length === 0) {
    return (
      "No local Chromium profiles found.\n" +
      "Tip: you can also use a custom persistent directory with --profile <path> (e.g. --profile ~/.bb-profiles/staging)."
    );
  }

  const headers = ["BROWSER", "PROFILE", "DIRECTORY", "SELECTOR", "PATH"];
  const rows = profiles.map((p) => [
    p.browser,
    p.name,
    p.directory,
    `${p.browserId}:${p.name}`,
    p.profileDir,
  ]);

  const widths = headers.map((header, col) =>
    Math.max(header.length, ...rows.map((row) => row[col].length)),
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

  log(formatProfilesTable(profiles));
}
