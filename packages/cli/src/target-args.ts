/**
 * Shared CLI helpers for element-targeting commands (`click`, `hover`, `fill`,
 * `type`, `check`, `uncheck`, `select`, `get`, `upload`).
 *
 * Follows the convention established in `upload.ts`:
 *   - `@1` or `1` -> snapshot `ref`
 *   - anything else -> CSS `selector`
 *   - `--nth` is rejected when combined with a snapshot ref or invalid
 */

import type { Request, Response } from "@bb-browser/shared";

export function isRefTarget(target: string): boolean {
  return target.startsWith("@") || /^\d+$/.test(target);
}

export function cleanRefTarget(ref: string): string {
  return ref.startsWith("@") ? ref.slice(1) : ref;
}

export function validateNthOption(nth: number | undefined, isRef: boolean): void {
  if (nth === undefined) return;
  if (!Number.isSafeInteger(nth) || nth < 0) {
    throw new Error(`--nth must be a non-negative integer, got ${JSON.stringify(nth)}`);
  }
  if (isRef) {
    throw new Error("--nth 只能与 CSS 选择器或定位器一起使用，不能用于 ref");
  }
}

export function applyTargetToRequest(
  request: Request,
  target: string,
  nth?: number,
): void {
  const refTarget = isRefTarget(target);
  validateNthOption(nth, refTarget);
  if (refTarget) {
    request.ref = cleanRefTarget(target);
  } else {
    request.selector = target;
    if (nth !== undefined) {
      request.nth = nth;
    }
  }
}

export function printTargetWarning(response: Response): void {
  const warning = response.result?.warning;
  if (typeof warning === "string" && warning.trim()) {
    console.error(`警告: ${warning.trim()}`);
  }
}
