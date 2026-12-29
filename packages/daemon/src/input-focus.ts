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

import type { RootChainStep } from "@bb-browser/shared";
import type { CdpConnection } from "./cdp-connection.js";
import { buildProbeScopePrelude } from "./root-chain.js";

/** Event used as the arrival probe. */
export type ProbeEvent = "mousedown";

/**
 * Where a ref's events land, as the chain from the top document to the ref's
 * own document window. Empty means the top-level window itself; a ref inside a
 * same-origin iframe (or a shadow root inside one) carries its chain, so the
 * probe is installed/read in the document that actually receives the press.
 */
export type InputProbeScope = readonly RootChainStep[];

/** `document.visibilityState` as reported by Chrome. */
export type VisibilityState = "visible" | "hidden" | "prerender";

/** A visibility read that could not be completed. */
export type ObservedVisibility = VisibilityState | "unknown";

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
 * Page-side prelude that resolves `scopeWindow` from a ref's root chain.
 *
 * The chain is walked exactly like `resolveBackendNodeIdByRootChain`: direct
 * children matched by `tag[index]`, `shadow` steps opening `shadowRoot`, `frame`
 * steps opening `contentDocument`. Same-origin frames are reachable from the
 * top document; a chain that no longer resolves yields `null`, and the probe
 * degrades to "inconclusive" instead of arming in the wrong window.
 */
function probeScopePrelude(scope: InputProbeScope): string {
  return buildProbeScopePrelude(scope);
}

/**
 * Install a capture-phase listener that records whether the next event of
 * `event` reaches the ref's document window. Returns the probe token, or `null`
 * if the probe could not be installed.
 *
 * The token makes the reading robust against stale probes: a probe armed for an
 * earlier click, or one left behind by a page that overwrote the registry key,
 * cannot be mistaken for this one.
 *
 * Capture phase on the window runs before page bubble handlers, but a page that
 * calls `stopImmediatePropagation()` from its own earlier capture listener can
 * still hide the event from us — see `needsHardActivation`.
 *
 * Scope: the probe lives in the target ref's own document window (top window
 * for top-document refs, the iframe's window for refs behind same-origin
 * frames), never in the top window on behalf of a child frame — events
 * dispatched inside a frame do not bubble to the parent window.
 */
