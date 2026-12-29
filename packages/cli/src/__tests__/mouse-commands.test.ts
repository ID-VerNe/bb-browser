/**
 * Pure request-builder coverage for #288 mouse primitives:
 * dblclick / drag / raw mouse. The daemon re-validates the same fields; these
 * tests lock CLI-side argument parsing, @-ref normalization and fast-fail
 * usage errors.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { buildDblclickRequest } from "../commands/dblclick.js";
import { buildDragRequest } from "../commands/drag.js";
import { buildMouseRequest } from "../commands/mouse.js";
import { parseMouseButton } from "../commands/mouse-args.js";
import { createParsedArgs } from "../request-builder-utils.js";

const DEFAULTS = { defaultTabId: "tab-1" } as const;

describe("buildDblclickRequest", () => {
  it("normalizes the @ref and forwards button/force/tab", () => {
    const request = buildDblclickRequest(
      createParsedArgs("dblclick", ["@7"], { button: "right", force: true }),
      DEFAULTS,
    );
    assert.deepEqual(request, {
      method: "dblclick",
      ref: "7",
      force: true,
      button: "right",
      tabId: "tab-1",
    });
  });

  it("omits optional fields when absent", () => {
    const request = buildDblclickRequest(
      createParsedArgs("dblclick", ["3"]),
      DEFAULTS,
    );
    assert.deepEqual(request, {
      method: "dblclick",
      ref: "3",
      tabId: "tab-1",
    });
  });

  it("throws without a ref", () => {
    assert.throws(
      () => buildDblclickRequest(createParsedArgs("dblclick", []), DEFAULTS),
      /缺少 ref/,
    );
  });

  it("rejects an unknown button", () => {
    assert.throws(
      () =>
        buildDblclickRequest(
          createParsedArgs("dblclick", ["1"], { button: "lefty" }),
          DEFAULTS,
        ),
      /无效的鼠标按键/,
    );
  });
});

describe("buildDragRequest", () => {
  it("normalizes both refs and forwards the button", () => {
    const request = buildDragRequest(
      createParsedArgs("drag", ["@1", "@2"], { button: "middle" }),
      DEFAULTS,
    );
    assert.deepEqual(request, {
      method: "drag",
      ref: "1",
      targetRef: "2",
      button: "middle",
      tabId: "tab-1",
    });
  });

  it("requires a target ref", () => {
    assert.throws(
      () => buildDragRequest(createParsedArgs("drag", ["1"]), DEFAULTS),
      /目标/,
    );
  });
});

describe("buildMouseRequest", () => {
  it("builds a move with coordinates", () => {
    const request = buildMouseRequest(
      createParsedArgs("mouse", ["move", "10", "20"]),
      DEFAULTS,
    );
    assert.deepEqual(request, {
      method: "mouse",
      action: "move",
      x: 10,
      y: 20,
      tabId: "tab-1",
    });
  });

  it("allows down/up without coordinates so the daemon reuses the pointer", () => {
    const down = buildMouseRequest(
      createParsedArgs("mouse", ["down"], { button: "right" }),
      DEFAULTS,
    );
    assert.deepEqual(down, {
      method: "mouse",
      action: "down",
      button: "right",
      tabId: "tab-1",
    });

    const up = buildMouseRequest(createParsedArgs("mouse", ["up"]), DEFAULTS);
    assert.deepEqual(up, {
      method: "mouse",
      action: "up",
      tabId: "tab-1",
    });
  });

  it("parses wheel deltas and optional coordinates", () => {
    const request = buildMouseRequest(
      createParsedArgs("mouse", ["wheel", "1", "-2", "50", "60"]),
      DEFAULTS,
    );
    assert.deepEqual(request, {
      method: "mouse",
      action: "wheel",
      deltaX: 1,
      deltaY: -2,
      x: 50,
      y: 60,
      tabId: "tab-1",
    });
  });

  it("rejects move without both coordinates", () => {
    assert.throws(
      () => buildMouseRequest(createParsedArgs("mouse", ["move", "10"]), DEFAULTS),
      /move 需要坐标|成对/,
    );
  });

  it("rejects a lone x/y for down/up", () => {
    assert.throws(
      () => buildMouseRequest(createParsedArgs("mouse", ["down", "10"]), DEFAULTS),
      /成对/,
    );
  });

  it("rejects non-finite coordinates", () => {
    assert.throws(
      () =>
        buildMouseRequest(
          createParsedArgs("mouse", ["move", "abc", "20"]),
          DEFAULTS,
        ),
      /有限数字/,
    );
  });

  it("requires both wheel deltas", () => {
    assert.throws(
      () => buildMouseRequest(createParsedArgs("mouse", ["wheel", "1"]), DEFAULTS),
      /wheel 需要两个滚轮增量/,
    );
  });

  it("rejects an unknown sub-action and a missing action", () => {
    assert.throws(
      () =>
        buildMouseRequest(createParsedArgs("mouse", ["bogus"]), DEFAULTS),
      /未知 mouse 子动作/,
    );
    assert.throws(
      () => buildMouseRequest(createParsedArgs("mouse", []), DEFAULTS),
      /缺少子动作/,
    );
  });

  it("rejects an invalid button", () => {
    assert.throws(
      () =>
        buildMouseRequest(
          createParsedArgs("mouse", ["move", "1", "2"], { button: "nope" }),
          DEFAULTS,
        ),
      /无效的鼠标按键/,
    );
  });
});

describe("parseMouseButton", () => {
  it("accepts the three supported buttons and undefined", () => {
    assert.equal(parseMouseButton(undefined), undefined);
    assert.equal(parseMouseButton("left"), "left");
    assert.equal(parseMouseButton("right"), "right");
    assert.equal(parseMouseButton("middle"), "middle");
    assert.throws(() => parseMouseButton("scroll"), /无效的鼠标按键/);
  });
});
