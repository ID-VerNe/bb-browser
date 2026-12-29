/**
 * DaemonStartupState (#295): phase transitions, error retention, ready
 * clearing the error, and phase-entered timestamp reset semantics.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { DaemonStartupState } from "../startup-state.js";

describe("DaemonStartupState", () => {
  it("starts empty with the given log file until a phase is set", () => {
    const s = new DaemonStartupState("/tmp/daemon.log", () => 1000);
    assert.equal(s.snapshot.phase, null);
    assert.equal(s.snapshot.logFile, "/tmp/daemon.log");
    assert.equal(s.snapshot.lastError, null);
    assert.equal(s.snapshot.phaseEnteredAt, null);

    s.setPhase("downloading");
    assert.equal(s.snapshot.phase, "downloading");
    assert.equal(s.snapshot.phaseEnteredAt, 1000);
  });

  it("advances phases and records the entry time only on change", () => {
    let now = 1000;
    const s = new DaemonStartupState("/tmp/d.log", () => now);

    s.setPhase("launching");
    assert.equal(s.snapshot.phase, "launching");
    assert.equal(s.snapshot.phaseEnteredAt, 1000);

    now = 2500;
    s.setPhase("launching"); // same phase: timestamp must not reset
    assert.equal(s.snapshot.phaseEnteredAt, 1000);

    now = 3000;
    s.setPhase("connecting");
    assert.equal(s.snapshot.phaseEnteredAt, 3000);
  });

  it("keeps a non-fatal error on a connecting retry but clears it on ready", () => {
    const s = new DaemonStartupState("/tmp/d.log", () => 1);
    s.setPhase("connecting", "first attempt failed");
    assert.equal(s.snapshot.lastError, "first attempt failed");

    // A repeated same-phase update replaces the error.
    s.setPhase("connecting", "second attempt failed");
    assert.equal(s.snapshot.lastError, "second attempt failed");

    s.markReady();
    assert.equal(s.snapshot.phase, "ready");
    assert.equal(s.snapshot.lastError, null);
  });

  it("records a terminal failure with an Error message", () => {
    const s = new DaemonStartupState("/tmp/d.log", () => 1);
    s.fail(new Error("chrome missing"));
    assert.equal(s.snapshot.phase, "failed");
    assert.equal(s.snapshot.lastError, "chrome missing");
  });

  it("coerces non-Error failures to a string", () => {
    const s = new DaemonStartupState("/tmp/d.log", () => 1);
    s.fail("plain string failure");
    assert.equal(s.snapshot.lastError, "plain string failure");
  });
});
