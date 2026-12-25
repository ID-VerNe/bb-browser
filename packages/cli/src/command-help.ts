/**
 * Per-command help for `bb-browser <command> --help`.
 *
 * Rendered directly from `COMMAND_REGISTRY` and `FLAG_REGISTRY` so help text
 * and runtime flag validation never drift apart (#145).
 */

import { normalizeCommand } from "./command-alias.js";
import {
  COMMAND_REGISTRY,
  FLAG_BY_NAME,
  formatFlagLabel,
  getCommandOptionHelpLines,
  type HelpLine,
} from "./command-registry.js";

export interface CommandHelpEntry {
  usage: readonly string[];
  summary: string;
  args?: readonly HelpLine[];
  options?: readonly HelpLine[];
  /** Optional free-form notes rendered after options (e.g. timeout semantics). */
  notes?: readonly string[];
}

const COMMON_OPTIONS: HelpLine[] = [
  [formatFlagLabel(FLAG_BY_NAME["--json"], false), FLAG_BY_NAME["--json"].description],
];

export const COMMAND_HELP: Record<string, CommandHelpEntry> = Object.fromEntries(
  Object.entries(COMMAND_REGISTRY).map(([name, def]) => {
    const options = getCommandOptionHelpLines(name);
    const entry: CommandHelpEntry = {
      usage: def.usage,
      summary: def.summary,
      ...(def.args?.length ? { args: def.args } : {}),
      ...(options.length ? { options } : {}),
      ...(def.notes?.length ? { notes: def.notes } : {}),
    };
    return [name, entry];
  }),
);

function renderSection(title: string, lines: readonly HelpLine[]): string[] {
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
  const entry = COMMAND_HELP[normalizeCommand(command)];
  return entry ? renderCommandHelp(entry) : null;
}

/** Commands that have a dedicated help page (for tests / discovery). */
export const CLI_COMMAND_HELP_KEYS = Object.keys(COMMAND_HELP);
