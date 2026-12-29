/**
 * Shared CLI-side parsing/validation for raw pointer commands
 * (dblclick/drag/mouse). The daemon re-validates the same values; these
 * checks only fail fast with a usage error before any request is sent.
 */

import type { MouseButton } from "@bb-browser/shared";
import { CliUsageError } from "../cli-errors.js";

export const MOUSE_BUTTONS: readonly MouseButton[] = ["left", "right", "middle"];

/** Parse an optional `--button` value; undefined means the daemon default. */
export function parseMouseButton(raw: string | undefined): MouseButton | undefined {
  if (raw === undefined) return undefined;
  if ((MOUSE_BUTTONS as readonly string[]).includes(raw)) {
    return raw as MouseButton;
  }
  throw new CliUsageError(
    `无效的鼠标按键: ${JSON.stringify(raw)}（支持 ${MOUSE_BUTTONS.join("/")}）`,
  );
}

/** Parse a finite numeric coordinate/delta; undefined when omitted. */
export function parseFiniteNumber(raw: string | undefined, label: string): number | undefined {
  if (raw === undefined) return undefined;
  const value = Number(raw);
  if (!Number.isFinite(value)) {
    throw new CliUsageError(`无效的${label}: ${JSON.stringify(raw)}（需要有限数字）`);
  }
  return value;
}
