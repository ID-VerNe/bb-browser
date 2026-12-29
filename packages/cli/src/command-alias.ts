/**
 * CLI-level spellings that map to canonical protocol methods.
 *
 * Kept in its own module so it can be unit-tested without importing index.ts,
 * which runs main() and references the build-time version constant.
 */
export const COMMAND_ALIASES: Record<string, string> = {
  snapshot: "snap",
  skill: "skills",
};

export function normalizeCommand(command: string): string {
  return COMMAND_ALIASES[command] ?? command;
}
