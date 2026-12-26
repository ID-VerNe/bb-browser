import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { resolveSessionName, type Request } from "@bb-browser/shared";
import { parseArgs } from "../parse-args.js";
import { sessionCommand } from "../commands/session.js";
import { tabCommand } from "../commands/tab.js";
import { authCommand } from "../commands/auth.js";

function captureConsole(fn: () => Promise<void>): Promise<{ stdout: string; stderr: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const origLog = console.log;
  const origErr = console.error;
  console.log = (...args: unknown[]) => out.push(args.map(String).join(" "));
  console.error = (...args: unknown[]) => err.push(args.map(String).join(" "));
  return fn()
    .finally(() => {
      console.log = origLog;
      console.error = origErr;
    })
    .then(() => ({ stdout: out.join("\n"), stderr: err.join("\n") }));
}

describe("CLI --session, --isolated-context, and security flag parsing", () => {
  it("parses --session while keeping -s bound to --selector", () => {
    const parsed = parseArgs([
      "node",
      "bb-browser",
      "--session",
      "alpha_1",
      "snap",
      "-s",
      "#main",
      "--tab",
      "abcd",
    ]);
    assert.equal(parsed.command, "snap");
    assert.equal(parsed.flags.session, "alpha_1");
    assert.equal(parsed.flags.selector, "#main");
    assert.equal(parsed.flags.tab, "abcd");

    const inline = parseArgs(["node", "bb-browser", "--session=beta-2", "tab", "list"]);
    assert.equal(inline.flags.session, "beta-2");
    assert.equal(inline.command, "tab");
  });

  it("parses --isolated-context, --allowed-domains, --content-boundaries, and auth flags", () => {
    const tabParsed = parseArgs([
      "node",
      "bb-browser",
      "tab",
      "new",
      "https://example.com",
      "--isolated-context",
      "work",
    ]);
    assert.equal(tabParsed.command, "tab");
    assert.equal(tabParsed.flags.isolatedContext, "work");
    assert.deepEqual(tabParsed.args, ["new", "https://example.com"]);

    const authParsed = parseArgs([
      "node",
      "bb-browser",
      "auth",
      "save",
      "gh",
      "--url",
      "https://github.com/login",
      "--username",
      "octocat",
      "--password",
      "secret",
      "--no-submit",
    ]);
    assert.equal(authParsed.command, "auth");
    assert.equal(authParsed.flags.url, "https://github.com/login");
    assert.equal(authParsed.flags.username, "octocat");
    assert.equal(authParsed.flags.password, "secret");
    assert.equal(authParsed.flags.noSubmit, true);

    const daemonParsed = parseArgs([
      "node",
      "bb-browser",
      "daemon",
      "run",
      "--allowed-domains",
      "example.com,*.example.com",
      "--content-boundaries",
    ]);
    assert.equal(daemonParsed.flags.allowedDomains, "example.com,*.example.com");
    assert.equal(daemonParsed.flags.contentBoundaries, true);
  });

  it("resolves --session over BB_BROWSER_SESSION and rejects invalid names", () => {
    assert.equal(resolveSessionName("cli_sess", { BB_BROWSER_SESSION: "env_sess" }), "cli_sess");
    assert.equal(resolveSessionName(undefined, { BB_BROWSER_SESSION: "env_sess" }), "env_sess");
    assert.equal(resolveSessionName(undefined, {}), undefined);
    assert.throws(() => resolveSessionName("bad/name", {}), /Invalid session name/);
    assert.throws(() => resolveSessionName(undefined, { BB_BROWSER_SESSION: "has space" }), /Invalid session name/);
  });
});

describe("CLI session, tab --isolated-context, and auth commands", () => {
  it("dispatches session list, close, and close-all", async () => {
    const sent: Request[] = [];
    const mockSend = async (req: Request) => {
      sent.push(req);
      if (req.method === "session_list") {
        return {
          result: {
            sessions: [{ name: "alpha", browserContextId: "ctx-1", tabCount: 2, currentTargetId: "t12345678" }],
          },
        };
      }
      return { result: { closedSessions: [req.session ?? "alpha"] } };
    };

    const { stdout: listOut } = await captureConsole(() =>
      sessionCommand(["list"], { ensure: async () => {}, send: mockSend }),
    );
    assert.match(listOut, /alpha/);
    assert.equal(sent[0].method, "session_list");

    await captureConsole(() =>
      sessionCommand(["close", "alpha"], { ensure: async () => {}, send: mockSend }),
    );
    assert.deepEqual(sent[1], { method: "session_close", session: "alpha" });

    await captureConsole(() =>
      sessionCommand(["close-all"], { ensure: async () => {}, send: mockSend }),
    );
    assert.deepEqual(sent[2], { method: "session_close_all" });

    await assert.rejects(
      sessionCommand(["close", "../bad"], { ensure: async () => {}, send: mockSend }),
      /Invalid session name/,
    );
  });

  it("forwards isolatedContext on tab new --isolated-context", async () => {
    const sent: Request[] = [];
    await captureConsole(() =>
      tabCommand(["new", "https://example.com"], {
        isolatedContext: "iso-1",
        ensure: async () => {},
        send: async (req) => {
          sent.push(req);
          return { result: { url: "https://example.com", tab: "1234" } };
        },
      }),
    );
    assert.equal(sent[0].method, "tab_new");
    assert.equal(sent[0].isolatedContext, "iso-1");
    assert.equal(sent[0].session, "iso-1");
  });

  it("handles auth save, list, delete, and login without ever printing plaintext password", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "bb-cli-auth-"));
    const secret = "NeverPrintThisPassword!99";
    try {
      const vaultOptions = {
        vaultDir: dir,
        env: { BB_AUTH_VAULT_KEY: "cli-test-key" },
        disableKeychain: true,
      };

      const saveRes = await captureConsole(() =>
        authCommand(["save", "demo"], {
          url: "https://example.com/login",
          username: "alice",
          password: secret,
          json: true,
          vaultOptions,
        }),
      );
      assert.equal(saveRes.stdout.includes(secret), false);
      assert.match(saveRes.stdout, /"profile": "demo"/);

      const listRes = await captureConsole(() =>
        authCommand(["list"], { json: true, vaultOptions }),
      );
      assert.equal(listRes.stdout.includes(secret), false);
      assert.match(listRes.stdout, /"name": "demo"/);

      // auth login sends command to daemon and requires --tab
      await assert.rejects(
        authCommand(["login", "demo"], { vaultOptions }),
        /Missing --tab/,
      );

      const sent: Request[] = [];
      const loginRes = await captureConsole(() =>
        authCommand(["login", "demo"], {
          tabId: "t1",
          noSubmit: true,
          ensure: async () => {},
          send: async (req) => {
            sent.push(req);
            return {
              result: {
                authResult: { profile: "demo", origin: "https://example.com", submitted: false },
              },
            };
          },
        }),
      );
      assert.deepEqual(sent[0], {
        method: "auth",
        action: "login",
        profile: "demo",
        tabId: "t1",
        noSubmit: true,
      });
      assert.equal(loginRes.stdout.includes(secret), false);

      const delRes = await captureConsole(() =>
        authCommand(["delete", "demo"], { vaultOptions }),
      );
      assert.match(delRes.stdout, /demo/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
