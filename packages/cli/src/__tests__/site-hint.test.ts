import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Request, Response, SiteMeta } from "@bb-browser/shared";
import { findLocalSiteFile, getSiteHintForDomain } from "../commands/site.js";

describe("getSiteHintForDomain", () => {
  it("queries the running daemon cached catalog and avoids scanning local disk", async () => {
    const requests: Request[] = [];
    let localLoaderCalls = 0;

    const hint = await getSiteHintForDomain("https://news.ycombinator.com/newest", {
      queryDaemon: async (req): Promise<Response | null> => {
        requests.push(req);
        if (req.method === "site_list") {
          return {
            result: {
              sites: [
                {
                  name: "hackernews/top",
                  description: "Top stories",
                  domain: "news.ycombinator.com",
                  source: "community",
                },
                {
                  name: "hackernews/new",
                  description: "Newest stories",
                  domain: "news.ycombinator.com",
                  source: "community",
                },
              ],
            } as unknown as Response["result"],
          };
        }
        if (req.method === "site_info" && req.siteName === "hackernews/top") {
          return {
            result: {
              name: "hackernews/top",
              example: "bb-browser site hackernews/top 10",
            } as unknown as Response["result"],
          };
        }
        return null;
      },
      loadLocalSites: async () => {
        localLoaderCalls += 1;
        return [];
      },
    });

    assert.equal(localLoaderCalls, 0);
    assert.deepEqual(
      requests.map((r) => r.method),
      ["site_list", "site_info"],
    );
    assert.equal(
      hint,
      "该网站有 2 个 site adapter 可直接获取数据，无需手动操作浏览器。试试: bb-browser site hackernews/top 10",
    );
  });

  it("returns null without calling site_info or local disk when daemon reports no matching domain", async () => {
    const requests: Request[] = [];
    let localLoaderCalls = 0;

    const hint = await getSiteHintForDomain("https://unmatched.example.org/page", {
      queryDaemon: async (req): Promise<Response | null> => {
        requests.push(req);
        return {
          result: {
            sites: [
              {
                name: "hackernews/top",
                description: "Top stories",
                domain: "news.ycombinator.com",
                source: "community",
              },
            ],
          } as unknown as Response["result"],
        };
      },
      loadLocalSites: async () => {
        localLoaderCalls += 1;
        return [];
      },
    });

    assert.equal(hint, null);
    assert.equal(localLoaderCalls, 0);
    assert.deepEqual(
      requests.map((r) => r.method),
      ["site_list"],
    );
  });

  it("falls back to the shared async loader when daemon is unavailable", async () => {
    let localLoaderCalls = 0;
    const localSites: SiteMeta[] = [
      {
        name: "github/trending",
        description: "Trending repos",
        domain: "github.com",
        args: {},
        example: "bb-browser site github/trending",
        filePath: "/tmp/github/trending.js",
        source: "community",
      },
    ];

    const hint = await getSiteHintForDomain("https://gist.github.com/user", {
      queryDaemon: async () => null,
      loadLocalSites: async () => {
        localLoaderCalls += 1;
        return localSites;
      },
    });

    assert.equal(localLoaderCalls, 1);
    assert.equal(
      hint,
      "该网站有 1 个 site adapter 可直接获取数据，无需手动操作浏览器。试试: bb-browser site github/trending",
    );
  });
});

describe("findLocalSiteFile", () => {
  it("resolves local overrides ahead of community adapters", async () => {
    const root = await mkdtemp(join(tmpdir(), "bb-cli-site-find-"));
    const localDir = join(root, "sites");
    const communityDir = join(root, "bb-sites");
    try {
      const communityFile = join(communityDir, "demo", "cmd.js");
      await mkdir(join(communityDir, "demo"), { recursive: true });
      await writeFile(
        communityFile,
        `/* @meta\n{"name":"demo/cmd","description":"community"}\n*/\nasync function() {}`,
        "utf-8",
      );

      assert.equal(
        await findLocalSiteFile("demo/cmd", { localDir, communityDir }),
        communityFile,
      );

      const localFile = join(localDir, "demo", "cmd.js");
      await mkdir(join(localDir, "demo"), { recursive: true });
      await writeFile(
        localFile,
        `/* @meta\n{"name":"demo/cmd","description":"local"}\n*/\nasync function() {}`,
        "utf-8",
      );

      assert.equal(
        await findLocalSiteFile("demo/cmd", { localDir, communityDir }),
        localFile,
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
