/**
 * Snapshot element ref helpers shared across CLI command modules.
 */

/** Strip a leading `@` prefix from a snapshot element ref (e.g. `@5` -> `5`). */
export function parseRef(ref: string): string {
  return ref.startsWith("@") ? ref.slice(1) : ref;
}

/** Return true when `target` looks like a snapshot element ref (`@5` or `5`). */
export function isRef(target: string): boolean {
  return target.startsWith("@") || /^\d+$/.test(target);
}
