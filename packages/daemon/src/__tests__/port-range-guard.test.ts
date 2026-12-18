/**
 * Guard against hard-coded test ports in the Linux ephemeral range (#65).
 *
 * Linux hands out `listen(0)` ports from 32768–60999 (`ip_local_port_range`).
 * When one suite asks the kernel for a free port and another suite binds a
 * hard-coded number from that same pool, the two can collide and produce an
 * intermittent `EADDRINUSE` on the daemon spawned by the second suite. Test
 * ports must therefore live below 32768 (or above 60999); this test fails if a
 * new test file pins a literal inside the ephemeral range in a port context.
 *
 * Only port-context literals are matched: a bare in-range number that is a
 * timeout in ms, a pid, or a status code must not fail the suite.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../../../..");

// Ephemeral range: 32768–60999.
const EPHEMERAL_PORTS = "(3[2-9]\\d{3}|[45]\\d{4}|60[0-9]{3})";

// Allocated test-port bands. Each entry records the file, the base of its
// derived window, and the inclusive span (number of ports) it can occupy at
// any pid. The guard asserts these bands are pairwise disjoint and stay below
// the ephemeral range, so two suites cannot bind the same port by pid
// coincidence. Keep this table in sync when a test file moves its ports.
const PORT_BANDS = [
  { file: "packages/cli/src/__tests__/daemon-startup.test.ts", base: 18000, span: 13 },
  { file: "packages/daemon/src/__tests__/daemon-lifecycle.test.ts", base: 18100, span: 12 },
  { file: "packages/daemon/src/__tests__/port-selection.test.ts", base: 18200, span: 153 },
  { file: "packages/daemon/src/__tests__/cdp-session-disconnect.test.ts", base: 18500, span: 203 },
  { file: "packages/daemon/src/__tests__/cdp-attach-race.test.ts", base: 18800, span: 100 },
  { file: "packages/daemon/src/__tests__/cdp-session-concurrency.test.ts", base: 19000, span: 104 },
] as const;

// Port-context patterns. For the declaration pattern group 1 is the identifier
// (checked for "port", case insensitive, so a timeout constant named `deadline`
// is not flagged) and group 2 is the offending literal.
const DECLARATION_PATTERN = new RegExp(
  `(?:const|let|var)\\s+([A-Za-z_$][\\w$]*)\\s*=\\s*(?:[A-Za-z_$][\\w$]*\\s*[+-]\\s*)?${EPHEMERAL_PORTS}`,
);
const PORT_PATTERNS: RegExp[] = [
  // "--port", "39997" / "--cdp-port", "39997"
  new RegExp(`--[a-z-]*port",\\s*"${EPHEMERAL_PORTS}`),
  // port: 39997 (object literal)
  new RegExp(`\\bport:\\s*${EPHEMERAL_PORTS}`),
];

function collectTestFiles(packagesDir: string): string[] {
  return readdirSync(packagesDir, { recursive: true, encoding: "utf8" })
    .filter((entry): entry is string => typeof entry === "string")
    .filter((entry) => entry.endsWith(".test.ts"))
    .map((entry) => path.join(packagesDir, entry));
}

describe("test port range guard (#65)", () => {
  it("no test binds a hard-coded port inside the Linux ephemeral range", () => {
    const packagesDir = path.join(REPO_ROOT, "packages");
    const files = collectTestFiles(packagesDir).filter(
      (file) => !file.endsWith("port-range-guard.test.ts"),
    );

    const violations: string[] = [];
    for (const file of files) {
      const lines = readFileSync(file, "utf8").split(/\r?\n/);
      lines.forEach((line, lineIndex) => {
        const record = (port: string): void => {
          violations.push(
            `${path.relative(REPO_ROOT, file)}:${lineIndex + 1}: port ${port} ` +
              "is inside the ephemeral range 32768–60999",
          );
        };

        const declaration = DECLARATION_PATTERN.exec(line);
        if (declaration && /port/i.test(declaration[1])) {
          record(declaration[2]);
        }
        for (const pattern of PORT_PATTERNS) {
          const match = pattern.exec(line);
          if (match) record(match[1]);
        }
      });
    }

    assert.deepEqual(
      violations,
      [],
      [
        "Hard-coded test ports must stay below 32768 (or above 60999). Ports in",
        "the Linux ephemeral range can be handed out by listen(0) to another",
        "suite and cause intermittent EADDRINUSE. See issue #65.",
        "",
        ...violations,
      ].join("\n"),
    );
  });
});

describe("test port band layout (#65)", () => {
  it("allocated bands are pairwise disjoint and below the ephemeral range", () => {
    const problems: string[] = [];

    for (const band of PORT_BANDS) {
      const top = band.base + band.span - 1;
      if (top >= 32768) {
        problems.push(`${band.file}: band top ${top} reaches the ephemeral range`);
      }
    }

    const sorted = [...PORT_BANDS].sort((a, b) => a.base - b.base);
    for (let i = 1; i < sorted.length; i++) {
      const previous = sorted[i - 1];
      const current = sorted[i];
      const previousTop = previous.base + previous.span - 1;
      if (previousTop >= current.base) {
        problems.push(
          `${previous.file} (ends ${previousTop}) overlaps ${current.file} (starts ${current.base})`,
        );
      }
    }

    assert.deepEqual(
      problems,
      [],
      ["Test port bands must be pairwise disjoint:", "", ...problems].join("\n"),
    );
  });
});
