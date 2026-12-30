/**
 * Shared types and pure helpers for CLI/batch request builders.
 *
 * Kept in a leaf module (no imports from ./commands/*) so command modules and
 * the central registry in ./request-builders.ts never form circular imports.
 */

import type { Request } from "@bb-browser/shared";
import { CliUsageError } from "./cli-errors.js";
import type { ParsedArgs } from "./parse-args.js";

export interface RequestBuildDefaults {
  /** Fallback tab ID (e.g. `batch --tab <id>` or direct standalone call). */
  defaultTabId?: string | number;
  /**
   * Execution context: `"batch"` enforces batch-only restrictions (rejecting
   * CLI-only polling/wait flags and local-only subcommands).
   */
  mode?: "standalone" | "batch";
}

export type CommandRequestBuilder = (
  parsed: ParsedArgs,
  defaults?: RequestBuildDefaults,
) => Request;

/** Resolve the effective tabId from explicit `--tab` or fallback defaultTabId. */
export function resolveTabId(
  parsed: ParsedArgs,
  defaults?: RequestBuildDefaults,
): string | number | undefined {
  return parsed.flags.tab ?? defaults?.defaultTabId;
}

/**
 * Parse `--since <seq|last_action>` into the typed daemon `Request["since"]`.
 * Accepts `"last_action"` or a non-negative integer sequence number; rejects
 * invalid strings with `CliUsageError`.
 */
export function parseSinceValue(raw: string | undefined): Request["since"] {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (trimmed === "") {
    throw new CliUsageError(
      `Invalid --since ${JSON.stringify(raw)}: expected a non-negative integer or "last_action"`,
    );
  }
  if (trimmed === "last_action") return "last_action";
  if (/^\d+$/.test(trimmed)) {
    const num = Number(trimmed);
    if (Number.isSafeInteger(num) && num >= 0) return num;
  }
  throw new CliUsageError(
    `Invalid --since ${JSON.stringify(raw)}: expected a non-negative integer or "last_action"`,
  );
}

/**
 * Parse and validate an HTTP status code (integer in 100..599) for commands
 * such as `network route --status <n>`.
 */
export function parseHttpStatusCode(raw: string, flagName = "--status"): number {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new CliUsageError(
      `Invalid ${flagName} ${JSON.stringify(raw)}: expected an integer HTTP status code between 100 and 599`,
    );
  }
  const code = Number(trimmed);
  if (!Number.isInteger(code) || code < 100 || code > 599) {
    throw new CliUsageError(
      `Invalid ${flagName} ${JSON.stringify(raw)}: HTTP status code must be between 100 and 599`,
    );
  }
  return code;
}

/** Construct a minimal `ParsedArgs` for standalone command entrypoints. */
export function createParsedArgs(
  command: string,
  args: string[] = [],
  flags: Partial<ParsedArgs["flags"]> = {},
  rawValues?: Record<string, string>,
): ParsedArgs {
  return {
    command,
    args,
    ...(rawValues !== undefined ? { rawValues } : {}),
    flags: {
      json: false,
      help: false,
      version: false,
      interactive: false,
      compact: false,
      ...flags,
    },
  };
}

/**
 * Reject CLI-only polling/wait/output flags that cannot execute inside a
 * single daemon batch step.
 */
export function rejectBatchOnlyFlags(
  cmd: string,
  parsed: ParsedArgs,
  defaults?: RequestBuildDefaults,
): void {
  if (defaults?.mode !== "batch") return;

  if (parsed.flags.waitFor !== undefined) {
    throw new CliUsageError(
      `批处理不支持 "${cmd}" 的 --wait-for 选项（CLI 轮询标志仅支持独立命令）`,
    );
  }
  if (parsed.flags.waitNetworkIdle) {
    throw new CliUsageError(
      `批处理不支持 "${cmd}" 的 --wait-network-idle 选项（CLI 等待标志仅支持独立命令）`,
    );
  }
  if (parsed.flags.jq !== undefined) {
    throw new CliUsageError(
      `批处理不支持 --jq 选项（--jq 仅支持独立的 site 命令）`,
    );
  }
  if (parsed.flags.openclaw) {
    throw new CliUsageError(
      `批处理不支持 --openclaw 选项（仅支持独立的 site 命令）`,
    );
  }
}
