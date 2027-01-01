# Security Policy

## Reporting a vulnerability

Please **do not** open a public issue for a security problem.

- Preferred (and only contact channel currently configured): open a draft advisory
  via GitHub's private vulnerability reporting on this repository
  (Security → Advisories → New draft advisory).
- `package.json` does not list a maintainer email address (`"author": ""`), so do
  not expect an email contact to be answered.

Expect an acknowledgement within 72 hours. We will confirm the report, agree on a
fix window and a disclosure date, and credit you in the release notes unless you
ask otherwise.

## Supported versions

Only the latest published version receives security fixes. This fork uses
date-stamped versions (`YYYY.MMDD.HHmmss`, e.g. `2026.1202.102454`) published
to npm as `@id-verne/bb-browser` by `.github/workflows/publish.yml` instead of
semver-by-intent; there is no separate "minor version" line.

## Threat model

`bb-browser` runs a daemon that drives a real Chrome instance. It has two ways in:

| Path | Trust level | Notes |
|---|---|---|
| Local HTTP (`127.0.0.1:19824`) | trusted | Bearer token is auto-generated per daemon start (`randomBytes(16).toString("hex")`) unless `--token` is passed; requests with a missing or wrong token get HTTP 401. Requests carrying a non-loopback `Origin` header are rejected with HTTP 403 (`packages/daemon/src/http-server.ts`). `POST /command` is capped at 1 MiB (`MAX_COMMAND_BODY_BYTES`) and must be a JSON object. |
| Pinix Hub provider stream (`--hub`) | **untrusted** | The Hub does not authenticate callers on behalf of the clip: per `pinix/docs/protocol.md` §3.2 the clip token is forwarded verbatim and must be verified by the provider (`packages/daemon/src/security.ts`). |

Consequences, by design:

- A remote (Hub) caller only gets an **allowlist** of commands: navigation,
  observation that does not run attacker-supplied code, interaction, tab/session/frame/
  dialog, site adapters and the stream commands. Everything else is refused,
  including `eval`, `cookies`, `source`, `network`, `trace`, `console`, `errors`,
  `upload`, `download`, `clipboard`, `auth` and `record`, because they read or
  write local state, credentials, clipboard, or files.
  The list lives in `packages/daemon/src/security.ts`; a test fails if a new
  command is not classified, so nothing becomes remotely reachable by accident.
  `BB_ALLOW_SENSITIVE_REMOTE=1` restores the full command surface.
- A remote caller may only navigate to `http:`, `https:` and `about:blank`.
  `javascript:`, `data:`, `vbscript:`, `view-source:`, `blob:`, `chrome:`,
  `devtools:` and friends are always refused; `file:` is refused remotely and
  allowed for the local CLI only.
- Remote navigations to loopback and private networks (`localhost`, `*.localhost`,
  `0.0.0.0/8`, `127.0.0.0/8`, `10/8`, `172.16/12`, `192.168/16`, `169.254/16`,
  `100.64/10`, `::`, `::1`, `fc00::/7`, `fe80::/10`, and IPv4-mapped forms such as
  `::ffff:127.0.0.1`, with trailing dots stripped) are refused, because
  `open http://127.0.0.1:…` followed by `snap` reads any local service.
  `BB_ALLOW_PRIVATE_NETWORK_REMOTE=1` opts back in. Hostnames are resolved and
  re-checked, so a name pointing at a private address is caught as well.
  (Note: `site_list`, `site_info`, `site_search` and `site_run` are classified as
  remote-allowed in `security.ts`, though `hub-bridge.ts` currently registers only
  non-site commands on the `browser` clip.)
- If `BB_CLIP_TOKEN` (or `PINIX_CLIP_TOKEN`) is set, the clip registers with
  `tokenProtected: true`, and each remote invoke must carry a matching token
  (constant-time comparison). The clip data read/write path is **not** covered:
  `pinix.v2.DataCommand` in the 0.2.0 upstream protocol (`@pinixai/hub-client`
  generated `hub_pb.ts`, message `file_pinix_v2_hub` 55) has no `clip_token`
  field, so the token cannot be verified on the wire there. When a token is
  configured, incoming data commands are refused up front with a diagnosable
  error explaining the missing protocol field; unset the token to run data I/O
  without a gate, or wait for the upstream protocol to add `clip_token` to
  `DataCommand`. Without a token configured, the command policy above is the
  only gate — set a token if your Hub is reachable by anyone you do not trust.
- `GetClipWeb` (the static Clip Web UI served from `web/`) is **not** behind the
  token: `pinix.v2.GetClipWebCommand` has no `clip_token` field, so there is
  nothing to compare. It only serves the bundled viewer assets, never clip data,
  and every path is confined to `web/`.
- URL checks run on the same normalised form Chrome uses, so schemes hidden
  behind ignored characters (`java\tscript:…`) are caught. A `host:port` pair is
  only read as a host when the token before the colon is not a known scheme —
  otherwise `javascript:0/x` would look like host `javascript` port `0`.
