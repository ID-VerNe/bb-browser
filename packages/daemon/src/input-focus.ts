/**
 * Input focus helpers — make CDP input land on a background tab **without**
 * raising the browser window.
 *
 * Why this exists: dispatching `Input.*` to a tab whose renderer is hidden can
 * silently drop the event (#144 / #212). The upstream workaround was
 * `Target.activateTarget`, but that maps to Chrome's `WebContents::Activate()`
 * → window `Activate()`, which on Windows is `ShowWindow(SW_SHOWNORMAL)` +
 * `SetForegroundWindow` and on macOS is `[NSApp activateIgnoringOtherApps:]`.
 * That defeats the "run off-screen, never steal focus" design (the daemon
 * launches Chrome at `--window-position=-3200,-3200`) and yanks the window back
 * onto the primary monitor. See issue #9.
 *
 * Strategy:
 *   1. `ensureSoftFocus` — keep the renderer from being frozen/throttled, with
 *      no window-level effect. It deliberately does NOT use
 *      `Emulation.setFocusEmulationEnabled`: that call flips
 *      `document.visibilityState` from "hidden" to "visible" on a real
 *      background tab (verified on Chrome 158), which both resumes rAF/timers
 *      in background tabs and destroys the drop-detection signal below.
 *   2. Probe the page for the dispatched event. Only a probe that reports
 *      "nothing arrived" **and** `visibilityState === "hidden"` (the condition
 *      that actually drops input) justifies a hard activation.
 *   3. The hard activation itself is a scoped
 *      `Emulation.setFocusEmulationEnabled` toggle around the replay — not a
 *      window operation. It touches neither position nor focus, so there is no
 *      snapshot to take and nothing to undo; if the toggle fails the replay is
 *      skipped (see `setFocusEmulation`).
 */

import type { CdpConnection } from "./cdp-connection.js";

/** Event used as the arrival probe. */
export type ProbeEvent = "mousedown";

/** `document.visibilityState` as reported by Chrome. */
export type VisibilityState = "visible" | "hidden" | "prerender";

export interface InputProbeResult {
  /** Whether the probe listener observed the event. */
  seen: boolean;
  /** `document.visibilityState` at read time. */
  visibility: VisibilityState;
}

export interface WindowBoundsSnapshot {
  windowId: number;
  left: number;
  top: number;
  windowState: string;
}

/** Registry key for the active probe guard (see `armInputProbe`). */
const PROBE_KEY = "__bbInputProbeGuard";

/**
 * Soft focus: keep a background renderer out of the frozen/throttled state so a
 * dispatched input event is processed instead of queued behind a lifecycle
 * transition. It touches neither window stacking nor `document.visibilityState`.
 *
 * `Emulation.setFocusEmulationEnabled` is intentionally NOT used here. It flips
 * a real background tab's `visibilityState` to "visible", which resumes
 * rAF/timers in that tab and would make the "was this tab hidden?" decision in
 * `needsHardActivation` impossible to observe. It is only ever toggled in
 * `setFocusEmulation`, i.e. after that decision has been made.
 *
 * Failures are swallowed — this is an optimization, not a precondition.
 */
export async function ensureSoftFocus(cdp: CdpConnection, targetId: string): Promise<void> {
  await cdp
    .sessionCommand(targetId, "Page.setWebLifecycleState", { state: "active" })
    .catch(() => {});
}

/**
 * Install a capture-phase listener that records whether the next event of
 * `event` reaches the page. Returns the probe token, or `null` if the probe
 * could not be installed.
 *
 * The token makes the reading robust against stale probes: a probe armed for an
 * earlier click, or one left behind by a page that overwrote the registry key,
 * cannot be mistaken for this one.
 *
 * Capture phase on `window` runs before page bubble handlers, but a page that
 * calls `stopImmediatePropagation()` from its own earlier capture listener can
 * still hide the event from us — see `needsHardActivation`.
 *
 * Scope: the probe lives in the top-level window only. Refs resolved inside an
 * iframe (`frame` command) dispatch into the child frame, so the probe there
 * would always miss; that path is not covered yet.
 */
