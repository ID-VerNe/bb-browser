/**
 * Pinix site-adapter result carrier unwrapping.
 *
 * Pilot adapters in bb-sites return `{ __pinix_site_result: { version, metadata }, data }`
 * so pinix-edge can construct structured v1 envelopes. bb-browser unwraps `data` by default
 * and preserves the raw carrier when `--raw-envelope` is explicitly requested.
 */

export interface PinixSiteResultCarrier {
  __pinix_site_result: Record<string, unknown>;
  data: unknown;
}

/** True when `value` is a Pinix site-adapter carrier `{ __pinix_site_result, data }`. */
export function isPinixSiteResultCarrier(value: unknown): value is PinixSiteResultCarrier {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const obj = value as Record<string, unknown>;
  if (!Object.hasOwn(obj, "__pinix_site_result") || !Object.hasOwn(obj, "data")) {
    return false;
  }
  const carrier = obj.__pinix_site_result;
  return carrier !== null && typeof carrier === "object" && !Array.isArray(carrier);
}

/**
 * Unwrap a Pinix site-adapter carrier to its `data` payload unless `rawEnvelope` is true.
 * Non-carrier values (including `{ error, hint }` objects) are returned untouched.
 */
export function unwrapPinixSiteResult(value: unknown, rawEnvelope = false): unknown {
  if (rawEnvelope) return value;
  return isPinixSiteResultCarrier(value) ? value.data : value;
}