- Clip data paths are validated twice: the clip name must match
  `^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$` (no trailing dot, no Windows device names),
  and every resolved path is checked for lexical and symlink escape out of
  `$PINIX_HOME/data/<clip>`. A data request for a clip this daemon does not serve
  is refused instead of being mapped to a sibling directory.

- **CLI auto-update is an opt-out update channel.** A CLI installed with
  `npm install -g` fetches `dist-tags.latest` from the npm registry once per
  update-check interval — default 6 hours (`DEFAULT_UPDATE_INTERVAL_MS = 6 * 60 * 60 * 1000`
  in `packages/cli/src/settings.ts`; `BB_BROWSER_UPDATE_INTERVAL` > `~/.bb-browser/config.json`
  `updateInterval` > default 6h; range 1m ~ 30d) — and, when newer, runs
  `npm install -g --prefix <same global prefix>
  @id-verne/bb-browser@<version>` in the background (only for a real npm-global
  layout; symlinked/source/pnpm installs are skipped). On success the worker stops
  any running daemon (`packages/cli/src/auto-update.ts` `runAutoUpdateWorker`), and
  a CLI whose build version differs from a running daemon's `/status.version`
  replaces it automatically (`packages/cli/src/daemon-manager.ts`
  `isDaemonVersionMatch` / `warnIfDaemonVersionMismatch`). Anyone who can publish to
  the npm package or tamper with the registry response controls the code that gets
  installed. Disable auto-update with `--no-auto-update`,
  `BB_BROWSER_NO_AUTO_UPDATE=1`, or by using a source/linked install (the
  update check itself still runs). CI environments (where `CI` is set and not
  `false`) disable auto-update automatically (`isAutoUpdateDisabled`). The
  auto-update failure retry cooldown remains 24h (`RETRY_MS` in
  `packages/cli/src/auto-update.ts`).

- **`bb-viewer` native streamer binary download is pinned and opt-out.** On the
  first `stream.start` Hub invoke, if `bb-viewer` is not already installed at
  `~/.bb-browser/bin/bb-viewer` (or `$BB_BROWSER_HOME/bin/bb-viewer`) or on
  `PATH`, the daemon downloads a pinned release from Tencent COS at
  `https://pinix-blobs-1251447449.cos.ap-beijing.myqcloud.com/releases/bb-viewer/<version>/bb-viewer-<platform>`
  (`packages/daemon/src/streamer-manifest.ts`, currently pinned to `2026.0526`
  for `darwin-arm64`, `darwin-x64`, and `linux-amd64`). Downloaded bytes are
  streamed to a unique `0600` temporary file and verified against the bundled
  per-platform SHA-256 checksum manifest (`downloadStreamerBinary` in
  `packages/daemon/src/hub-bridge.ts`) before being renamed into place and
  marked `0755`. Any missing checksum or SHA-256 mismatch fails closed, deletes
  the temporary file, and prevents the binary from being spawned. Disable
  automatic downloads with the daemon `--no-streamer-download` flag or
  `BB_NO_STREAMER_DOWNLOAD=1` (in which case `bb-viewer` must be pre-installed
  locally or on `PATH`). Release maintainers must update the pinned version and
  SHA-256 manifest in `packages/daemon/src/streamer-manifest.ts` whenever
  shipping a new `bb-viewer` binary.

- **Domain allowlist (`--allowed-domains` / `BB_ALLOWED_DOMAINS`).** When
  configured on the daemon (comma-separated exact hostnames/IPs or dot-separated
  subdomain wildcards such as `example.com,*.example.com`; bare `*`, substring
  wildcards, schemes, paths, and ports are rejected at startup), the daemon
  enforces the allowlist on both page navigations and sub-resource fetches for
  **both** local CLI and remote Hub callers (`parseAllowedDomains`,
  `assertDomainAllowed`, `isSubresourceUrlAllowed` in
  `packages/daemon/src/security.ts`). `about:blank` stays permitted for blank-tab
  staging, and inline sub-resource schemes (`data:`, `blob:`, `about:`) remain
  allowed.

- **Untrusted content boundaries (`--content-boundaries` / `BB_CONTENT_BOUNDARIES=1`).**
  When enabled on the daemon, untrusted page output returned by `snap`, `get`,
  and `eval` is wrapped in per-process 128-bit CSPRNG hex nonce markers
  (`<<<BB_BROWSER_UNTRUSTED_CONTENT nonce="..." ...>>>` …
  `<<<END_BB_BROWSER_UNTRUSTED_CONTENT nonce="...">>>`,
  `generateContentBoundaryNonce` / `wrapWithContentBoundary` in
  `packages/daemon/src/security.ts`) so downstream LLM consumers can distinguish
  untrusted web content from trusted instructions.

