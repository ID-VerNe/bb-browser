/**
 * CLI unit-test locale pin (#299 review B1).
 *
 * The historical CLI snapshots assert the Chinese default copy (usage
 * headings, `错误：`/`提示：` prefixes, daemon status lines, ...). The product
 * resolver intentionally honors `LC_ALL`/`LANG`, so an English developer
 * shell (`LANG=en_US.UTF-8`) would otherwise resolve to `en` and make those
 * deterministic assertions fail.
 *
 * The test process is therefore pinned to `zh-CN` unconditionally. Locale
 * resolution itself is still fully covered by `i18n.test.ts` and
 * `config-command.test.ts`, which pass an explicit `env`/`configPath`/locale
 * and are unaffected by this global. English rendering is asserted directly
 * via `getHelpText("en")`, `renderCliFailureLines(..., "en")`, etc.
 *
 * This module is preloaded through Node's `--import` (see
 * `packages/cli/package.json` `test`/`test:unit`).
 */
process.env.BB_BROWSER_LANG = "zh-CN";
