import { defineConfig } from "tsup";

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
  // Keep the workspace build byte-comparable with the shipped one (#56). The
  // root `tsup.config.ts` bundles everything except `ws`; this package used to
  // inherit tsup's default (deps external), which broke in two ways:
  //   - `@pinixai/hub-client` only ships TypeScript (`main: "src/index.ts"`), so
  //     an external import makes Node refuse to load it
  //     (ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING on Node 22+);
  //   - `ws` sits in devDependencies, so it *was* bundled: it is CJS and calls
  //     `require("events")` at runtime, which esbuild's ESM shim rejects.
  // Inlining the hub client and keeping `ws` external avoids both, and matches
  // what `pnpm build:release` produces for npm.
  external: ["ws"],
  noExternal: [/^(?!ws$).*/],
});
