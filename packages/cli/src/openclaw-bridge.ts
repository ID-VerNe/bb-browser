import { execFileSync } from "node:child_process";
import { parseOpenClawJson } from "./openclaw-json.js";

const OPENCLAW_EVALUATE_TIMEOUT_MS = 120000;
const EXEC_TIMEOUT_BUFFER_MS = 5000;

export interface OCTab {
  targetId: string;
  url: string;
  title: string;
  type: string;
}

export function buildOpenClawArgs(args: string[], timeout: number): string[] {
  const [subcommand, ...rest] = args;
  if (!subcommand) {
    throw new Error("OpenClaw browser command requires a subcommand");
  }

  const browserLevelFlags: string[] = [];
  const subcommandArgs: string[] = [];
  for (const arg of rest) {
    if (arg === "--json") {
      browserLevelFlags.push(arg);
      continue;
    }
    subcommandArgs.push(arg);
  }

  return ["openclaw", "browser", ...browserLevelFlags, "--timeout", String(timeout), subcommand, ...subcommandArgs];
}

export function getOpenClawExecTimeout(timeout: number): number {
  return timeout + EXEC_TIMEOUT_BUFFER_MS;
}

function runOpenClaw(args: string[], timeout: number): string {
  return execFileSync("npx", buildOpenClawArgs(args, timeout), {
    encoding: "utf-8",
    timeout: getOpenClawExecTimeout(timeout),
    stdio: ["pipe", "pipe", "pipe"],
  }).trim();
}

export function ocGetTabs(): OCTab[] {
  const raw = runOpenClaw(["tabs", "--json"], 15000);
  const data = parseOpenClawJson<{ tabs?: OCTab[] }>(raw);
  return (data.tabs || []).filter((tab: OCTab) => tab.type === "page");
}

export function ocFindTabByDomain(
  tabs: OCTab[],
  domain: string,
  strictDomain = false,
): OCTab | undefined {
  const target = domain.toLowerCase();
  return tabs.find((tab) => {
    try {
      const hostname = new URL(tab.url).hostname.toLowerCase();
      return strictDomain
        ? hostname === target
        : hostname === target || hostname.endsWith(`.${target}`);
    } catch {
      return false;
    }
  });
}

export function ocOpenTab(url: string): string {
  const raw = runOpenClaw(["open", url, "--json"], 30000);
  const data = parseOpenClawJson<{ id?: string; targetId?: string }>(raw);
  return data.id ?? data.targetId!;
}

export function ocEvaluate(targetId: string, fn: string): unknown {
  const raw = runOpenClaw(["evaluate", "--fn", fn, "--target-id", targetId], OPENCLAW_EVALUATE_TIMEOUT_MS);
  return parseOpenClawJson(raw);
}

export interface OcWaitForTabReadyOptions {
  expectedDomain?: string;
  strictDomain?: boolean;
  timeoutMs?: number;
  pollMs?: number;
  evaluate?: (targetId: string, fn: string) => unknown;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

const DEFAULT_OC_READY_TIMEOUT_MS = 10000;
const DEFAULT_OC_READY_POLL_MS = 200;
const OC_READY_PROBE_FN =
  "() => ({ readyState: document.readyState, href: location.href })";

function matchesExpectedDomain(
  href: string,
  expectedDomain?: string,
  strictDomain = false,
): boolean {
  if (!expectedDomain) return true;
  try {
    const hostname = new URL(href).hostname.toLowerCase();
    const target = expectedDomain.toLowerCase();
    return strictDomain
      ? hostname === target
      : hostname === target || hostname.endsWith(`.${target}`);
  } catch {
    return false;
  }
}

/**
 * Poll a newly opened OpenClaw tab until `document.readyState` is interactive/complete
 * and `location.href` has moved off `about:blank` (matching `expectedDomain` if given).
 */
export async function ocWaitForTabReady(
  targetId: string,
  options: OcWaitForTabReadyOptions = {},
): Promise<void> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_OC_READY_TIMEOUT_MS;
  const pollMs = options.pollMs ?? DEFAULT_OC_READY_POLL_MS;
  const evaluate = options.evaluate ?? ocEvaluate;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = options.now ?? Date.now;
  const deadline = now() + timeoutMs;

  let lastHref = "";
  let lastState = "";

  while (true) {
    try {
      const probe = evaluate(targetId, OC_READY_PROBE_FN) as
        | { readyState?: string; href?: string }
        | null
        | undefined;
      lastState = typeof probe?.readyState === "string" ? probe.readyState : "";
      lastHref = typeof probe?.href === "string" ? probe.href : "";
      const readyStateOk = lastState === "interactive" || lastState === "complete";
      const hrefOk =
        lastHref.length > 0 &&
        lastHref !== "about:blank" &&
        matchesExpectedDomain(lastHref, options.expectedDomain, options.strictDomain);
      if (readyStateOk && hrefOk) {
        return;
      }
    } catch {
      // Tab may still be navigating/initializing; retry until deadline.
    }

    const remaining = deadline - now();
    if (remaining <= 0) {
      const detail = lastHref || lastState ? ` (readyState=${lastState || "unknown"}, href=${lastHref || "unknown"})` : "";
      throw new Error(
        `OpenClaw tab "${targetId}" did not become ready within ${timeoutMs}ms${detail}. ` +
          "Check the tab in OpenClaw browser or pass --tab <id> for an already-loaded tab.",
      );
    }

    await sleep(Math.min(pollMs, remaining));
  }
}
