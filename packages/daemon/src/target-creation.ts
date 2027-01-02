/**
 * Shared helper for creating a blank CDP page target, optionally binding it
 * to a named session context, attaching domains, and navigating.
 *
 * Centralizing this sequence ensures every tab-creation workflow (`open`,
 * `tab_new`, `eval --domain`, and `executeSiteAdapter`) preserves the
 * `Target.createTarget("about:blank")` -> `attachAndEnable` -> `Page.navigate`
 * ordering so network/lifecycle listeners are active before the first request.
 */

import type { CdpConnection } from "./cdp-connection.js";

const ABOUT_BLANK_RE = /^about:blank([?#].*)?$/i;

export interface CreateAttachedBlankTargetOptions {
  /** Optional named session for isolated BrowserContext assignment. */
  sessionName?: string;
  /**
   * When true and no `sessionName` is active, update `cdp.currentTargetId`
   * immediately after target creation and before `attachAndEnable` (used by `open`).
   */
  updateCurrentTargetWhenUnscoped?: boolean;
  /**
   * Optional URL to navigate to after `attachAndEnable` (and `onAttached`).
   * Omit to stay on `about:blank` without sending `Page.navigate`.
   */
  navigateUrl?: string;
  /**
   * When true, skip `Page.navigate` if `navigateUrl` is empty or matches
   * `/^about:blank([?#].*)?$/i` (used by `tab_new`).
   */
  skipBlankNavigate?: boolean;
  /**
   * Optional hook invoked right after `Target.createTarget` returns the new
   * `targetId` (before session assignment / attach), allowing callers to track
   * the created target id for downstream cleanup.
   */
  onCreated?: (targetId: string) => void;
  /**
   * Optional hook invoked after `attachAndEnable` completes and before
   * `Page.navigate` (used by `open` to record its action before navigating).
   */
  onAttached?: (targetId: string) => void | Promise<void>;
  /**
   * When true, quietly close the newly created target via `Target.closeTarget`
   * if `attachAndEnable`, `onAttached`, or `Page.navigate` throws.
   */
  closeOnError?: boolean;
}

export interface CreatedBlankTarget {
  targetId: string;
}

export async function createAttachedBlankTarget(
  cdp: CdpConnection,
  options: CreateAttachedBlankTargetOptions = {},
): Promise<CreatedBlankTarget> {
  const namedSession = options.sessionName
    ? await cdp.ensureSessionContext(options.sessionName)
    : undefined;

  const created = await cdp.browserCommand<{ targetId: string }>(
    "Target.createTarget",
    {
      url: "about:blank",
      background: true,
      ...(namedSession ? { browserContextId: namedSession.browserContextId } : {}),
    },
  );
  const { targetId } = created;
  options.onCreated?.(targetId);

  if (namedSession) {
    cdp.tabManager.assignTargetToSession(targetId, namedSession.name);
    cdp.tabManager.setSessionCurrentTarget(namedSession.name, targetId);
  } else if (options.updateCurrentTargetWhenUnscoped) {
    cdp.currentTargetId = targetId;
  }

  const shouldNavigate =
    options.navigateUrl !== undefined &&
    (!options.skipBlankNavigate ||
      (Boolean(options.navigateUrl) && !ABOUT_BLANK_RE.test(options.navigateUrl)));

  try {
    await cdp.attachAndEnable(targetId);
    if (options.onAttached) {
      await options.onAttached(targetId);
    }
    if (shouldNavigate) {
      await cdp.pageCommand(targetId, "Page.navigate", { url: options.navigateUrl });
    }
  } catch (error) {
    if (options.closeOnError) {
      try {
        await cdp.browserCommand("Target.closeTarget", { targetId });
      } catch {
        // Best effort: the target may already be gone.
      }
    }
    throw error;
  }

  return { targetId };
}