export async function armInputProbe(
  cdp: CdpConnection,
  targetId: string,
  event: ProbeEvent,
): Promise<string | null> {
  const token = `bb-probe-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  try {
    await cdp.evaluate<boolean>(
      targetId,
      `(() => {
        const key = ${JSON.stringify(PROBE_KEY)};
        const previous = window[key];
        if (previous && typeof previous.remove === "function") previous.remove();
        const guard = { token: ${JSON.stringify(token)}, event: ${JSON.stringify(event)}, seen: false, handler: null, remove: null };
        guard.handler = () => { guard.seen = true; };
        guard.remove = () => window.removeEventListener(guard.event, guard.handler, { capture: true });
        window[key] = guard;
        window.addEventListener(guard.event, guard.handler, { capture: true, passive: true });
        return true;
      })()`,
    );
    return token;
  } catch {
    return null;
  }
}

/**
 * Read and clear the probe.
 *
 * Returns `null` when the reading is inconclusive:
 *   - the click navigated and the execution context is gone,
 *   - the token no longer matches (page navigated, or a newer probe took over),
 *   - `Runtime.evaluate` itself threw.
 *
 * Callers must treat `null` as "assume it landed"; guessing wrong here means
 * bringing the window to the front, which is what this module exists to avoid.
 */
export async function readInputProbe(
  cdp: CdpConnection,
  targetId: string,
  token: string,
): Promise<InputProbeResult | null> {
  try {
    const result = await cdp.evaluate<{
      token: string | null;
      seen: boolean;
      visibility: string;
    }>(
      targetId,
      `(() => {
        const key = ${JSON.stringify(PROBE_KEY)};
        const guard = window[key];
        window[key] = null;
        if (!guard) return { token: null, seen: false, visibility: document.visibilityState };
        if (typeof guard.remove === "function") guard.remove();
        return { token: guard.token, seen: !!guard.seen, visibility: document.visibilityState };
      })()`,
    );
    if (!result || result.token !== token) return null;
    return { seen: result.seen, visibility: normalizeVisibility(result.visibility) };
  } catch {
    return null;
  }
}

/**
 * Decide whether a probe result justifies the hard activation fallback.
 *
 * Requires a positive "nothing arrived" signal **and** a hidden renderer. A
 * page that swallows the event via `stopImmediatePropagation` on a visible tab
 * yields `seen: false` too; activating there would reintroduce the bug for no
 * benefit. Inconclusive readings (`null`, e.g. after a navigation) never
 * activate.
 *
 * Residual risk: a page that registers its own `window` capture listener
 * *before* ours and calls `stopImmediatePropagation()` also produces
 * `seen: false` while hidden, which makes the replay deliver the press twice to
 * that handler. The hidden requirement keeps this narrow; the alternative
 * (never replaying) silently loses clicks, which is what #144 was about.
 */
/** Map an arbitrary reported value onto the states we act on. */
function normalizeVisibility(value: unknown): VisibilityState {
  return value === "hidden" || value === "prerender" ? value : "visible";
}

export function needsHardActivation(probe: InputProbeResult | null): boolean {
  if (!probe) return false;
  return !probe.seen && probe.visibility === "hidden";
}

/** Capture the window geometry so `tab_select` can restore it after activating. */
export async function captureWindowBounds(
  cdp: CdpConnection,
  targetId: string,
): Promise<WindowBoundsSnapshot | null> {
  try {
    const result = await cdp.browserCommand<{
      windowId?: number;
      bounds?: { left?: number; top?: number; windowState?: string };
    }>("Browser.getWindowForTarget", { targetId });
    if (typeof result?.windowId !== "number") return null;
    // Both coordinates are needed: a partial snapshot cannot be restored.
    if (typeof result.bounds?.left !== "number" || typeof result.bounds?.top !== "number") {
      return null;
    }
    return {
      windowId: result.windowId,
      left: result.bounds.left,
      top: result.bounds.top,
      windowState: result.bounds.windowState ?? "normal",
    };
  } catch {
    return null;
  }
}

/**
 * Toggle `Emulation.setFocusEmulationEnabled` for one tab.
 *
 * This is the only lever that makes a hidden renderer accept input without
 * touching the window. Measured on Chrome 158 with the daemon's own launch flags
 * (`--window-position=-3200,-3200`, screen 2048x1281) and another application's
 * window in front (#17):
 *
 *   | steps                                        | visibilityState | events |
 *   |----------------------------------------------|-----------------|--------|
 *   | nothing, click dispatched                    | hidden          | 0      |
 *   | `Page.setWebLifecycleState("active")`         | hidden          | 0      |
 *   | `Target.activateTarget`                       | hidden          | 0      |
 *   | `Browser.setWindowBounds {0,0}` (no activate) | hidden          | 0      |
 *   | `setFocusEmulationEnabled(true)`              | visible         | 4 trusted |
 *
 * Two results are inconsistent and the cause is **not** isolated: earlier runs
 * of `setWindowBounds {0,0}` + `activateTarget` did flip the tab to `visible`
 * with 4 trusted events (three times), while three later rounds with a 3s poll
 * each never did. What is solid is that, in an off-screen window,
 * `activateTarget` alone never worked (4/4 cells), that it does not move the
 * window, and that focus emulation flipped
 * `visibilityState` on the next read in every run (4/4). Plausible explanation
 * for the split: whether the window ends up raised above other applications
 * (Chrome's occlusion tracking) — untested, so treat "activate is unreliable"
 * as the finding, not "occlusion is the mechanism".
 *
 * The cost is bounded by the enable/disable pair: while it is on, the hidden tab
 * runs rAF again (measured 0 → 1 → 20 frames), and switching it off stops that
 * immediately. That is why the caller only turns it on after
 * `needsHardActivation` has already read its probe — the "was the input dropped"
 * question has been answered by then — and always turns it back off.
 *
 * Two side effects worth knowing:
 *   - the page sees two `visibilitychange` events per toggle (visible, then
 *     hidden again), so a page that pauses on `hidden` would do so right after
 *     the replay;
 *   - after a toggle the document keeps accepting input while hidden (measured
 *     2s later, still delivered) until it navigates. Later clicks therefore
 *     report `seen: true` and never take this path again — the toggle is a
 *     one-off warm-up per document, not a per-click cost.
 *
 * Returns whether the call succeeded; failures are logged, not thrown.
 *
 * Residual risk: if the CDP socket dies between the enable and the disable, the
 * disable cannot be sent and that tab keeps emulation on — `visible`, rAF
 * running — until it navigates or the browser goes away. There is no client-side
 * remedy (CDP is the only channel), so the failure is logged loudly instead of
 * being swallowed.
 */
export async function setFocusEmulation(
  cdp: CdpConnection,
  targetId: string,
  enabled: boolean,
): Promise<boolean> {
  try {
    await cdp.sessionCommand(targetId, "Emulation.setFocusEmulationEnabled", { enabled });
    return true;
  } catch (err) {
    console.error(
      `[bb-browser] failed to ${enabled ? "enable" : "disable"} focus emulation: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
    return false;
  }
}

