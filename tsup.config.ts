import { copyFileSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { defineConfig } from "tsup";

const packageJson = JSON.parse(
  readFileSync(new URL("./package.json", import.meta.url), "utf8"),
) as { version: string };

const cliRequire = createRequire(new URL("./packages/cli/package.json", import.meta.url));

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
    js: "#!/usr/bin/env node",
  },
  define: {
    __BB_BROWSER_VERSION__: JSON.stringify(packageJson.version),
  },
  // 全部 bundle 进去（npx 可用），只保留 ws（CommonJS 动态 require）与 node:sqlite（Node 22.5+ 内置，低版本走 sql.js 回退）
  noExternal: [/^(?!ws$|node:sqlite$).*/],
  external: ["ws", "node:sqlite"],
  async onSuccess() {
    const wasmSrc = cliRequire.resolve("sql.js/dist/sql-wasm-browser.wasm");
    copyFileSync(wasmSrc, join("dist", "sql-wasm-browser.wasm"));
  },
});