- **AES-256-GCM encrypted auth vault (`auth` command).** Saved login profiles
  are stored in `$BB_BROWSER_HOME/vault.enc` (or `~/.bb-browser/vault.enc`)
  encrypted with AES-256-GCM using scrypt key derivation and a per-save random
  16-byte salt and 12-byte IV (`packages/shared/src/auth-vault.ts`). Master
  secret resolution priority is: `BB_AUTH_VAULT_KEY` / `BB_BROWSER_VAULT_KEY`
  → OS keychain (macOS Keychain / Linux `secret-tool`, opt-out via
  `BB_AUTH_NO_KEYCHAIN=1`) → local `0600` key file (`$BB_BROWSER_HOME/.vault.key`).
  On POSIX systems, reading or overwriting `vault.enc` or `.vault.key` fails
  closed if group/other permission bits are set (`mode & 0o077 !== 0`). Passwords
  are never returned by `auth list`/`save`/`login`, `auth login` verifies the
  active tab's origin matches the saved profile before filling the form, and
  `auth` is classified in `REMOTE_SENSITIVE_COMMANDS` (refused for Hub callers
  by default).

- **Isolated named sessions (`--session` / `BB_BROWSER_SESSION` / `tab new --isolated-context`).**
  Named sessions (`[a-zA-Z0-9_-]+`, max 64 chars) create separate CDP
  `BrowserContext` instances so cookies, storage, and tabs are partitioned
  between parallel agents (`session list`, `session close`, `session close-all`).

- **State snapshot isolation (`state` command).** Saved browser state snapshots
  (cookies and `localStorage`) are stored under `$BB_BROWSER_HOME/state-snapshots/`
  (default `~/.bb-browser/state-snapshots/`) with `0700` directory and `0600`
  atomic file permissions — outside the Pinix Hub clip data root
  (`$PINIX_HOME/data/browser/`). As defense in depth for any pre-upgrade legacy
  files, `handleDataCommand` (`packages/daemon/src/hub-bridge.ts`) rejects
  `read`, `write`, `list`, `delete`, and `stat` on `state-snapshots` and omits
  it from root `list` responses. `state` is also classified in
  `REMOTE_SENSITIVE_COMMANDS` and refused for Hub callers by default.

- **Artifact output path containment (`trace export`, `record`, `download`).**
  `resolveSafeArtifactPath` (`packages/daemon/src/trace-export.ts`) always
  refuses writes inside `$BB_BROWSER_HOME` (protecting `daemon.json`,
  `vault.enc`, `.vault.key`, and the Chrome profile) and, for remote Hub callers,
  rejects absolute paths and confines writes within
  `$PINIX_HOME/data/browser/<subdir>` via `resolveWithinRootAsync`.

- **Bot-challenge detection is advisory only.** `open`, `goto`, `eval`, `snap` and
  `get` attach a `result.warning` when the page looks like a Cloudflare/Turnstile
  interstitial (`packages/daemon/src/challenge-detection.ts`, read-only CDP probe; it
  never attempts to solve or bypass a challenge and never turns a successful command
  into a failure). In text mode `packages/cli/src/result-warning.ts` prints
  `提示：${warning}` to stderr; under `--json` the warning stays in `result.warning`
  and stderr stays clean.

### Out of scope

- Anything that requires an attacker to already control the local user account.
- Hub-side caller identity — the Hub is a separate project; report those there.
- Chrome's own sandbox escapes.
- **DNS rebinding and proxy redirects.** The host check resolves the target name
  once, then hands the URL to Chrome, which resolves it again; a name that answers
  differently on the second lookup (or a public URL that 302s to `127.0.0.1`)
  gets through. This is best-effort by design — the cheap fix is to point the
  daemon at a resolver that filters private answers, or to leave
  `BB_ALLOW_PRIVATE_NETWORK_REMOTE` unset and treat any remote caller as
  untrusted for LAN access. A resolver failure is treated as "no DNS" rather than
  a rejection, so an air-gapped host does not lose navigation entirely.
- **Anonymous Hub deployments.** A daemon started with `--hub` and no
  `BB_CLIP_TOKEN` still executes the allowlist above for anyone who can reach the
  Hub — it only logs a warning at startup. The allowlist stops `eval` and cookie
  theft, but `open` + `snap` still reads whatever that browser is logged into, so
  treat an untokened Hub as public.
- `resolveWithinRoot` validates then opens the path, so a local attacker who can
  already write inside the data directory could swap a symlink in between. That
  requires local write access, which the first bullet above already excludes.

## Operator hardening checklist

1. Keep the daemon on `127.0.0.1` unless you genuinely need remote access.
2. Always pass `--hub-token` when using `--hub`.
3. Set `BB_CLIP_TOKEN` on any Hub deployment that is reachable from the internet —
   the daemon warns at startup when it is missing.
4. Leave `BB_ALLOW_SENSITIVE_REMOTE` unset unless a trusted agent needs `eval`
   or cookie access over the Hub.
5. Leave `BB_ALLOW_PRIVATE_NETWORK_REMOTE` unset unless the Hub is meant to reach
   your LAN or a local dev server.
6. Set `--allowed-domains` (or `BB_ALLOWED_DOMAINS`) when an agent should only
   interact with a fixed set of origins, and enable `--content-boundaries` (or
   `BB_CONTENT_BOUNDARIES=1`) to wrap untrusted page output for LLM consumers.
7. When using the `auth` vault in headless or CI environments without an OS
   keychain, provide `BB_AUTH_VAULT_KEY` from a secret manager rather than
   relying on the local `.vault.key` file.