export async function armInputProbe(
  cdp: CdpConnection,
  targetId: string,
  event: ProbeEvent,
  scope: InputProbeScope = [],
  frameTarget?: { sessionId?: string; contextId?: number },
): Promise<string | null> {
  const token = `bb-probe-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const script = `(() => {
        ${probeScopePrelude(frameTarget ? [] : scope)}
        const win = scopeWindow;
        if (!win) return false;
        const key = ${JSON.stringify(PROBE_KEY)};
        const previous = win[key];
        if (previous && typeof previous.remove === "function") previous.remove();
        const guard = { token: ${JSON.stringify(token)}, event: ${JSON.stringify(event)}, seen: false, handler: null, remove: null };
        guard.handler = () => { guard.seen = true; };
        guard.remove = () => win.removeEventListener(guard.event, guard.handler, { capture: true });
        win[key] = guard;
        win.addEventListener(guard.event, guard.handler, { capture: true, passive: true });
        return true;
      })()`;
  try {
    const armed =
      frameTarget?.sessionId && typeof cdp.evaluateInSession === "function"
        ? await cdp.evaluateInSession<boolean>(
            frameTarget.sessionId,
            script,
            true,
            frameTarget.contextId,
          )
        : frameTarget?.contextId !== undefined
          ? await cdp.evaluate<boolean>(targetId, script, true, frameTarget.contextId)
          : await cdp.evaluate<boolean>(targetId, script);
    return armed ? token : null;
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
  scope: InputProbeScope = [],
  frameTarget?: { sessionId?: string; contextId?: number },
): Promise<InputProbeResult | null> {
  const script = `(() => {
        ${probeScopePrelude(frameTarget ? [] : scope)}
        const win = scopeWindow;
        const key = ${JSON.stringify(PROBE_KEY)};
        if (!win) return { token: null, seen: false, visibility: document.visibilityState };
        const guard = win[key];
        win[key] = null;
        if (!guard) return { token: null, seen: false, visibility: win.document.visibilityState };
        if (typeof guard.remove === "function") guard.remove();
        return { token: guard.token, seen: !!guard.seen, visibility: win.document.visibilityState };
      })()`;
  type ProbeRaw = { token: string | null; seen: boolean; visibility: string };
  try {
    const result =
      frameTarget?.sessionId && typeof cdp.evaluateInSession === "function"
        ? await cdp.evaluateInSession<ProbeRaw>(
            frameTarget.sessionId,
            script,
            true,
            frameTarget.contextId,
          )
        : frameTarget?.contextId !== undefined
          ? await cdp.evaluate<ProbeRaw>(targetId, script, true, frameTarget.contextId)
          : await cdp.evaluate<ProbeRaw>(targetId, script);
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

/**
 * Read `document.visibilityState` for observation only.
 *
 * Unlike `normalizeVisibility`, an unrecognized value is reported as `unknown`
 * rather than assumed visible: callers that expose this to users must not claim
 * the tab is interactive when Chrome did not give us a reading. This helper
 * never toggles focus emulation or touches the window.
 */
export async function readDocumentVisibility(
  cdp: CdpConnection,
  targetId: string,
): Promise<ObservedVisibility> {
  try {
    const value = await cdp.evaluate<unknown>(targetId, "document.visibilityState");
    return value === "visible" || value === "hidden" || value === "prerender"
      ? value
      : "unknown";
  } catch {
    return "unknown";
  }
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

/**
 * Outcome reported back for a hard-activation replay (#36).
 *
 * - `delivered` — the second probe saw the replay.
 * - `unverified` — the page was visible but the probe saw nothing, i.e. the page
 *   swallowed it from our capture listener. Measured: the click still lands.
 * - `dropped` — still `hidden` (or `prerender`) after the toggle, so the replay
 *   very likely did not arrive. `visibility` is only a proxy: a hidden document
 *   can still accept input after a toggle (#17).
 * - `unknown` — the reading could not be taken (navigation, probe unavailable).
 * - `skipped` — focus emulation could not be enabled, so nothing was replayed.
 */
export type ReplayStatus =
  | "delivered"
  | "unverified"
  | "dropped"
  | "unknown"
  | "skipped";

/** How long a queued input section waits for the tab's previous one. */
const INPUT_LOCK_WAIT_MS = 30_000;

/**
 * Tail of the in-flight input section per tab.
 *
 * Everything that touches one tab's input has to be atomic: the page-side probe
 * registry is a single slot (`__bbInputProbeGuard`), so a second click arming its
 * probe removes the first one's listener, and the first press then reads a token
 * that no longer matches — `readInputProbe` calls that inconclusive and the
 * click is silently assumed to have landed. The `Emulation` toggle has the same
 * problem: enable/replay/disable from two commands can interleave as enable,
 * enable, replay(A), disable, replay(B), disable, and B's replay lands with
 * emulation already off.
 *
 * Different tabs are independent and stay parallel.
 */
const inputChains = new Map<string, Promise<unknown>>();

/**
 * Run `task` after every earlier section for `targetId` has settled.
 *
 * `waitMs` bounds the wait: CDP calls have no timeout of their own, so a socket
 * that dies mid-section would otherwise wedge this tab forever. Timing out logs
 * loudly and runs anyway — ordering can interleave, but a stuck tab is worse.
 */
export async function withTargetInputLock<T>(
  targetId: string,
  task: () => Promise<T>,
  waitMs: number = INPUT_LOCK_WAIT_MS,
): Promise<T> {
  for (;;) {
    const pending = inputChains.get(targetId);
    if (!pending) break;
    // The timer is cleared when the predecessor settles: `Promise.race` alone
    // leaves it pending, and one per queued section is enough to keep a Node
    // process alive for the whole budget (observed as a 30s test run).
    const outcome = await new Promise<"settled" | "timeout">((resolve) => {
      const timer = setTimeout(() => resolve("timeout"), waitMs);
      // A rejected predecessor still releases the queue.
      const done = () => {
        clearTimeout(timer);
        resolve("settled");
      };
      pending.then(done, done);
    });
    if (outcome === "timeout") {
      console.error(
        `[bb-browser] input for ${targetId} has been in flight for over ${waitMs}ms; ` +
          "running anyway (this tab's input ordering may interleave)",
      );
      break;
    }
  }

  const current = task();
  inputChains.set(targetId, current);
  try {
    return await current;
  } finally {
    // Only the tail clears the slot; a queued section already replaced it.
    if (inputChains.get(targetId) === current) inputChains.delete(targetId);
  }
}

/** Number of tabs with an in-flight input section (test seam). */
export function pendingInputLockCount(): number {
  return inputChains.size;
}

/**
 * Replay one click under focus emulation and report whether it landed.
 *
 * `needsHardActivation` has already established that the first press was dropped
 * on a hidden page, so the replay is the only chance to deliver it. The probe is
 * armed *before* enabling emulation so the reading covers the replay itself, and
 * read *before* disabling so a stuck disable cannot swallow the result. A probe
 * that cannot be armed is reported as `unknown`, not as a failure: verification
 * is best effort, the replay is the point.
 *
 * The caller must already hold `withTargetInputLock(targetId, …)`; this function
 * does not lock, so the section it runs in can cover the press and its probe too.
 */
export async function replayWithFocusEmulation(
  cdp: CdpConnection,
  targetId: string,
  replay: () => Promise<void>,
  scope: InputProbeScope = [],
  frameTarget?: { sessionId?: string; contextId?: number },
): Promise<ReplayStatus> {
  const token = await armInputProbe(cdp, targetId, "mousedown", scope, frameTarget);

  if (!(await setFocusEmulation(cdp, targetId, true))) {
    // Nothing was replayed, so there is no reading to take — just take the probe
    // back down; leaving it would keep a capture listener on the page.
    if (token) await readInputProbe(cdp, targetId, token, scope, frameTarget);
    return "skipped";
  }

  let reading: InputProbeResult | null = null;
  try {
    await replay();
  } finally {
    if (token) reading = await readInputProbe(cdp, targetId, token, scope, frameTarget);
    await setFocusEmulation(cdp, targetId, false);
  }

  if (!reading) return "unknown";
  if (reading.seen) return "delivered";
  // Emulation is on, so the page reports `visible`. A miss there cannot be a
  // hidden renderer dropping input: the page itself is hiding the event from
  // our capture listener (measured with `stopImmediatePropagation`, #36).
  // `prerender` is not a rendered page either, so it counts as dropped.
  return reading.visibility === "visible" ? "unverified" : "dropped";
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
/**
 * Build the self-contained page script for a directional scroll.
 *
 * Container discovery (#357) pierces open shadow roots on both paths:
 *   - the viewport-centre `elementFromPoint` hit is drilled through each
 *     host's `shadowRoot.elementFromPoint`, and the ancestor climb crosses a
 *     shadow boundary via `getRootNode().host`;
 *   - the fallback scan is an explicit BFS over light children and every
 *     open `shadowRoot`, with a shared node budget.
 *
 * The script is a pure string builder so the discovery branches can be
 * executed in Node against a minimal fake DOM (see scroll-page.test.ts).
 */
export interface ScrollOffsetScriptArgs {
  selector?: string;
  deltaX: number;
  deltaY: number;
}

export function buildScrollOffsetScript(args: ScrollOffsetScriptArgs): string {
  const selectorLiteral =
    args.selector !== undefined ? JSON.stringify(args.selector) : "null";
  return `(() => {
    const selector = ${selectorLiteral};
    const deltaX = ${args.deltaX};
    const deltaY = ${args.deltaY};
    const SHADOW_DEPTH_LIMIT = 32;
    const FALLBACK_NODE_LIMIT = 500;
    const SELECTOR_NODE_LIMIT = 5000;

    const hasOverflow = (el) =>
      !!el && (el.scrollHeight - el.clientHeight > 1 || el.scrollWidth - el.clientWidth > 1);
    const canScrollBox = (el) => {
      if (!hasOverflow(el)) return false;
      const style = getComputedStyle(el);
      const y = style.overflowY !== "visible" && style.overflowY !== "hidden";
      const x = style.overflowX !== "visible" && style.overflowX !== "hidden";
      return x || y;
    };
    const isShadowRoot = (node) =>
      !!node && typeof ShadowRoot !== "undefined" && node instanceof ShadowRoot;
    const enqueueChildren = (queue, root) => {
      const kids = root && root.children;
      if (!kids) return;
      for (let i = 0; i < kids.length; i += 1) queue.push(kids[i]);
    };
    // elementFromPoint never returns a node inside an open shadow root;
    // drill into the hit host's own shadowRoot and repeat for nested roots.
    const deepElementFromPoint = (x, y) => {
      let node = document.elementFromPoint(x, y);
      let depth = 0;
      while (node && node.shadowRoot && depth < SHADOW_DEPTH_LIMIT) {
        depth += 1;
        const inner = node.shadowRoot.elementFromPoint(x, y);
        if (!inner || inner === node) break;
        node = inner;
      }
      return node;
    };
    // Climb from the hit node to a scrollable ancestor. Inside a shadow root
    // parentElement is null and the parent is the ShadowRoot, so cross the
    // boundary through its host and keep climbing in the light tree.
    const findScrollableAncestor = (start) => {
      let node = start;
      let hops = 0;
      while (node && hops < 2000) {
        hops += 1;
        if (node === document.body || node === document.documentElement) break;
        if (canScrollBox(node)) return node;
        const parent = node.parentElement;
        if (parent) {
          node = parent;
          continue;
        }
        const rootNode = node.getRootNode ? node.getRootNode() : null;
        if (isShadowRoot(rootNode) && rootNode.host) {
          node = rootNode.host;
          continue;
        }
        break;
      }
      return null;
    };
    // BFS over the light tree and every open shadow root. The element budget
    // is shared across roots so a page with hundreds of shadow roots cannot
    // force an unbounded number of getComputedStyle calls.
    const findFirstScrollableInTree = () => {
      const queue = [];
      const start = document.body || document.documentElement;
      if (start) queue.push(start);
      let visited = 0;
      while (queue.length) {
        const node = queue.shift();
        if (!node) continue;
        if (node.nodeType === 1) {
          visited += 1;
          if (visited > FALLBACK_NODE_LIMIT) break;
          if (canScrollBox(node)) return node;
          enqueueChildren(queue, node);
          if (node.shadowRoot) queue.push(node.shadowRoot);
        } else {
          // ShadowRoot (nodeType 11) / document fragment: enqueue its children.
          enqueueChildren(queue, node);
        }
      }
      return null;
    };
    // Explicit CSS selector fallback for elements inside open shadow roots.
    // querySelector cannot cross the shadow boundary. A selector whose
    // descendant combinators span the boundary still cannot match (CSS itself
    // does not pierce shadow roots); only within-root compounds are matched.
    const findSelectorInShadow = (selectorText) => {
      const queue = [document.documentElement || document];
      let visited = 0;
      while (queue.length) {
        const node = queue.shift();
        if (!node) continue;
        if (node.nodeType === 1) {
          visited += 1;
          if (visited > SELECTOR_NODE_LIMIT) break;
          if (typeof node.matches === "function" && node.matches(selectorText)) {
            return node;
          }
          enqueueChildren(queue, node);
          if (node.shadowRoot) queue.push(node.shadowRoot);
        } else {
          enqueueChildren(queue, node);
        }
      }
      return null;
    };
    const scrollTarget = (target, dx, dy) => {
      const beforeX = target.scrollLeft ?? 0;
      const beforeY = target.scrollTop ?? 0;
      target.scrollBy({ left: dx, top: dy, behavior: "instant" });
      const afterX = target.scrollLeft ?? 0;
      const afterY = target.scrollTop ?? 0;
      return {
        scrolled: Math.abs(afterX - beforeX) > 0.5 || Math.abs(afterY - beforeY) > 0.5,
        x: Math.round(afterX),
        y: Math.round(afterY),
      };
    };

    if (selector !== null) {
      let target = document.querySelector(selector);
      if (!target) target = findSelectorInShadow(selector);
      if (!target) {
        return { notFound: true, scrolled: false, x: 0, y: 0 };
      }
      return { notFound: false, ...scrollTarget(target, deltaX, deltaY) };
    }

    const root = document.scrollingElement || document.documentElement;
    let target = hasOverflow(root) ? root : null;
    if (!target) {
      target = findScrollableAncestor(
        deepElementFromPoint(window.innerWidth / 2, window.innerHeight / 2),
      );
    }
    if (!target) {
      target = findFirstScrollableInTree();
    }
    if (!target) {
      return { scrolled: false, x: Math.round(window.scrollX), y: Math.round(window.scrollY) };
    }
    return scrollTarget(target, deltaX, deltaY);
  })()`;
}

export async function scrollByOffset(
  cdp: CdpConnection,
  targetId: string,
  deltaX: number,
  deltaY: number,
  selector?: string,
  frameTarget?: { sessionId?: string; contextId?: number } | number,
): Promise<{ scrolled: boolean; x: number; y: number }> {
  const script = buildScrollOffsetScript({ selector, deltaX, deltaY });
  type ScrollResult = { notFound?: boolean; scrolled: boolean; x: number; y: number };
  const normalizedTarget =
    typeof frameTarget === "number" ? { contextId: frameTarget } : frameTarget;
  let result: ScrollResult;
  if (normalizedTarget?.sessionId && typeof cdp.evaluateInSession === "function") {
    result = await cdp.evaluateInSession<ScrollResult>(
      normalizedTarget.sessionId,
      script,
      true,
      normalizedTarget.contextId,
    );
  } else if (normalizedTarget?.contextId !== undefined) {
    result = await cdp.evaluate<ScrollResult>(
      targetId,
      script,
      true,
      normalizedTarget.contextId,
    );
  } else {
    result = await cdp.evaluate<ScrollResult>(
      targetId,
      script,
    );
  }
  if (result && result.notFound) {
    throw new Error(`Element not found for selector: ${selector}`);
  }
  return {
    scrolled: Boolean(result?.scrolled),
    x: Number(result?.x ?? 0),
    y: Number(result?.y ?? 0),
  };
}
