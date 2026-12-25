import { copyFileSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { defineConfig } from "tsup";

const packageJson = JSON.parse(
  readFileSync(new URL("../../package.json", import.meta.url), "utf8"),
) as { version: string };

const req = createRequire(import.meta.url);

export default defineConfig({
  entry: ["src/index.ts"],
  format: ["esm"],
  dts: true,
  clean: true,
  sourcemap: true,
  target: "node18",
  banner: {
    js: "#!/usr/bin/env node",
  },
  define: {
    __BB_BROWSER_VERSION__: JSON.stringify(packageJson.version),
  },
  // ws 使用 Node.js 内置模块，node:sqlite 为 Node 22.5+ 内置（低版本走 sql.js 回退）
  external: ["ws", "node:sqlite"],
  noExternal: [],
  async onSuccess() {
    const wasmSrc = req.resolve("sql.js/dist/sql-wasm-browser.wasm");
    copyFileSync(wasmSrc, join("dist", "sql-wasm-browser.wasm"));
  },
});

