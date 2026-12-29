/**
 * Bounded daemon log handling (#295): redaction, single-file rotation and
 * tail/error extraction. All filesystem access uses a throwaway temp dir.
 */

import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  closeSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  DAEMON_LOG_MAX_BYTES,
  openDaemonLogFd,
  readDaemonLogTail,
  readRecentDaemonErrors,
  redactLogLine,
  redactLogText,
  rotateDaemonLog,
} from "../daemon-log.js";

const tmpDir = path.join(os.tmpdir(), `bb-daemon-log-test-${process.pid}-${Date.now()}`);
mkdirSync(tmpDir, { recursive: true });

afterEach(() => {
  // Each test uses a unique file; remove the whole dir at the end is enough,
  // but keep it tidy per case.
  try {
    rmSync(tmpDir, { recursive: true, force: true });
    mkdirSync(tmpDir, { recursive: true });
  } catch {}
});

function logFile(name: string): string {
  return path.join(tmpDir, name);
}

describe("redaction", () => {
  it("masks bearer tokens and credential-like key=value pairs", () => {
    const line =
      "Authorization: Bearer abcdef1234567890ABCDEF and token=supersecret123";
    const out = redactLogLine(line);
    assert.doesNotMatch(out, /abcdef1234567890ABCDEF/);
    assert.doesNotMatch(out, /supersecret123/);
    assert.match(out, /Bearer <redacted>/);
    assert.match(out, /token=<redacted>/);
  });

  it("redacts across multiple lines and keeps unrelated text", () => {
    const text = "startup ok\npassword=hunter2\nready";
    const out = redactLogText(text);
    assert.doesNotMatch(out, /hunter2/);
    assert.match(out, /startup ok/);
    assert.match(out, /ready/);
  });
});

describe("rotation and fd", () => {
  it("rotates an oversize log to a single .1 file and truncates the active one", () => {
    const file = logFile("daemon.log");
    writeFileSync(file, "x".repeat(DAEMON_LOG_MAX_BYTES + 10), "utf8");
    rotateDaemonLog(file, DAEMON_LOG_MAX_BYTES);
    assert.ok(existsSync(`${file}.1`), "previous log becomes daemon.log.1");
    assert.ok(!existsSync(file), "active file is renamed away");

    // A second rotation overwrites the old .1 rather than accumulating.
    writeFileSync(file, "y".repeat(DAEMON_LOG_MAX_BYTES + 1), "utf8");
    rotateDaemonLog(file, DAEMON_LOG_MAX_BYTES);
    const rotated = readFileSync(`${file}.1`, "utf8");
    assert.match(rotated, /^y+/);
  });

  it("does not rotate a small log", () => {
    const file = logFile("small.log");
    writeFileSync(file, "short\n");
    rotateDaemonLog(file, DAEMON_LOG_MAX_BYTES);
    assert.ok(existsSync(file));
    assert.ok(!existsSync(`${file}.1`));
  });

  it("opens a writable 0600 fd and returns null for an unwritable path", () => {
    const file = logFile("fd.log");
    const fd = openDaemonLogFd(file);
    assert.ok(typeof fd === "number");
    assert.ok(existsSync(file));
    // Parent closes its copy; the child inherits its own duplicate.
    closeSync(fd);

    // mkdir recursive actually creates missing dirs, so force failure by
    // pointing the log path at a parent that is a regular file.
    const blocker = logFile("blocker");
    writeFileSync(blocker, "i am a file");
    const fd2 = openDaemonLogFd(path.join(blocker, "daemon.log"));
    assert.equal(fd2, null);
  });
});

describe("tail and recent errors", () => {
  it("returns the last non-empty lines, redacted, capped by chars", () => {
    const file = logFile("tail.log");
    const lines = Array.from({ length: 50 }, (_, i) => `line ${i}`);
    lines.push("token=keepme-out");
    writeFileSync(file, lines.join("\n"));
    const tail = readDaemonLogTail(file, { maxLines: 5, maxChars: 10_000 });
    assert.equal(tail.length, 5);
    assert.match(tail[tail.length - 1], /token=<redacted>/);
    assert.doesNotMatch(tail.join("\n"), /keepme-out/);
  });

  it("falls back to the tail when no error keyword matches", () => {
    const file = logFile("plain.log");
    writeFileSync(file, "all good\nnothing wrong");
    const errors = readRecentDaemonErrors(file);
    assert.deepEqual(errors, ["all good", "nothing wrong"]);
  });

  it("prefers error-like lines", () => {
    const file = logFile("err.log");
    writeFileSync(
      file,
      [
        "booting",
        "ERROR: cannot connect to CDP",
        "heartbeat",
        "fatal: ECONNREFUSED",
      ].join("\n"),
    );
    const errors = readRecentDaemonErrors(file);
    assert.ok(errors.some((l) => /cannot connect/i.test(l)));
    assert.ok(errors.some((l) => /ECONNREFUSED/i.test(l)));
    assert.ok(!errors.includes("heartbeat"));
  });

  it("returns [] for a missing log", () => {
    assert.deepEqual(readDaemonLogTail(logFile("nope.log")), []);
    assert.deepEqual(readRecentDaemonErrors(logFile("nope.log")), []);
  });
});
