import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { resolveDaemonCli } from "../commands/daemon.js";

describe("resolveDaemonCli", () => {
  it("maps lifecycle subcommands", () => {
    assert.deepEqual(resolveDaemonCli(["status"]), { kind: "status" });
    assert.deepEqual(resolveDaemonCli(["stop"]), { kind: "stop" });
    assert.deepEqual(resolveDaemonCli(["shutdown"]), { kind: "stop" });
    assert.deepEqual(resolveDaemonCli(["start"]), { kind: "start" });
  });

  it("keeps bare daemon as foreground run with no forwarded args", () => {
    assert.deepEqual(resolveDaemonCli([]), { kind: "run", args: [] });
  });

  it("strips --foreground and runs with the remaining daemon options", () => {
    assert.deepEqual(
      resolveDaemonCli(["--foreground", "--host", "127.0.0.1", "--port", "19824"]),
      { kind: "run", args: ["--host", "127.0.0.1", "--port", "19824"] },
    );
    assert.deepEqual(
      resolveDaemonCli(["--host", "0.0.0.0", "--foreground"]),
      { kind: "run", args: ["--host", "0.0.0.0"] },
    );
    assert.deepEqual(resolveDaemonCli(["--foreground"]), { kind: "run", args: [] });
  });

  it("supports `daemon run` as the foreground alias", () => {
    assert.deepEqual(
      resolveDaemonCli(["run", "--cdp-port", "19222"]),
      { kind: "run", args: ["--cdp-port", "19222"] },
    );
    assert.deepEqual(resolveDaemonCli(["run"]), { kind: "run", args: [] });
  });

  it("forwards daemon options when no subcommand is given", () => {
    assert.deepEqual(
      resolveDaemonCli(["--host", "127.0.0.1"]),
      { kind: "run", args: ["--host", "127.0.0.1"] },
    );
  });
});