/** Outcome reported back for a hard-activation replay (#36). */
export type ReplayStatus = "delivered" | "dropped" | "unknown" | "skipped";

/**
 * Tail of the in-flight hard activation for each target.
 *
 * The toggle is three separate CDP calls (`enable`, replay, `disable`) and CDP
 * does not order calls made from two different commands. Two concurrent clicks
 * on one tab can interleave as enable, enable, replay(A), disable, replay(B),
 * disable — B's replay then lands with emulation already off and is dropped.
 * Chaining per target makes the whole enable → replay → read → disable section
 * atomic for that tab, without serializing different tabs against each other.
 */
const replayChains = new Map<string, Promise<unknown>>();

/** Run `task` after every earlier task for `key` has settled. */
async function runSerialized<T>(key: string, task: () => Promise<T>): Promise<T> {
  const previous = replayChains.get(key) ?? Promise.resolve();
  // A failed predecessor must not wedge the chain: the next click still runs.
  const current = previous.catch(() => undefined).then(task);
  replayChains.set(key, current);
  try {
    return await current;
  } finally {
    // Only the tail clears the slot; a click that queued behind us already
    // replaced the entry with its own promise.
    if (replayChains.get(key) === current) replayChains.delete(key);
  }
}

/** Number of targets with an in-flight hard activation (test seam). */
export function pendingReplayCount(): number {
  return replayChains.size;
}

