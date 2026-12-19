/**
 * Serialization of CDP `RemoteObject` results for the `eval` command (#160).
 *
 * `Runtime.evaluate(returnByValue=true)` returns plain JSON values in
 * `result.value`. Values that cannot be represented in JSON (`undefined`,
 * `NaN`, `Infinity`, `-0`, bigint, function, Symbol, Date/Map/Set/RegExp
 * references) come back without `value`, carrying `type`/`subtype`/
 * `description`/`unserializableValue` instead. This module maps those raw
 * RemoteObjects to a JSON-safe envelope the CLI can print, instead of leaking
 * the raw CDP description object to the user.
 *
 * Envelope contract:
 *
 *   { "type": <kind>, "description": <human-readable>, "unserializableValue": <raw> }
 *
 * where `unserializableValue` is present only when CDP reports one.
 */

export interface RawRemoteObject {
  type?: string;
  subtype?: string;
  description?: string;
  unserializableValue?: string;
  value?: unknown;
  objectId?: string;
}

export interface UnserializableEnvelope {
  type: string;
  description: string;
  unserializableValue?: string;
}

function envelope(
  type: string,
  description: string,
  extra: Partial<UnserializableEnvelope> = {},
): UnserializableEnvelope {
  return { type, description, ...extra };
}

/** Map an `unserializableValue` number tag to its envelope kind. */
function unserializableNumberTag(raw: string): string | null {
  switch (raw) {
    case "NaN":
      return "nan";
    case "Infinity":
      return "infinity";
    case "-Infinity":
      return "negative_infinity";
    case "-0":
      return "negative_zero";
    default:
      return null;
  }
}

/**
 * Defensive recursive pass over a value that came back as `result.value`.
 * Plain JSON values pass through; stray non-JSON values (should not occur,
 * but guard against) become envelopes instead of breaking `JSON.stringify`.
 */
function sanitizeValue(value: unknown): unknown {
  if (value === null) return null;
  switch (typeof value) {
    case "undefined":
      return envelope("undefined", "undefined");
    case "string":
    case "boolean":
      return value;
    case "number":
      if (!Number.isFinite(value)) {
        return envelope("number", String(value), { unserializableValue: String(value) });
      }
      return value;
    case "bigint":
      return envelope("bigint", `${value}n`, { unserializableValue: `${value}n` });
    case "function":
      return envelope("function", String(value));
    case "symbol":
      return envelope("symbol", String(value));
    case "object": {
      if (Array.isArray(value)) return value.map(sanitizeValue);
      const out: Record<string, unknown> = {};
      for (const [key, v] of Object.entries(value as Record<string, unknown>)) {
        out[key] = sanitizeValue(v);
      }
      return out;
    }
    default:
      return envelope("unserializable", String(value));
  }
}

/**
 * Convert a raw CDP `Runtime.evaluate` result into a JSON-safe value.
 * Plain values are returned as-is; non-representable values become an envelope.
 */
export function serializeRemoteObject(obj: RawRemoteObject | undefined): unknown {
  if (!obj) return undefined;

  if (obj.value !== undefined) return sanitizeValue(obj.value);

  const description = obj.description ?? "";

  switch (obj.type) {
    case "undefined":
      return envelope("undefined", "undefined");
    case "bigint":
      return envelope("bigint", description, {
        unserializableValue: obj.unserializableValue,
      });
    case "symbol":
      return envelope("symbol", description);
    case "function":
      return envelope("function", description);
    case "number": {
      if (obj.unserializableValue !== undefined) {
        const tag = unserializableNumberTag(obj.unserializableValue);
        if (tag) {
          return envelope(tag, description, {
            unserializableValue: obj.unserializableValue,
          });
        }
      }
      return envelope("number", description);
    }
    case "object": {
      switch (obj.subtype) {
        case "date":
          return envelope("date", description);
        case "regexp":
          return envelope("regexp", description);
        case "map":
        case "set":
          return envelope(obj.subtype, description);
        default:
          return envelope("reference", description);
      }
    }
    default:
      return envelope(obj.type ?? "unserializable", description);
  }
}
