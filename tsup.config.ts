import { readFileSync } from "node:fs";
import { defineConfig } from "tsup";

const packageJson = JSON.parse(
  readFileSync(new URL("./package.json", import.meta.url), "utf8"),
) as { version: string; engines?: { node?: string } };

const minNodeVersion =
  packageJson.engines?.node?.match(/(\d+\.\d+\.\d+)/)?.[1] ?? "22.13.0";

export default defineConfig({
  entry: {
    cli: "packages/cli/src/index.ts",
    daemon: "packages/daemon/src/index.ts",
  },
  format: ["esm"],
  dts: false,
  clean: true,
  sourcemap: true,
  target: "node18",
  splitting: true,  // 共享代码会被提取到 chunk
  outDir: "dist",
  banner: {
    js: "#!/usr/bin/env node\nimport { createRequire as __bbCreateRequire } from 'node:module';\nconst require = __bbCreateRequire(import.meta.url);",
  },
  define: {
    __BB_BROWSER_VERSION__: JSON.stringify(packageJson.version),
    __BB_BROWSER_MIN_NODE_VERSION__: JSON.stringify(minNodeVersion),
  },
  // 全部 bundle 进去（npx 可用），只保留 ws（CommonJS 动态 require）
  noExternal: [/^(?!ws$).*/],
  external: ["ws"],
});
