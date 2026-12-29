/**
 * Per-command help rendering for `bb-browser <command> --help`.
 *
 * The declarative command data (usage/summary/args/options/notes) and the
 * cross-cutting semantics (`--tab`, `--jq`, passthrough) live in
 * `command-registry.ts`. This module only renders a registry entry; the
 * global HELP_TEXT overview stays in `index.ts`.
 *
 * The rendered layout is intentionally unchanged (same section titles,
 * column padding, trailing common options) so existing help snapshots and
 * substring assertions remain valid.
 */

import { normalizeCommand } from "./command-alias.js";
import {
  COMMAND_REGISTRY,
  CLI_COMMAND_HELP_KEYS,
  COMMON_OPTIONS,
  type CommandHelpEntry,
  type HelpLine,
} from "./command-registry.js";

/**
 * Compatibility view of the help data. New code should use
 * `COMMAND_REGISTRY` (which also carries tab/jq/passthrough metadata).
 */
export const COMMAND_HELP: Record<string, CommandHelpEntry> = Object.fromEntries(
  Object.entries(COMMAND_REGISTRY).map(([name, entry]) => [name, entry]),
);

function renderSection(title: string, lines: HelpLine[]): string[] {
  const width = Math.max(...lines.map(([flag]) => flag.length)) + 2;
  return [
    "",
    `${title}:`,
    ...lines.map(([flag, description]) => `  ${flag.padEnd(width)}${description}`),
  ];
}

export function renderCommandHelp(entry: CommandHelpEntry): string {
  const lines: string[] = [entry.summary, "", "用法:"];
  for (const usage of entry.usage) lines.push(`  ${usage}`);
  if (entry.args?.length) lines.push(...renderSection("参数", entry.args));
  if (entry.options?.length) lines.push(...renderSection("选项", entry.options));
  if (entry.notes?.length) {
    lines.push("", "说明:");
    for (const note of entry.notes) lines.push(`  ${note}`);
  }
  lines.push(...renderSection("通用选项", COMMON_OPTIONS));
  return lines.join("\n");
}

export function getCommandHelp(command: string | null | undefined): string | null {
  if (!command) return null;
  const entry = COMMAND_REGISTRY[normalizeCommand(command)];
  return entry ? renderCommandHelp(entry) : null;
}

/** Commands that have a dedicated help page (for tests / discovery). */
export { CLI_COMMAND_HELP_KEYS };
