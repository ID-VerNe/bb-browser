/**
 * `bb-browser config` — inspect and change local CLI settings (#199).
 *
 * Currently one key: `update-interval` (registry update-check window, default
 * 6h, format `<positive integer><m|h|d>`, range 1m ~ 30d). Stored in
 * ~/.bb-browser/config.json; BB_BROWSER_UPDATE_INTERVAL overrides it per call.
 */

import { CliUsageError } from "../cli-errors.js";
import {
  UPDATE_INTERVAL_KEY,
  resolveUpdateInterval,
  writeUpdateInterval,
  type UpdateIntervalResolution,
} from "../settings.js";

export interface ConfigCommandOptions {
  json?: boolean;
  configPath?: string;
  env?: NodeJS.ProcessEnv;
  /** Test seams for stdout/stderr. */
  out?: (line: string) => void;
  err?: (line: string) => void;
}

const USAGE_LINES = [
  "用法：",
  "  bb-browser config [list]",
  "  bb-browser config get update-interval",
  "  bb-browser config set update-interval <duration>",
  "  bb-browser config unset update-interval",
];

function usageError(message: string): CliUsageError {
  return new CliUsageError(message, USAGE_LINES.join("\n"));
}

function assertUpdateIntervalKey(key: string | undefined): void {
  if (!key) {
    throw usageError("缺少配置项名称（当前仅支持 update-interval）");
  }
  if (key !== UPDATE_INTERVAL_KEY) {
    throw usageError(`未知配置项 "${key}"（当前仅支持 update-interval）`);
  }
}

function payloadOf(resolution: UpdateIntervalResolution): Record<string, unknown> {
  return {
    key: UPDATE_INTERVAL_KEY,
    value: resolution.value,
    intervalMs: resolution.ms,
    source: resolution.source,
    default: resolution.default,
    configPath: resolution.configPath,
    ...(resolution.warning ? { warning: resolution.warning } : {}),
  };
}

function renderResolution(resolution: UpdateIntervalResolution): string {
  const source =
    resolution.source === "config"
      ? "config.json"
      : resolution.source === "env"
        ? "环境变量 BB_BROWSER_UPDATE_INTERVAL"
        : "默认值";
  return `${UPDATE_INTERVAL_KEY} = ${resolution.value}（来源：${source}，默认：${resolution.default}）`;
}

export function configCommand(
  args: string[],
  options: ConfigCommandOptions = {},
): void {
  const json = options.json === true;
  const out = options.out ?? ((line: string) => console.log(line));
  const err = options.err ?? ((line: string) => console.error(line));
  const resolveOptions = {
    configPath: options.configPath,
    env: options.env,
  };

  const sub = args[0] ?? "list";
  let resolution: UpdateIntervalResolution;

  switch (sub) {
    case "list": {
      resolution = resolveUpdateInterval(resolveOptions);
      break;
    }
    case "get": {
      assertUpdateIntervalKey(args[1]);
      resolution = resolveUpdateInterval(resolveOptions);
      break;
    }
    case "set": {
      assertUpdateIntervalKey(args[1]);
      const raw = args[2];
      if (raw === undefined) {
        throw usageError(
          "缺少间隔值。用法：bb-browser config set update-interval <duration>（例如 30m、6h、1d）",
        );
      }
      writeUpdateInterval(raw, options.configPath);
      resolution = resolveUpdateInterval(resolveOptions);
      break;
    }
    case "unset": {
      assertUpdateIntervalKey(args[1]);
      writeUpdateInterval(undefined, options.configPath);
      resolution = resolveUpdateInterval(resolveOptions);
      break;
    }
    default: {
      throw usageError(`未知的 config 子命令 "${sub}"`);
    }
  }

  if (json) {
    out(JSON.stringify(payloadOf(resolution)));
    return;
  }
  out(renderResolution(resolution));
  if (resolution.warning) err(`提示：${resolution.warning}`);
}
