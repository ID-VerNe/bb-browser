/**
 * #299 — tokenized, order-independent site search.
 *
 * Covers the shared `matchSiteSearch` matcher (name/description/domain and
 * argument keys/descriptions) and the CLI joining of multiple positional
 * query words (`site search reddit user`).
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { matchSiteSearch, type SiteMeta } from "@bb-browser/shared";
import { siteCommand } from "../commands/site.js";

function site(partial: Partial<SiteMeta> & Pick<SiteMeta, "name" | "domain">): SiteMeta {
  return {
    description: "",
    args: {},
    filePath: `/tmp/${partial.name}.js`,
    source: "local",
    ...partial,
  } as SiteMeta;
}

const redditUser = site({
  name: "reddit/user",
  description: "Fetch a Reddit user's posts and profile",
  domain: "www.reddit.com",
  args: {
    user: { description: "Reddit username" },
    sort: { description: "Sort order: hot, new, top" },
  },
});

const redditThread = site({
  name: "reddit/thread",
  description: "Read a Reddit thread and comments",
  domain: "www.reddit.com",
  args: { url: { description: "Thread URL" } },
});

const twitterUser = site({
  name: "twitter/user",
  description: "Fetch a X/Twitter user timeline",
  domain: "x.com",
  args: { handle: { description: "Twitter handle" } },
});

describe("matchSiteSearch", () => {
  it("matches a single token across name/description/domain", () => {
    assert.equal(matchSiteSearch(redditUser, "reddit"), true);
    assert.equal(matchSiteSearch(redditUser, "POSTS"), true);
    assert.equal(matchSiteSearch(redditUser, "www.reddit.com"), true);
    assert.equal(matchSiteSearch(redditUser, "twitter"), false);
  });

  it("requires every whitespace token, regardless of order", () => {
    assert.equal(matchSiteSearch(redditUser, "reddit user"), true);
    assert.equal(matchSiteSearch(redditUser, "user reddit"), true);
    assert.equal(matchSiteSearch(redditUser, "reddit profile"), true);
    // A token absent from every searched field fails.
    assert.equal(matchSiteSearch(redditUser, "reddit nonexistent"), false);
    assert.equal(matchSiteSearch(redditThread, "reddit user"), false);
  });

  it("matches argument keys and descriptions", () => {
    assert.equal(matchSiteSearch(redditUser, "sort"), true);
    assert.equal(matchSiteSearch(redditUser, "order"), true);
    assert.equal(matchSiteSearch(twitterUser, "handle"), true);
    assert.equal(matchSiteSearch(twitterUser, "timeline"), true);
  });

  it("is case-insensitive and tolerates extra whitespace", () => {
    assert.equal(matchSiteSearch(redditUser, "  REDDIT   USER  "), true);
    assert.equal(matchSiteSearch(redditUser, "Reddit User"), true);
  });

  it("matches every site for an empty query", () => {
    assert.equal(matchSiteSearch(redditUser, ""), true);
    assert.equal(matchSiteSearch(redditUser, "   "), true);
  });

  it("does not match a token split across fields as one substring", () => {
    // "reddituser" is not contiguous in any single field.
    assert.equal(matchSiteSearch(redditUser, "reddituser"), false);
  });
});

describe("CLI site search multi-word query", () => {
  async function runSearch(words: string[]) {
    const logs: string[] = [];
    const origLog = console.log;
    console.log = (...parts: unknown[]) => logs.push(parts.map(String).join(" "));
    try {
      await siteCommand(["search", ...words], {
        json: true,
        loadSites: async () => [redditUser, redditThread, twitterUser],
      });
    } finally {
      console.log = origLog;
    }
    return JSON.parse(logs.join("\n")) as Array<{ name: string }>;
  }

  it("joins all positional words and applies tokenized AND matching", async () => {
    const hits = await runSearch(["reddit", "user"]);
    assert.deepEqual(hits.map((s) => s.name), ["reddit/user"]);

    // Word order does not matter.
    const reversed = await runSearch(["user", "reddit"]);
    assert.deepEqual(reversed.map((s) => s.name), ["reddit/user"]);

    // A single word still works and returns both reddit adapters.
    const one = await runSearch(["reddit"]);
    assert.deepEqual(
      one.map((s) => s.name).sort(),
      ["reddit/thread", "reddit/user"],
    );
  });

  it("returns an empty list (JSON []) when no site matches all tokens", async () => {
    const hits = await runSearch(["twitter", "reddit"]);
    assert.deepEqual(hits, []);
  });
});
