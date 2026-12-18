/**
 * Stage-aware waiting for the real-browser suites (#96).
 *
 * Both browser suites poll until the page is usable and then assert something
 * about the snapshot. Under a CI cold start Chrome answers the first CDP
 * commands slowly, and the poll hit its deadline, so a slow machine reported
 * the same text as a real traversal regression:
 *
 *     error: 'fixture script never ran'
 *     error: 'page never parsed (saw 0/6000 anchors)'
 *
 * The messages below name the stage that stalled (page ready / fixture script /
 * page parse), the elapsed time, the budget, and the last thing the probe saw,
 * so a cold-start timeout can be told apart from a regression by reading the
 * job log. The budget is also read from the environment, so a slow runner can
 * be given more time without a code change.
 *
 * The floor is 20 s because the old 5 s / 10 s waits missed cold Chrome starts
 * on shared runners while the page was fine. A healthy run still returns as
 * soon as the probe is ready; the larger budget only extends how long a real
 * regression takes to fail, and a false red costs more to diagnose than a
 * slower failure. The probe itself is bounded too: a dead or hanging CDP call
 * becomes a readable timeout with the stage and last observation instead of an
 * unhandled exception or a hang.
 */

/** What one probe attempt saw. `ok: false` carries a short, log-safe detail. */
export type ProbeOutcome<T> = { ok: true; value: T } | { ok: false; detail: string };

export interface WaitForReadyOptions<T> {
  /**
   * One attempt. Return ok:false for "not ready yet"; a thrown error (for
   * example a CDP call on a connection that is not up yet) is folded into a
   * failed observation, and a probe that never returns is timed out at the
   * remaining budget.
   */
  probe: () => Promise<ProbeOutcome<T>>;
  /** Deadline in milliseconds, from `readyBudget`. */
  timeoutMs: number;
  /** Which stage this is, e.g. "fixture script". Appears first in the error. */
  stage: string;
  /** What was waited for, e.g. "the fixture script to run". */
  label: string;
  /** Poll interval. Default 50 ms, the value both suites used. */
  intervalMs?: number;
  /** Injectable clock and sleep, for tests. */
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/** Floor for any browser-ready budget: a cold Chrome start is not a regression. */
export const MIN_BROWSER_READY_MS = 20_000;

/**
 * Default CDP connect budget for the real-browser suites.
 *
 * CdpConnection's production default is 5 s per attempt, which is right for a
 * running daemon but too tight for a cold Chrome on a loaded CI runner: the
 * DevTools HTTP endpoint can still stall after `DevToolsActivePort` is already
 * written. That timeout fails the suite's `before` hook and cancels every test
 * in it even though the browser comes up moments later.
 */
export const DEFAULT_BROWSER_CONNECT_TIMEOUT_MS = 30_000;

/** Environment knob that adjusts the browser suites' CDP connect budget. */
export const BROWSER_CONNECT_TIMEOUT_ENV = "BB_CDP_CONNECT_TIMEOUT_MS";

function positiveIntEnv(env: Record<string, string | undefined>, key: string): number | null {
  const raw = env[key];
  if (raw === undefined || !/^\d+$/.test(raw.trim())) return null;
  const parsed = Number(raw.trim());
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

/**
 * CDP connect budget for the browser suites: 30 s by default, overridable
 * with `BB_CDP_CONNECT_TIMEOUT_MS`. Non-positive or malformed values fall back
 * to the default instead of disabling the bound or failing the connect.
 */
export function browserConnectTimeoutMs(
  env: Record<string, string | undefined> = process.env,
): number {
  return positiveIntEnv(env, BROWSER_CONNECT_TIMEOUT_ENV) ?? DEFAULT_BROWSER_CONNECT_TIMEOUT_MS;
}

/** A browser test's stage identity and the environment knob that raises its budget. */
export interface ReadyStage {
  stage: string;
  label: string;
  envKey: string;
}

export const FIXTURE_SCRIPT_READY: ReadyStage = {
  stage: "fixture script",
  label: "the fixture script to run",
  envKey: "BB_FIXTURE_READY_TIMEOUT_MS",
};

export const PAGE_PARSE_READY: ReadyStage = {
  stage: "page parse",
  label: "the page to parse",
  envKey: "BB_PAGE_READY_TIMEOUT_MS",
};

/**
 * Resolve the poll budget for a stage. `envKey` (for example
 * `BB_FIXTURE_READY_TIMEOUT_MS`) overrides the default when it holds a positive
 * integer; anything else is ignored, so a typo in CI cannot shorten the budget
 * to zero or make it `NaN`. Without a usable override the cold-start floor is
 * the default.
 */
export function readyBudget(
  envKey: string,
  env: Record<string, string | undefined> = process.env,
): number {
  return positiveIntEnv(env, envKey) ?? MIN_BROWSER_READY_MS;
}

/** The stage/label/budget options a suite passes to `waitForReady`. */
export function stageWaitOptions(
  stage: ReadyStage,
  env: Record<string, string | undefined> = process.env,
): { stage: string; label: string; timeoutMs: number } {
  return {
    stage: stage.stage,
    label: stage.label,
    timeoutMs: readyBudget(stage.envKey, env),
  };
}

/**
 * Poll `probe` until it reports ok, or throw an error that names the stage, the
 * elapsed time and the budget, plus the last detail the probe returned. A
 * probe that throws is retried as a failed observation; a probe that hangs is
 * bounded by the time left in the budget.
 */
export async function waitForReady<T>(options: WaitForReadyOptions<T>): Promise<T> {
  const {
    probe,
    timeoutMs,
    stage,
    label,
    intervalMs = 50,
    now = Date.now,
    sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
  } = options;
  const started = now();
  const deadline = started + timeoutMs;
  let lastDetail = "the probe never ran";
  for (;;) {
    const remaining = Math.max(0, deadline - now());
    let timer: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    let outcome: ProbeOutcome<T>;
    try {
      outcome = await Promise.race([
        Promise.resolve().then(probe),
        new Promise<ProbeOutcome<T>>((resolve) => {
          timer = setTimeout(() => {
            timedOut = true;
            resolve({ ok: false, detail: `probe did not return within ${remaining} ms` });
          }, remaining);
        }),
      ]);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      outcome = { ok: false, detail: `probe threw: ${message}` };
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
    if (outcome.ok) return outcome.value;
    lastDetail = outcome.detail;
    if (timedOut || now() >= deadline) {
      const elapsed = now() - started;
      throw new Error(
        `${stage}: ${label} did not become ready within ${timeoutMs} ms ` +
          `(waited ${elapsed} ms; last observation: ${lastDetail}). ` +
          `This is a timeout, not a result: a cold Chrome start looks the same as a slow page. ` +
          `Raise the budget with an environment variable if the runner needs it.`,
      );
    }
    await sleep(intervalMs);
  }
}
