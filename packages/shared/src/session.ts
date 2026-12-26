/**
 * Named session validation and resolution helpers.
 *
 * Session names are used to partition tabs and CDP browser contexts inside a
 * single daemon without leaking state between parallel agents.
 */

export const SESSION_NAME_PATTERN = /^[a-zA-Z0-9_-]+$/;
export const MAX_SESSION_NAME_LENGTH = 64;

/**
 * Validate a named session identifier.
 * Allows only ASCII alphanumeric characters, hyphens, and underscores.
 */
export function validateSessionName(name: unknown): string {
  if (typeof name !== "string" || name.length === 0) {
    throw new Error(
      "Invalid session name: must be a non-empty string matching [a-zA-Z0-9_-]+",
    );
  }
  if (name.length > MAX_SESSION_NAME_LENGTH) {
    throw new Error(
      `Invalid session name "${name}": exceeds maximum length of ${MAX_SESSION_NAME_LENGTH} characters`,
    );
  }
  if (!SESSION_NAME_PATTERN.test(name)) {
    throw new Error(
      `Invalid session name "${name}": only alphanumeric characters, hyphens, and underscores ([a-zA-Z0-9_-]+) are allowed`,
    );
  }
  return name;
}

/**
 * Resolve the effective session name from CLI flag and `BB_BROWSER_SESSION`
 * environment variable. Explicit `--session` always overrides the environment.
 * Returns `undefined` when neither is set (default unnamed browser context).
 */
export function resolveSessionName(
  flagValue: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  if (flagValue !== undefined) {
    return validateSessionName(flagValue);
  }
  const envValue = env.BB_BROWSER_SESSION;
  if (envValue === undefined || envValue === "") {
    return undefined;
  }
  return validateSessionName(envValue);
}