/**
 * Replay one click under focus emulation and report whether it landed.
 *
 * `needsHardActivation` has already established that the first press was dropped
 * on a hidden page, so the replay is the only chance to deliver it. Two things
 * this adds over calling `setFocusEmulation` inline:
 *
 *   - **Verification.** A second probe is armed before the replay and read after
 *     it. `Input.dispatchMouseEvent` fails silently on a hidden renderer, which
 *     is the entire reason #144 exists; without the reading, `click` reports
 *     success for a press that may never have arrived.
 *   - **Serialization per target.** See `replayChains`.
 *
 * The probe is armed *before* enabling emulation so the reading covers the
 * replay itself, and read *before* disabling so a stuck disable cannot swallow
 * the result. A probe that cannot be armed is reported as `unknown`, not as a
 * failure: verification is best effort, the replay is the point.
 *
 * `dropped` must be read as "not verified", not "not delivered": a page that
 * calls `stopImmediatePropagation()` from its own earlier capture listener makes
 * both probes blind while the click still lands (measured, see #36). The
 * alternative — never reporting — is what made a lost click look like success.
 */
export async function replayWithFocusEmulation(
  cdp: CdpConnection,
  targetId: string,
  replay: () => Promise<void>,
): Promise<ReplayStatus> {
  return runSerialized(targetId, async () => {
    const token = await armInputProbe(cdp, targetId, "mousedown");

    if (!(await setFocusEmulation(cdp, targetId, true))) {
      // Nothing was replayed, so there is no reading to take — just take the
      // probe back down.
      if (token) await readInputProbe(cdp, targetId, token);
      return "skipped" as ReplayStatus;
    }

    let reading: InputProbeResult | null = null;
    try {
      await replay();
    } finally {
      if (token) reading = await readInputProbe(cdp, targetId, token);
      await setFocusEmulation(cdp, targetId, false);
    }

    if (!reading) return "unknown";
    return reading.seen ? "delivered" : "dropped";
  });
}

/**
 * Put the window back where it was (normally off-screen at -3200,-3200).
 *
 * Best effort, position only: `Target.activateTarget` steals focus and z-order,
 * and this call does not give either back — it just keeps the window from being
 * parked on the user's screen afterwards.
 *
 * Returns whether the window really ended up back where it started: `false`
 * for a missing snapshot and for a rejected `Browser.setWindowBounds`. Callers
 * that only care about the side effect ignore it.
 */
