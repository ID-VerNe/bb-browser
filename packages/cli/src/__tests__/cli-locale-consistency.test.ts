/**
 * Dual-locale (`en` and `zh-CN`) consistency tests & CJK regression guards
 * covering all 8 localized CLI modules:
 *   1. commands/doctor.ts
 *   2. daemon-manager.ts
 *   3. commands/daemon.ts
 *   4. commands/site.ts
 *   5. commands/session.ts
 *   6. commands/profiles.ts
 *   7. site-errors.ts
 *   8. index.ts & usage-copy.ts
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import type { DiscoveredChromeProfile, Response, SiteMeta } from "@bb-browser/shared";
import type { Locale } from "../i18n.js";
import { runDoctor, formatDoctorTable } from "../commands/doctor.js";
import {
  buildStartupFailure,
  getStartupPhaseLabel,
  resetDaemonCacheForTests,
  warnIfDaemonVersionMismatch,
  warnIfProtocolMismatch,
} from "../daemon-manager.js";
import { startCommand, statusCommand } from "../commands/daemon.js";
import {
  getAdapterReportHint,
  getSiteHintForDomain,
  parseSiteUpdateBranch,
  planRemoteMigration,
  siteCommand,
  validateCommunityRepoUrl,
} from "../commands/site.js";
import { formatSessionList, sessionCommand } from "../commands/session.js";
import { formatProfilesTable, profilesCommand } from "../commands/profiles.js";
import { resolveSiteErrorHint } from "../site-errors.js";
import { INDEX_MESSAGES } from "../usage-copy.js";
import { CliCommandError, CliUsageError } from "../cli-errors.js";

const CJK = /[\u4e00-\u9fff]/;
const CLI_DIST = path.resolve(import.meta.dirname, "../../dist/index.js");

async function captureConsole(fn: () => Promise<void> | void): Promise<{
  logs: string[];
  errors: string[];
  warns: string[];
}> {
  const logs: string[] = [];
  const errors: string[] = [];
  const warns: string[] = [];
  const origLog = console.log;
  const origError = console.error;
  const origWarn = console.warn;
  console.log = (...args: unknown[]) => logs.push(args.map(String).join(" "));
  console.error = (...args: unknown[]) => errors.push(args.map(String).join(" "));
  console.warn = (...args: unknown[]) => warns.push(args.map(String).join(" "));
  try {
    await fn();
  } finally {
    console.log = origLog;
    console.error = origError;
    console.warn = origWarn;
  }
  return { logs, errors, warns };
}

function assertCleanEnglish(text: string, label: string): void {
  assert.ok(text.trim().length > 0, `${label}: expected non-empty English output`);
  assert.doesNotMatch(text, CJK, `${label}: English output must not contain CJK characters:\n${text}`);
}

function assertNaturalChinese(text: string, label: string): void {
  assert.ok(text.trim().length > 0, `${label}: expected non-empty zh-CN output`);
  assert.match(text, CJK, `${label}: zh-CN output should contain Simplified Chinese characters:\n${text}`);
}

const SAMPLE_PROFILES: DiscoveredChromeProfile[] = [
  {
    browser: "Google Chrome",
    browserId: "chrome",
    name: "Work",
    directory: "Profile 1",
    userDataDir: "/home/alice/.config/google-chrome",
    profileDir: "/home/alice/.config/google-chrome/Profile 1",
    executablePath: "/usr/bin/google-chrome",
  },
];

const SAMPLE_SITE: SiteMeta = {
  name: "demo/search",
  description: "Search demo posts",
  domain: "demo.example.com",
  startPath: "/search",
  args: {
    query: { required: true, description: "search keyword" },
    limit: { required: false, description: "max results", pattern: "^[0-9]+$" },
  },
  example: "bb-browser site demo/search hello",
  readOnly: true,
  source: "local",
  filePath: "/tmp/sites/demo/search.js",
};

describe("1. doctor.ts dual-locale consistency", () => {
  const healthyDeps = {
    nodeVersion: "v22.14.0",
    homeDir: "/tmp/bb-doctor-test",
    pathExists: () => true,
    dirWritable: () => true,
    which: (cmd: string) => (cmd === "unzip" ? "/usr/bin/unzip" : "/usr/bin/git"),
    findChrome: () => ({ path: "/usr/bin/google-chrome", source: "system" }),
    probeCdp: async () => ({
      reachable: true,
      browser: "Chrome/132.0.0.0",
      protocolVersion: "1.3",
    }),
    getDaemonStatus: async () => ({ running: true, cdpConnected: true, tabs: 3 }),
    readDaemonInfo: async () => ({ host: "127.0.0.1", port: 19824, pid: 1234, token: "test-token" }),
    countAdapters: () => 5,
    probeDevToolsActivePort: () => null,
    discoverChromeProfiles: () => SAMPLE_PROFILES,
  };

  it("renders clean English and natural zh-CN tables without cross-locale leakage", async () => {
    const enReport = await runDoctor({ ...healthyDeps, locale: "en" });
    const zhReport = await runDoctor({ ...healthyDeps, locale: "zh-CN" });

    const enText = formatDoctorTable(enReport, "en");
    const zhText = formatDoctorTable(zhReport, "zh-CN");

    assertCleanEnglish(enText, "doctor healthy en");
    assertNaturalChinese(zhText, "doctor healthy zh-CN");
    assert.match(enText, /Summary:/);
    assert.match(zhText, /汇总：/);

    // JSON schema invariance across locales
    assert.equal(enReport.ok, zhReport.ok);
    assert.deepEqual(enReport.summary, zhReport.summary);
    assert.deepEqual(
      enReport.checks.map((c) => c.id),
      zhReport.checks.map((c) => c.id),
    );
  });

  it("localizes warnings, failures, and suggestions in both locales", async () => {
    const degradedDeps = {
      ...healthyDeps,
      nodeVersion: "v16.0.0",
      which: () => null,
      findChrome: () => null,
      probeCdp: async () => ({ reachable: false, error: "ECONNREFUSED" }),
      getDaemonStatus: async () => null,
      readDaemonInfo: async () => null,
      countAdapters: () => 0,
      pathExists: () => false,
      dirWritable: () => false,
    };

    const enText = formatDoctorTable(await runDoctor({ ...degradedDeps, locale: "en" }), "en");
    const zhText = formatDoctorTable(await runDoctor({ ...degradedDeps, locale: "zh-CN" }), "zh-CN");

    assertCleanEnglish(enText, "doctor degraded en");
    assertNaturalChinese(zhText, "doctor degraded zh-CN");
    assert.match(enText, /fail/);
    assert.match(zhText, /失败/);
    assert.doesNotMatch(zhText, /\bSummary:/);
  });
});

describe("2. daemon-manager.ts dual-locale consistency", () => {
  it("localizes all startup phase labels in en and zh-CN", () => {
    for (const phase of ["downloading", "launching", "connecting", "ready", "failed"] as const) {
      const en = getStartupPhaseLabel(phase, "en");
      const zh = getStartupPhaseLabel(phase, "zh-CN");
      assertCleanEnglish(en, `startup phase ${phase} en`);
      assertNaturalChinese(zh, `startup phase ${phase} zh-CN`);
    }
  });

  it("localizes startup failures and version/protocol mismatch warnings", async () => {
    for (const locale of ["en", "zh-CN"] as const) {
      resetDaemonCacheForTests();
      const failedPhaseErr = buildStartupFailure({
        reason: locale === "en" ? "Chrome failed to start" : "Chrome 启动失败",
        phase: "failed",
        lastError: "Chrome binary missing",
        logFile: "/tmp/daemon.log",
        locale,
      });
      const crashErr = buildStartupFailure({
        reason: locale === "en" ? "Daemon exited early" : "Daemon 提前退出",
        exitCode: 1,
        logFile: "/tmp/daemon.log",
        locale,
      });

      const warnings: string[] = [];
      warnIfDaemonVersionMismatch(
        { running: true, version: "1.0.0" },
        (m) => warnings.push(m),
        "2.0.0",
        locale,
      );
      warnIfProtocolMismatch(
        { running: true, protocolVersion: 0 },
        (m) => warnings.push(m),
        locale,
      );

      const combined = [
        failedPhaseErr.message,
        crashErr.message,
        ...warnings,
      ].join("\n");

      if (locale === "en") {
        assertCleanEnglish(combined, "daemon-manager en");
      } else {
        assertNaturalChinese(combined, "daemon-manager zh-CN");
      }
    }
    resetDaemonCacheForTests();
  });
});

describe("3. daemon.ts dual-locale consistency", () => {
  it("localizes statusCommand and startCommand in en and zh-CN", async () => {
    for (const locale of ["en", "zh-CN"] as const) {
      const runningOut = await captureConsole(() =>
        statusCommand({
          locale,
          getStatus: async () => ({
            running: true,
            cdpConnected: true,
            cdpHost: "127.0.0.1",
            cdpPort: 9222,
            chrome: {
              managed: false,
              ownership: "external",
              userDataDir: "/tmp/chrome-profile",
            },
            allowedDomains: ["example.com"],
            contentBoundaries: true,
            tabs: 2,
          }),
          readDaemonInfo: async () => ({ host: "127.0.0.1", port: 19824 }),
        }),
      );

      const bootingOut = await captureConsole(() =>
        statusCommand({
          locale,
          getStatus: async () => ({
            running: true,
            cdpConnected: false,
            startupPhase: "downloading",
            logFile: "/tmp/daemon.log",
          }),
          readDaemonInfo: async () => ({ host: "127.0.0.1", port: 19824 }),
        }),
      );

      const stoppedOut = await captureConsole(() =>
        statusCommand({
          locale,
          getStatus: async () => null,
          readDaemonInfo: async () => null,
          logFile: "/tmp/daemon.log",
          readRecentErrors: () => ["ERROR: bind failed"],
        }),
      );

      const startOut = await captureConsole(() =>
        startCommand({
          locale,
          ensureDaemonFn: async () => {},
          getStatus: async () => ({
            running: true,
            cdpConnected: true,
            allowedDomains: ["example.com"],
            contentBoundaries: true,
          }),
        }),
      );

      const combined = [
        ...runningOut.logs,
        ...bootingOut.logs,
        ...stoppedOut.logs,
        ...startOut.logs,
      ].join("\n");

      if (locale === "en") {
        assertCleanEnglish(combined, "daemon.ts en");
        assert.match(combined, /Daemon running:\s+yes/);
        assert.match(combined, /Startup phase:\s+Downloading Chrome for Testing/);
        assert.match(combined, /Daemon not running/);
        assert.match(combined, /Daemon started/);
      } else {
        assertNaturalChinese(combined, "daemon.ts zh-CN");
        assert.match(combined, /守护进程运行中：是/);
        assert.match(combined, /启动阶段：\s+下载 Chrome for Testing/);
        assert.match(combined, /守护进程未运行/);
        assert.match(combined, /守护进程已启动/);
        assert.doesNotMatch(combined, /CDP endpoint:|Browser mode:|Allowed domains:|Startup phase:|Daemon not running|Daemon started/);
      }
    }
  });
});

describe("4. site.ts dual-locale consistency", () => {
  it("localizes validation, migration, hint, list, search, info, recommend, run, and usage errors", async () => {
    for (const locale of ["en", "zh-CN"] as const) {
      const outputs: string[] = [];

      // validateCommunityRepoUrl
      try {
        validateCommunityRepoUrl("--upload-pack=evil", locale);
      } catch (e) {
        outputs.push((e as Error).message);
      }

      // parseSiteUpdateBranch
      try {
        parseSiteUpdateBranch("HEAD", locale);
      } catch (e) {
        outputs.push((e as Error).message);
      }

      // planRemoteMigration
      const migration = planRemoteMigration(
        "https://github.com/custom/fork.git",
        "https://github.com/ID-VerNe/bb-sites.git",
        undefined,
        locale,
      );
      if (migration.hint) outputs.push(migration.hint);

      // getAdapterReportHint
      outputs.push(getAdapterReportHint("demo/search", locale));

      // getSiteHintForDomain
      const domainHint = await getSiteHintForDomain("https://demo.example.com/page", {
        locale,
        queryDaemon: async () => null,
        loadLocalSites: async () => [SAMPLE_SITE],
      });
      assert.ok(domainHint);
      outputs.push(domainHint);

      // site list (empty + unmatched platform)
      const listEmpty = await captureConsole(() =>
        siteCommand(["list"], { locale, loadSites: async () => [] }),
      );
      outputs.push(...listEmpty.logs);

      const listNoMatch = await captureConsole(() =>
        siteCommand(["list", "unknown"], { locale, loadSites: async () => [SAMPLE_SITE] }),
      );
      outputs.push(...listNoMatch.logs);

      // site search (empty + no match)
      const searchNoMatch = await captureConsole(() =>
        siteCommand(["search", "nonexistent"], { locale, loadSites: async () => [SAMPLE_SITE] }),
      );
      outputs.push(...searchNoMatch.logs);

      // site info (found)
      const infoOut = await captureConsole(() =>
        siteCommand(["info", "demo/search"], {
          locale,
          lookupSite: async () => SAMPLE_SITE,
        }),
      );
      outputs.push(...infoOut.logs);

      // site info (not found, empty catalog)
      try {
        await siteCommand(["info", "missing/cmd"], {
          locale,
          lookupSite: async () => null,
          loadSites: async () => [],
        });
      } catch (e) {
        assert.ok(e instanceof CliCommandError);
        outputs.push(e.message, e.context.hint ?? "");
      }

      // site recommend (empty catalog)
      const recOut = await captureConsole(() =>
        siteCommand(["recommend"], { locale, loadSites: async () => [] }),
      );
      outputs.push(...recOut.logs);

      // site run (null output)
      const runNull = await captureConsole(() =>
        siteCommand(["run", "demo/search", "hello"], {
          locale,
          lookupSite: async () => SAMPLE_SITE,
          send: async () => ({ result: { result: null } }) as unknown as Response,
        }),
      );
      outputs.push(...runNull.logs);

      // site usage errors
      for (const badArgs of [["search"], ["info"], ["run"], ["bogus"]]) {
        try {
          await siteCommand(badArgs, { locale });
        } catch (e) {
          assert.ok(e instanceof CliUsageError);
          outputs.push(e.message, e.usage ?? "");
        }
      }

      const combined = outputs.join("\n");
      if (locale === "en") {
        assertCleanEnglish(combined, "site.ts en");
      } else {
        assertNaturalChinese(combined, "site.ts zh-CN");
        assert.doesNotMatch(combined, /Site adapter ".*" not found|site: unknown subcommand|\(no output\)/);
      }
    }
  });
});

describe("5. session.ts dual-locale consistency", () => {
  it("localizes session list, close, close-all, and validation errors in en and zh-CN", async () => {
    for (const locale of ["en", "zh-CN"] as const) {
      const outputs: string[] = [];

      outputs.push(formatSessionList([], locale));
      outputs.push(
        formatSessionList(
          [
            {
              name: "work",
              browserContextId: "ctx-1",
              tabCount: 2,
            },
          ],
          locale,
        ),
      );

      const closed = await captureConsole(() =>
        sessionCommand(["close", "work"], {
          locale,
          send: async () => ({ result: { session: "work" } }) as unknown as Response,
        }),
      );
      outputs.push(...closed.logs);

      const closedAllEmpty = await captureConsole(() =>
        sessionCommand(["close-all"], {
          locale,
          send: async () => ({ result: { closedSessions: [] } }) as unknown as Response,
        }),
      );
      outputs.push(...closedAllEmpty.logs);

      const closedAll = await captureConsole(() =>
        sessionCommand(["close-all"], {
          locale,
          send: async () => ({ result: { closedSessions: ["work", "test"] } }) as unknown as Response,
        }),
      );
      outputs.push(...closedAll.logs);

      for (const badArgs of [["close"], ["bogus"]]) {
        try {
          await sessionCommand(badArgs, { locale });
        } catch (e) {
          assert.ok(e instanceof CliUsageError);
          outputs.push(e.message, e.usage ?? "");
        }
      }

      const combined = outputs.join("\n");
      if (locale === "en") {
        assertCleanEnglish(combined, "session.ts en");
        assert.match(combined, /No active isolated sessions/);
        assert.match(combined, /Closed isolated session: work/);
      } else {
        assertNaturalChinese(combined, "session.ts zh-CN");
        assert.match(combined, /当前没有活跃的隔离会话/);
        assert.match(combined, /已关闭隔离会话: work/);
      }
    }
  });
});

describe("6. profiles.ts dual-locale consistency", () => {
  it("localizes table headers and empty message while keeping --json invariant", async () => {
    const enTable = formatProfilesTable(SAMPLE_PROFILES, "en");
    const zhTable = formatProfilesTable(SAMPLE_PROFILES, "zh-CN");
    const enEmpty = formatProfilesTable([], "en");
    const zhEmpty = formatProfilesTable([], "zh-CN");

    assertCleanEnglish(`${enTable}\n${enEmpty}`, "profiles.ts en");
    assertNaturalChinese(`${zhTable}\n${zhEmpty}`, "profiles.ts zh-CN");
    assert.match(enTable, /BROWSER/);
    assert.match(zhTable, /浏览器/);
    assert.doesNotMatch(zhTable, /\bBROWSER\b/);

    const enJson = await captureConsole(() =>
      profilesCommand({ json: true, locale: "en", discover: () => SAMPLE_PROFILES }),
    );
    const zhJson = await captureConsole(() =>
      profilesCommand({ json: true, locale: "zh-CN", discover: () => SAMPLE_PROFILES }),
    );
    assert.deepEqual(JSON.parse(enJson.logs.join("\n")), JSON.parse(zhJson.logs.join("\n")));
  });
});

describe("7. site-errors.ts dual-locale consistency", () => {
  it("localizes all fallback hints while preserving explicit adapter overrides", () => {
    const cases: Array<{ error: string; domain?: string; browserMode?: "personal" | "managed" | "unknown" }> = [
      { error: "HTTP 401 Unauthorized", domain: "x.com", browserMode: "unknown" },
      { error: "HTTP 403 Forbidden", domain: "x.com", browserMode: "personal" },
      { error: "HTTP 401 Unauthorized", domain: "x.com", browserMode: "managed" },
      { error: "Cloudflare Turnstile verification required", domain: "example.com" },
      { error: "HTTP 429 Too Many Requests", domain: "example.com" },
      { error: "Unexpected token '<' in JSON", domain: "example.com" },
      { error: "API error", domain: "example.com" },
      { error: "API error" },
    ];

    for (const c of cases) {
      const en = resolveSiteErrorHint(
        { error: c.error },
        c.domain,
        { browserMode: c.browserMode, locale: "en" },
      );
      const zh = resolveSiteErrorHint(
        { error: c.error },
        c.domain,
        { browserMode: c.browserMode, locale: "zh-CN" },
      );

      assertCleanEnglish(en.hint ?? "", `site-errors en (${c.error})`);
      assertNaturalChinese(zh.hint ?? "", `site-errors zh-CN (${c.error})`);
      assert.equal(en.reportable, zh.reportable);
      if (en.action?.startsWith("bb-browser ")) {
        assert.equal(en.action, zh.action);
      } else if (en.action && zh.action) {
        assertCleanEnglish(en.action, `site-errors en action (${c.error})`);
        assertNaturalChinese(zh.action, `site-errors zh-CN action (${c.error})`);
      }
    }

    // Explicit adapter hint & action overrides are preserved verbatim in both locales
    for (const locale of ["en", "zh-CN"] as const) {
      const resolved = resolveSiteErrorHint(
        {
          error: "HTTP 403",
          hint: "Custom adapter hint verbatim",
          action: "bb-browser open https://custom.example.com",
        },
        "example.com",
        { locale },
      );
      assert.equal(resolved.hint, "Custom adapter hint verbatim");
      assert.equal(resolved.action, "bb-browser open https://custom.example.com");
    }
  });
});

describe("8. index.ts & usage-copy.ts dual-locale consistency", () => {
  it("keeps INDEX_MESSAGES.en free of CJK and INDEX_MESSAGES['zh-CN'] naturally localized", () => {
    const commandOnlyKeys = new Set(["scrollIntoViewUsage", "frameOtherUsage"]);

    for (const [key, enVal] of Object.entries(INDEX_MESSAGES.en)) {
      const zhVal = (INDEX_MESSAGES["zh-CN"] as unknown as Record<string, unknown>)[key];
      const enStr =
        typeof enVal === "function"
          ? (enVal as (...args: unknown[]) => string)(true, "192.168.1.10")
          : String(enVal);
      const zhStr =
        typeof zhVal === "function"
          ? (zhVal as (...args: unknown[]) => string)(true, "192.168.1.10")
          : String(zhVal);

      assertCleanEnglish(enStr, `INDEX_MESSAGES.en.${key}`);
      if (!commandOnlyKeys.has(key)) {
        assertNaturalChinese(zhStr, `INDEX_MESSAGES['zh-CN'].${key}`);
      }
    }
  });

  it("renders consistent en and zh-CN output when invoking built CLI entrypoint", () => {
    const scenarios: Array<{ name: string; args: string[]; expectExit: number }> = [
      { name: "unknown command", args: ["definitely-unknown-cmd"], expectExit: 1 },
      { name: "missing --tab", args: ["snap"], expectExit: 1 },
      {
        name: "profile + cdp-url conflict",
        args: ["open", "https://example.com", "--profile", "Work", "--cdp-url", "http://127.0.0.1:9222"],
        expectExit: 1,
      },
      { name: "--jq on non-site", args: ["snap", "--tab", "t1", "--jq", "."], expectExit: 1 },
      { name: "site search missing query", args: ["site", "search"], expectExit: 1 },
      { name: "session unknown subcommand", args: ["session", "bogus"], expectExit: 1 },
    ];

    for (const locale of ["en", "zh-CN"] as Locale[]) {
      for (const s of scenarios) {
        const res = spawnSync(process.execPath, [CLI_DIST, ...s.args], {
          encoding: "utf8",
          env: {
            ...process.env,
            BB_BROWSER_LANG: locale,
            BB_BROWSER_NO_UPDATE_CHECK: "1",
          },
        });
        assert.equal(res.status, s.expectExit, `${s.name} (${locale}): unexpected exit status`);
        const combined = `${res.stdout}\n${res.stderr}`.trim();
        if (locale === "en") {
          assertCleanEnglish(combined, `CLI smoke ${s.name} en`);
        } else {
          assertNaturalChinese(combined, `CLI smoke ${s.name} zh-CN`);
        }
      }
    }
  });
});
