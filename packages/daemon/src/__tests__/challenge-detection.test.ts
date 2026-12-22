import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { CdpConnection } from "../cdp-connection.js";
import {
  COLLECT_CHALLENGE_SIGNALS_SCRIPT,
  classifyChallengePage,
  collectChallengeSignals,
  detectChallengeWarning,
  type ChallengeSignals,
} from "../challenge-detection.js";

function signals(partial: Partial<ChallengeSignals>): ChallengeSignals {
  return { title: "", bodyText: "", domMarkers: [], ...partial };
}

function fakeCdp(evaluate: (...args: unknown[]) => Promise<unknown>): CdpConnection {
  return { evaluate } as unknown as CdpConnection;
}

describe("classifyChallengePage", () => {
  it("detects the Chinese Cloudflare interstitial seen on semanticscholar", () => {
    const warning = classifyChallengePage(signals({
      title: "请稍候…",
      bodyText:
        "我们需要确认您是人类\n在继续操作之前，请完成安全检查。此步骤将验证您不是机器人，这有助于保护您的账户并阻止垃圾邮件。",
      domMarkers: ["#cf-chl"],
    }));
    assert.match(String(warning), /人机验证\/风控插屏/);
    assert.match(String(warning), /页面文本匹配/);
    assert.match(String(warning), /--json|官方 API/);
  });

  it("detects the English Cloudflare title and 3x3 image prompt", () => {
    const warning = classifyChallengePage(signals({
      title: "Just a moment...",
      bodyText: "Let's confirm you are human\nChoose all the clocks",
    }));
    assert.match(String(warning), /title 匹配/);
  });

  it("detects a short Turnstile verification page without legacy CF ids", () => {
    const warning = classifyChallengePage(signals({
      title: "Verify you are human",
      bodyText: "Please complete the security check to continue.",
      domMarkers: [],
    }));
    assert.ok(warning);
  });

  it("detects interstitial DOM ids combined with a generic security-check title", () => {
    const warning = classifyChallengePage(signals({
      title: "Security check",
      bodyText: "Please wait",
      domMarkers: ["#challenge-form"],
    }));
    assert.match(String(warning), /DOM 特征/);
  });

  it("does not flag a normal page that merely quotes a challenge phrase in a long article", () => {
    const article = "Some tutorial text. " + "x".repeat(1500) + " Let's confirm you are human is an example phrase.";
    assert.equal(classifyChallengePage(signals({ title: "How CAPTCHAs work", bodyText: article })), undefined);
  });

  it("does not flag an ordinary page with a friendly title and no markers", () => {
    assert.equal(classifyChallengePage(signals({
      title: "Semantic Scholar",
      bodyText: "Search 200M papers across all fields of science.",
    })), undefined);
  });

  it("ignores missing signals", () => {
    assert.equal(classifyChallengePage(undefined), undefined);
  });
});

describe("collectChallengeSignals", () => {
  it("normalizes probe output and passes the read-only script", async () => {
    let seenScript = "";
    const cdp = fakeCdp(async (_targetId, script) => {
      seenScript = String(script);
      return {
        title: "Just a moment...",
        bodyText: "确认您是人类",
        domMarkers: ["#cf-chl", 42],
      };
    });
    const collected = await collectChallengeSignals(cdp, "target-1");
    assert.equal(seenScript, COLLECT_CHALLENGE_SIGNALS_SCRIPT);
    assert.deepEqual(collected, {
      title: "Just a moment...",
      bodyText: "确认您是人类",
      domMarkers: ["#cf-chl"],
    });
  });

  it("returns undefined when evaluation throws or returns a non-object", async () => {
    const throwing = fakeCdp(async () => { throw new Error("Execution context was destroyed"); });
    assert.equal(await collectChallengeSignals(throwing, "t"), undefined);
    const nonObject = fakeCdp(async () => "nope");
    assert.equal(await collectChallengeSignals(nonObject, "t"), undefined);
  });
});

describe("detectChallengeWarning", () => {
  it("returns a warning for a challenge page and undefined for a normal page", async () => {
    const challenged = fakeCdp(async () => ({
      title: "Just a moment...",
      bodyText: "",
      domMarkers: [],
    }));
    assert.match(String(await detectChallengeWarning(challenged, "t")), /人机验证/);

    const normal = fakeCdp(async () => ({
      title: "Example Domain",
      bodyText: "Example Domain This domain is for use in illustrative examples.",
      domMarkers: [],
    }));
    assert.equal(await detectChallengeWarning(normal, "t"), undefined);
  });
});