export async function restoreWindowBounds(
  cdp: CdpConnection,
  snapshot: WindowBoundsSnapshot | null,
): Promise<boolean> {
  if (!snapshot) return false;
  // CDP forbids combining maximized/minimized/fullscreen with left/top, so a
  // maximized window is restored by state alone.
  const bounds =
    snapshot.windowState === "normal"
      ? { left: snapshot.left, top: snapshot.top, windowState: "normal" }
      : { windowState: snapshot.windowState };
  try {
    await cdp.browserCommand("Browser.setWindowBounds", {
      windowId: snapshot.windowId,
      bounds,
    });
    return true;
  } catch (err) {
    console.error(
      `[bb-browser] failed to restore window bounds after activation: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
    return false;
  }
}

/**
 * Whether a press at this point in the top document lands on ordinary content.
 *
 * A ref that is itself a frame owner (`<iframe>`, embedded editors, payment
 * widgets) belongs to the top document but its centre is inside the child
 * document, where the top-window probe cannot see the press. Hit-test before
 * arming — a false miss would activate the window and replay into the frame.
 *
 * An unknown hit test (evaluate failed) also reports `false`: losing a click is
 * acceptable, raising the window is not.
 */
export async function hitTestsTopDocument(
  cdp: CdpConnection,
  targetId: string,
  x: number,
  y: number,
): Promise<boolean> {
  try {
    return await cdp.evaluate<boolean>(
      targetId,
      `(() => {
        const el = document.elementFromPoint(${Number(x)}, ${Number(y)});
        // The i flag matters for application/xhtml+xml, where tagName keeps
        // the authored case (a lowercase iframe is still a frame owner there).
        return !!el && !/^(iframe|frame|object|embed)$/i.test(el.tagName);
      })()`,
    );
  } catch {
    return false;
  }
}

/**
 * Scroll the page (or its main scrollable container) without synthetic wheel
 * events.
 *
 * `Input.dispatchMouseEvent { type: "mouseWheel" }` is dropped on hidden
 * renderers, which is why the old code activated the window before scrolling.
 * `scrollBy` has no visibility/focus dependency at all.
 *
 * Container choice: the root scroller if it has overflow (Chrome reports
 * `overflow: visible` there, so it is judged by geometry only); otherwise walk
 * up from the element under the viewport centre, which is the container a wheel
 * event at that point would have scrolled; otherwise fall back to the first
 * scrollable box in the document.
 *
 * Note: this does not fire `wheel` listeners. Pages that only react to `wheel`
 * (some carousels, custom scroll hijacking) are no longer scrolled by this
 * command — `eval "window.scrollBy(...)"` remains available for those.
 */
export async function scrollByOffset(
  cdp: CdpConnection,
  targetId: string,
  deltaX: number,
  deltaY: number,
): Promise<{ scrolled: boolean; x: number; y: number }> {
  const script = `(() => {
    const hasOverflow = (el) =>
      !!el && (el.scrollHeight - el.clientHeight > 1 || el.scrollWidth - el.clientWidth > 1);
    const canScrollBox = (el) => {
      if (!hasOverflow(el)) return false;
      const style = getComputedStyle(el);
      const y = style.overflowY !== "visible" && style.overflowY !== "hidden";
      const x = style.overflowX !== "visible" && style.overflowX !== "hidden";
      return x || y;
    };
    const root = document.scrollingElement || document.documentElement;
    let target = hasOverflow(root) ? root : null;
    if (!target) {
      let node = document.elementFromPoint(window.innerWidth / 2, window.innerHeight / 2);
      while (node && node !== document.body && node !== document.documentElement) {
        if (canScrollBox(node)) { target = node; break; }
        node = node.parentElement;
      }
    }
    if (!target) {
      // Capped: querySelectorAll + getComputedStyle forces layout, and pages can
      // hold tens of thousands of nodes.
      const candidates = document.querySelectorAll("body *, body");
      const limit = Math.min(candidates.length, 500);
      for (let i = 0; i < limit; i += 1) {
        const el = candidates[i];
        if (canScrollBox(el)) { target = el; break; }
      }
    }
    if (!target) {
      return { scrolled: false, x: Math.round(window.scrollX), y: Math.round(window.scrollY) };
    }
    const beforeX = target.scrollLeft ?? 0;
    const beforeY = target.scrollTop ?? 0;
    target.scrollBy({ left: ${deltaX}, top: ${deltaY}, behavior: "instant" });
    const afterX = target.scrollLeft ?? 0;
    const afterY = target.scrollTop ?? 0;
    return {
      scrolled: Math.abs(afterX - beforeX) > 0.5 || Math.abs(afterY - beforeY) > 0.5,
      x: Math.round(afterX),
      y: Math.round(afterY),
    };
  })()`;
  return cdp.evaluate<{ scrolled: boolean; x: number; y: number }>(targetId, script);
}
