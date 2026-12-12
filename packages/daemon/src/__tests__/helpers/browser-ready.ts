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
 */

/** What one probe attempt saw. `ok: false` carries a short, log-safe detail. */
export type ProbeOutcome<T> = { ok: true; value: T } | { ok: false; detail: string };

export interface WaitForReadyOptions<T> {
  /** One attempt. Must not throw for "not ready yet" — return ok:false instead. */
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
 * Resolve the poll budget for a stage. `envKey` (for example
 * `BB_FIXTURE_READY_TIMEOUT_MS`) overrides the default when it holds a positive
 * integer; anything else is ignored, so a typo in CI cannot shorten the budget
 * to zero or make it `NaN`.
 */
export function readyBudget(
  defaultMs: number,
  envKey: string,
  env: Record<string, string | undefined> = process.env,
): number {
  const raw = env[envKey];
  if (raw !== undefined && /^\d+$/.test(raw.trim())) {
    const parsed = Number(raw.trim());
    if (Number.isInteger(parsed) && parsed > 0) return parsed;
  }
  return Math.max(defaultMs, MIN_BROWSER_READY_MS);
}

/**
 * Poll `probe` until it reports ok, or throw an error that names the stage, the
 * elapsed time and the budget, plus the last detail the probe returned.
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
    const outcome = await probe();
    if (outcome.ok) return outcome.value;
    lastDetail = outcome.detail;
    if (now() >= deadline) {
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
