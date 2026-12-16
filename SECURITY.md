# Security Policy

## Reporting a vulnerability

Please **do not** open a public issue for a security problem.

- Preferred: open a draft advisory via GitHub's private vulnerability reporting on
  this repository (Security → Advisories → New draft advisory).
- If that is unavailable, email the maintainer listed in `package.json` and
  include `SECURITY` in the subject.

Expect an acknowledgement within 72 hours. We will confirm the report, agree on a
fix window and a disclosure date, and credit you in the release notes unless you
ask otherwise.

## Supported versions

Only the latest published minor version receives security fixes.

## Threat model

`bb-browser` runs a daemon that drives a real Chrome instance. It has two ways in:

| Path | Trust level | Notes |
|---|---|---|
| Local HTTP (`127.0.0.1:19824`) | trusted | Bearer token is auto-generated per daemon start unless `--token` is passed. Requests carrying a non-loopback `Origin` header are rejected. |
| Pinix Hub provider stream (`--hub`) | **untrusted** | The Hub does not authenticate callers on behalf of the clip: per `pinix/docs/protocol.md` §3.2 the clip token is forwarded verbatim and must be verified by the provider. |

Consequences, by design:

- A remote (Hub) caller only gets an **allowlist** of commands: navigation,
  observation that does not run attacker-supplied code, interaction, tab/frame/
  dialog, site adapters and the stream commands. Everything else is refused,
  including `eval`, `cookies`, `source`, `network`, `trace`, `console`, `errors`,
  `upload` and `download`, because they read or write local state and files.
  The list lives in `packages/daemon/src/security.ts`; a test fails if a new
  command is not classified, so nothing becomes remotely reachable by accident.
  `BB_ALLOW_SENSITIVE_REMOTE=1` restores the full command surface.
- A remote caller may only navigate to `http:`, `https:` and `about:blank`.
  `javascript:`, `data:`, `vbscript:`, `view-source:`, `blob:`, `chrome:`,
  `devtools:` and friends are always refused; `file:` is refused remotely and
  allowed for the local CLI only.
- Remote navigations to loopback and private networks (`localhost`, `*.localhost`,
  `127.0.0.0/8`, `0.0.0.0`, `10/8`, `172.16/12`, `192.168/16`, `169.254/16`,
  `100.64/10`, `::1`, `fc00::/7`, `fe80::/10`, and IPv4-mapped forms such as
  `::ffff:127.0.0.1`) are refused, because `open http://127.0.0.1:…` followed by
  `snap` reads any local service. `BB_ALLOW_PRIVATE_NETWORK_REMOTE=1` opts back in.
  Hostnames are resolved and re-checked, so a name pointing at a private address
  is caught as well.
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
  `npm install -g` fetches `dist-tags.latest` from the npm registry once a day
  and, when newer, runs `npm install -g --prefix <same global prefix>
  @id-verne/bb-browser@<version>` in the background (only for a real
  npm-global layout; symlinked/source/pnpm installs are skipped). Anyone who
  can publish to the npm package or tamper with the registry response controls
  the code that gets installed. Disable it with `--no-auto-update`,
  `BB_BROWSER_NO_AUTO_UPDATE=1`, or by using a source/linked install. CI
  environments disable it automatically.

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
