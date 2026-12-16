/**
 * Resolve the user-facing hint/action for an adapter-returned error object.
 *
 * Adapter authors know why their request failed, so an explicit hint must win
 * over the generic "please log in" fallback that the CLI derives from
 * auth-looking words. Only when an adapter has no hint do we fill in the login
 * hint for auth-shaped errors.
 */

export interface SiteAdapterErrorShape {
  error?: string;
  hint?: string;
  action?: string;
}

export interface ResolvedSiteErrorHint {
  hint?: string;
  action?: string;
}

const AUTH_ERROR_RE =
  /401|403|unauthorized|forbidden|not.?logged|login.?required|sign.?in|auth/i;

export function resolveSiteErrorHint(
  errObj: SiteAdapterErrorShape,
  domain?: string,
): ResolvedSiteErrorHint {
  const adapterHint =
    typeof errObj.hint === "string" && errObj.hint.trim() ? errObj.hint.trim() : undefined;
  const action =
    typeof errObj.action === "string" && errObj.action.trim() ? errObj.action.trim() : undefined;

  if (adapterHint) {
    return { hint: adapterHint, action };
  }

  const checkText = `${errObj.error ?? ""} ${adapterHint ?? ""}`;
  const isAuthError = AUTH_ERROR_RE.test(checkText);
  const loginHint =
    isAuthError && domain
      ? `Please log in to https://${domain} in your browser first, then retry.`
      : undefined;

  return { hint: loginHint, action };
}
