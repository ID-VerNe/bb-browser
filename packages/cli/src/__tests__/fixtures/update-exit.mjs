/**
 * Child-process fixture for the exit-code regression: a command finishes,
 * sets exitCode, and only then does the 100ms background refresh land.
 */

import { checkForUpdate } from "../../update-check.ts";

checkForUpdate({
  currentVersion: "2026.1202.1",
  cachePath: process.argv[2],
  isTTY: true,
  fetchLatest: async () => {
    await new Promise((resolve) => setTimeout(resolve, 100));
    return "2026.1207.15345";
  },
});

process.exitCode = 0;
