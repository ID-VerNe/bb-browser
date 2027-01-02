/**
 * Per-command help rendering for `bb-browser <command> --help`.
 *
 * The declarative command data (usage/summary/args/options/notes) and the
 * cross-cutting semantics (`--tab`, `--jq`, passthrough) live in
 * `command-registry.ts`. This module only renders a registry entry; the
 * global HELP_TEXT overview stays in `help-text.ts`.
 *
 * The rendered layout is intentionally unchanged (same section titles,
 * column padding, trailing common options) so existing help snapshots and
 * substring assertions remain valid.
 *
 * #361: the registry keeps a single Chinese source of truth (the parser and
 * Hub JSON schema consume it unchanged). In `en` mode the renderer resolves
 * each user-facing field through the structured {@link COMMAND_HELP_EN}
 * overlay (keyed by the stable ASCII argument/option token and note index),
 * with {@link SHARED_OPTION_EN} for reused options. Fields without an English
 * entry fall back to the Chinese source; the en coverage test fails if any
 * rendered field still contains CJK. `zh-CN` always returns the registry
 * text verbatim.
 */

import { normalizeCommand } from "./command-alias.js";
import {
  COMMAND_REGISTRY,
  CLI_COMMAND_HELP_KEYS,
  COMMON_OPTIONS,
  type CommandHelpEntry,
  type HelpLine,
} from "./command-registry.js";
import { getCliLocale, type Locale } from "./i18n.js";

const SECTION_TITLES: Record<
  Locale,
  { usage: string; args: string; options: string; notes: string; common: string }
> = {
  en: {
    usage: "Usage",
    args: "Arguments",
    options: "Options",
    notes: "Notes",
    common: "Common options",
  },
  "zh-CN": {
    usage: "用法",
    args: "参数",
    options: "选项",
    notes: "说明",
    common: "通用选项",
  },
};

/**
 * English descriptions for options shared by many commands (the registry
 * reuses the same `HelpLine` constants). Command-specific descriptions take
 * precedence via {@link CommandHelpEn.options}.
 */
export const SHARED_OPTION_EN: Record<string, string> = {
  "--json": "Output as JSON",
  "--tab <tabId>": "Short tab ID (printed by open; required)",
  "--wait-for <js>":
    "Wait until a boolean JS expression is true (navigation/render complete)",
  "--wait-network-idle":
    "Wait until no network requests are in flight for 500ms",
  "--timeout <ms>":
    "Total wait timeout; default 5000ms, max 2147483647",
};

interface CommandHelpEn {
  summary?: string;
  /** Keyed by the argument token (first element of the registry tuple). */
  args?: Record<string, string>;
  /** Keyed by the option flag token (first element of the registry tuple). */
  options?: Record<string, string>;
  /** Index-aligned with the registry `notes` array. */
  notes?: readonly string[];
}

export const COMMAND_HELP_EN: Record<string, CommandHelpEn> = {
  open: {
    summary:
      "Open a URL. If --tab is omitted and no URL is given, create an about:blank tab; the printed tab short ID is used by later commands.",
    args: {
      url: "URL to open (http/https/about:blank, etc.; when --tab is omitted it may be omitted to create a blank page)",
    },
    options: {
      "--tab <tabId>": "Open in an existing tab (do not create a new one)",
    },
    notes: [
      "A wait timeout only means the page condition was not met within the time limit: the new tab is already created and retained and is not closed automatically.",
      "Error output carries the tab ID: error.tab (and error.tabId when it differs from the full target id) in JSON, or a `tab: <id>` line in text mode.",
      "You can keep waiting/checking with that ID, or close the tab with `bb-browser close --tab <id>`.",
    ],
  },
  batch: {
    summary:
      "Run multiple commands sequentially in a single CLI call and a single daemon POST /batch request; the tab ID returned by open is automatically passed to later steps that omit --tab.",
    args: {
      "commands...":
        "List of command strings to run in order (omitted when using --stdin)",
    },
    options: {
      "--stdin":
        "Read commands from stdin (supports JSONL request objects/argument arrays or one command per line)",
      "--continue-on-error":
        "Continue with subsequent steps after a failure (default: stop at the first error)",
      "--timeout <ms>": "Total timeout for the whole batch, in milliseconds",
      "--tab <tabId>":
        "Default tab short ID for steps that do not explicitly set --tab",
    },
  },
  goto: {
    summary: "Navigate the current tab to a new URL while preserving tab context.",
    args: { url: "Target URL" },
  },
  snap: {
    summary:
      "Get the page accessibility tree snapshot and return refs for interactive elements (alias: snapshot).",
    options: {
      "-i, --interactive": "Output interactive elements only",
      "-c, --compact": "Remove empty structural nodes",
      "-d, --depth <n>": "Limit tree depth",
      "-s, --selector <sel>": "Restrict to a CSS selector scope",
      "--diff":
        "Compare against the latest compatible snapshot of this tab and output only added/removed/changed lines",
    },
  },
  click: {
    summary:
      "Click the element matching a snapshot ref; when the click triggers navigation, wait for the new document to finish rendering.",
    args: { ref: "Element ref in the snapshot (e.g. @3)" },
    options: {
      "--force":
        "Skip actionability checks such as visibility, disabled state, and occlusion",
    },
  },
  dblclick: {
    summary:
      "Double-click the element matching a snapshot ref (default left button; clickCount 1→2); when navigation is triggered, wait for the new document to render.",
    args: { ref: "Element ref in the snapshot (e.g. @3)" },
    options: {
      "--button <button>":
        "Mouse button: left (default), right, middle",
      "--force":
        "Skip actionability checks such as visibility, disabled state, and occlusion",
    },
  },
  drag: {
    summary:
      "Press at the source element, interpolate movement to the target, and release; used for HTML5 drag-and-drop, sliders, canvas gestures, and similar interactions.",
    args: {
      sourceRef: "Ref of the drag start element",
      targetRef: "Ref of the drag end element",
    },
    options: {
      "--button <button>": "Mouse button: left (default), right, middle",
    },
  },
  mouse: {
    summary:
      "Raw mouse input: move, press, release, or wheel; when coordinates are omitted the previous pointer position is reused.",
    args: {
      action: "Sub-action: move | down | up | wheel",
      "x y": "Viewport coordinates (required for move; may be omitted for down/up to reuse the last position)",
      "deltaX deltaY": "Wheel deltas (required for wheel)",
    },
    options: {
      "--button <button>":
        "Button used for down/up: left (default), right, middle",
    },
    notes: [
      "This is a low-level pointer primitive not bound to an element ref; remote Hub calls are disabled by default (sensitive command); the local CLI is unaffected.",
    ],
  },
  hover: {
    summary: "Hover over the element matching a snapshot ref.",
    args: { ref: "Element ref in the snapshot" },
  },
  fill: {
    summary: "Clear an input and fill it with new text.",
    args: {
      ref: "Element ref in the snapshot",
      text: "Text to fill",
    },
    options: {
      "--force":
        "Skip actionability checks such as visibility, disabled state, and read-only",
    },
  },
  type: {
    summary:
      "Type text into an input character by character (does not clear existing content).",
    args: {
      ref: "Element ref in the snapshot",
      text: "Text to type",
    },
    options: {
      "--force":
        "Skip actionability checks such as visibility, disabled state, and read-only",
    },
  },
  check: {
    summary: "Check a checkbox.",
    args: { ref: "Element ref in the snapshot" },
  },
  uncheck: {
    summary: "Uncheck a checkbox.",
    args: { ref: "Element ref in the snapshot" },
  },
  select: {
    summary: "Select the specified value in a native dropdown.",
    args: {
      ref: "Element ref in the snapshot",
      value: "Option value",
    },
  },
  upload: {
    summary: "Upload local files to a file input.",
    args: {
      "ref|selector":
        "Target element ref, or a CSS selector used together with -s",
      "files...": "One or more local file paths",
    },
    options: {
      "-s, --selector <sel>":
        "Locate the file input with a CSS selector (when multiple match, the 0th is used and a warning is printed)",
      "--nth <index>":
        "Which match to choose when the selector hits multiple elements (0-based, default 0)",
    },
  },
  download: {
    summary:
      "Download page images or files triggered by the browser to local disk (supports image URLs, <img> refs, refs of elements that trigger downloads, and the wait/list subcommands).",
    args: {
      "url|ref":
        "Image URL, <img> ref, or a link/button ref that triggers a browser download",
      path: "Output file path",
    },
    options: {
      "--timeout <ms>":
        "Timeout waiting for the browser download to complete, in milliseconds (default 30000)",
      "--since <seq>":
        "wait/list: only match download events after the given seq",
    },
  },
  eval: {
    summary:
      "Execute JavaScript in the page context (await Promise supported). By default it shares the current tab's top-level page scope; top-level const/let/class persist and redeclaration throws SyntaxError; wrap in an IIFE or use --scoped to isolate.",
    args: {
      script:
        "JavaScript source to execute; pass `-` to read from stdin (equivalent to --stdin). Mutually exclusive with --file/--stdin.",
    },
    options: {
      "--tab <tabId>": "Short tab ID (mutually exclusive with --domain)",
      "--domain <host>":
        "Automatically route to a matching tab by domain (or create one)",
      "--file <path>":
        "Read the script from a UTF-8 file (leading BOM stripped); mutually exclusive with a positional script and --stdin. The file path is not sent to the daemon.",
      "--stdin":
        "Read the script from stdin (mutually exclusive with a positional script and --file); pipe it in. In a TTY use --file instead.",
      "--args <json>": "JSON passed as the first argument to the IIFE",
      "--timeout <ms>":
        "Execution timeout for a single eval, in milliseconds (default 30000); override the default with BB_BROWSER_TIMEOUT",
      "--scoped":
        "Execute in an isolated function scope: top-level const/let/class/var do not persist to the page and same-named variables can be redeclared (default shares the page top-level scope)",
    },
    notes: [
      "Exactly one script source: a positional argument, --file, --stdin, or positional `-`. Providing more than one is a usage error.",
      "An empty or whitespace-only file/stdin input errors instead of running an empty script; a request body over the daemon's ~1 MiB limit errors before sending — split the script.",
      "--file/--stdin/- apply to a direct `eval`; `batch --stdin` reads a command stream, and eval inside batch still takes an inline script.",
    ],
  },
  wait: {
    summary:
      "Wait for an element state, visible text, URL pattern, load state, boolean JS condition, or a fixed number of milliseconds. The six modes are mutually exclusive.",
    args: {
      "selector|ms":
        "CSS selector, or a pure numeric millisecond delay (non-negative integer, max 2147483647)",
    },
    options: {
      "--state <state>":
        "Target selector state: visible (default) | hidden | attached | detached",
      "--text <str>":
        "Wait until the visible page text (document.body.innerText) contains the substring",
      "--url <pattern>":
        "Wait until window.location.href matches a glob (*, ?) or contains the substring",
      "--load <state>":
        "Wait for the document load state: load | domcontentloaded | networkidle",
      "--fn <js>":
        "Poll a boolean JavaScript expression (await Promise supported) until true",
    },
    notes: [
      "The fixed-millisecond mode (`wait <ms>`) is a purely local wait and needs no --tab or daemon; all other modes require --tab.",
      "Default timeout is 5000ms, max 2147483647ms; on timeout or an unmet condition the exit code is 1.",
    ],
  },
  get: {
    summary:
      "Get element text/any attribute/count/bounding box or page-level info (url, title).",
    args: {
      args: "Corresponding ref, attribute name, or CSS selector (url/title may be omitted)",
    },
    options: {
      "-s, --selector <sel>":
        "CSS selector used for get count / get box",
    },
  },
  read: {
    summary:
      "Extract readable Markdown from a page: with --tab it extracts main content from the active tab without nav/script boilerplate; with a URL it fetches directly (without launching Chrome) with Accept: text/markdown negotiation, .md fallback, llms.txt discovery, and HTML readability extraction.",
    args: {
      url: "Optional target URL; when provided, fetched directly over HTTP (no Chrome), otherwise requires --tab",
    },
    options: {
      "--tab <tabId>": "Short tab ID (required when url is omitted)",
      "--outline": "Output only the Markdown heading outline tree",
      "--filter <pattern>": "Keep only sections matching a regex or keyword",
      "-s, --selector <sel>": "Restrict active-tab extraction to a CSS selector scope",
      "--raw": "Return unprocessed raw Markdown or HTML text",
      "--llms <index|full>":
        "Discover nearest ancestor llms.txt (index) or llms-full.txt (full) (direct URL mode only)",
      "--require-md":
        "Accept only native Markdown or .md fallback; fail if unavailable (direct URL mode only)",
      "--timeout <ms>": "Direct URL request timeout in milliseconds (default 15000)",
      "--allowed-domains <list>":
        "Comma-separated allowed domain allowlist (applied to initial URL and every redirect)",
      "--content-boundaries":
        "Wrap returned untrusted page content in random nonce boundaries",
    },
  },
  find: {
    summary:
      "Find elements by CSS, text, ARIA role, associated label, or test id; without an action it returns a match list, and with an action it performs click/fill/type/check/select/get on the hit.",
    args: {
      kind: "Locator kind: role | text | label | testid | css",
      query:
        "Query value (role name, visible text, label text, test id, or CSS selector)",
      action:
        "Optional action: click/dblclick/hover/fill/type/check/uncheck/select/get",
      "action-args":
        "Action arguments (text for fill/type, value for select, attribute name for get)",
    },
    options: {
      "--name <name>":
        "accessible-name filter for role locators (default substring, case-insensitive)",
      "--exact":
        "Exact text/name match (default is normalized-whitespace substring matching)",
      "--nth <i>":
        "Which match to act on with an action (0-based, default 0); cannot be combined with a snapshot ref",
      "--limit <n>":
        "Maximum number of results without an action (default 50, max 500)",
    },
    notes: [
      "Text matching defaults to the deepest hit element; label locators return the associated form control itself (including wrapping labels).",
      "When multiple elements match and --nth is not given, the action defaults to the 0th and candidates are listed in a warning.",
      "With no matches it returns a successful empty list (matches: []) without error; only invalid CSS or an out-of-range --nth errors.",
    ],
  },
  clipboard: {
    summary:
      "Read or write clipboard text via the page Clipboard API (requires a secure context https:// or http://localhost).",
    args: { text: "Text to write to the clipboard (required only for write)" },
  },
  screenshot: {
    summary:
      "Capture the current page, a specified element, or the full page and save as an image (default PNG).",
    args: {
      path: "Output file path (defaults to the system temp directory; extension follows --format)",
    },
    options: {
      "--full":
        "Capture the full page (including off-viewport content); mutually exclusive with --ref",
      "--ref <ref>":
        "Capture only the specified element (number in the snapshot, optional @ prefix); mutually exclusive with --full",
      "--format <png|jpeg|webp>":
        "Output image format, default png (jpeg also accepts the jpg alias)",
      "--quality <0-100>":
        "JPEG/WebP compression quality; PNG is lossless and does not support this option",
      "--annotate":
        "Overlay interactive element numbers on the screenshot and print a ref legend",
      "--if-changed":
        "Compare against this tab's previous baseline PNG and skip saving when unchanged",
      "--threshold <0-1>":
        "Pixel change ratio threshold (0-1, default 0) used with --if-changed",
      "--wait-for <js>":
        "Poll a boolean JS expression before capturing until true",
      "--wait-network-idle":
        "Wait for network idle before capturing (500ms with no in-flight requests)",
      "--timeout <ms>":
        "Total timeout for --wait-for/--wait-network-idle, default 5000, max 2147483647",
    },
  },
  diff: {
    summary:
      "Compare the current page screenshot against a baseline PNG or visually diff two URLs at the pixel level.",
    args: {
      subcommand: "screenshot | url",
      url1: "First target URL (used only by diff url)",
      url2: "Second target URL (used only by diff url)",
    },
    options: {
      "--baseline <file>": "Local baseline PNG file path (required for diff screenshot)",
      "--output <diff.png>": "Output path for the red-highlighted diff PNG (defaults to the system temp directory)",
      "--threshold <0-1>": "Pixel change ratio threshold (0-1, default 0)",
      "--screenshot": "Capture and visually diff screenshots of both URLs (required for diff url)",
      "--full": "Capture the full page (including off-viewport content); mutually exclusive with --ref / --selector",
      "--ref <ref>": "Capture only the specified element (diff screenshot); mutually exclusive with --full / --selector",
      "--selector <sel>": "Capture only the element matching a CSS selector (diff screenshot); mutually exclusive with --full / --ref",
      "--tab <tabId>": "Tab short ID (required for diff screenshot, omitted for diff url)",
    },
  },
  pdf: {
    summary:
      "Print the current page to PDF and save it locally (disabled for remote Hub calls by default).",
    args: { path: "Output PDF file path (defaults to the system temp directory)" },
    options: {
      "--landscape": "Landscape layout (default portrait)",
      "--print-background": "Print background colors and images (off by default)",
      "--header-footer": "Output headers and footers (off by default)",
      "--prefer-css-page-size":
        "Prefer the page CSS @page size (ignore paper width/height)",
      "--scale <n>": "Print scale factor (positive number, default 1)",
      "--paper-width <in>": "Paper width in inches (positive number)",
      "--paper-height <in>": "Paper height in inches (positive number)",
      "--margin-top <in>": "Top page margin in inches (non-negative)",
      "--margin-bottom <in>": "Bottom page margin in inches (non-negative)",
      "--margin-left <in>": "Left page margin in inches (non-negative)",
      "--margin-right <in>": "Right page margin in inches (non-negative)",
      "--page-ranges <ranges>": "Printed page ranges, e.g. 1-3,5",
    },
  },
  press: {
    summary:
      "Send a key or key combination to the page (e.g. Enter, Control+a, Ctrl+V, Meta+V, Shift+Tab).",
    args: {
      key: "Key or combination; modifiers support Control/Ctrl, Meta/Cmd/Command, Alt/Option, Shift, case-insensitive. Ctrl/Cmd+V is a synthetic key and does not guarantee the browser's native paste, nor does it type a literal V; for reliable assignment use fill or the native-setter approach documented on the page.",
    },
    options: {
      "--wait-for <js>":
        "Poll a boolean JS expression before sending the key until true",
      "--wait-network-idle":
        "Wait for network idle before sending the key (500ms with no in-flight requests)",
      "--timeout <ms>":
        "Total timeout for --wait-for/--wait-network-idle, default 5000, max 2147483647",
    },
  },
  scroll: {
    summary:
      "Scroll the page, a container matched by a CSS selector, or scroll an element into the viewport center.",
    args: {
      direction: "Scroll direction: up | down | left | right | into-view",
      "pixels|target":
        "Pixels to scroll (directional) or the target element ref/selector (into-view)",
    },
    options: {
      "-s, --selector <sel>":
        "CSS selector of the container to scroll (or the target selector for into-view)",
    },
    notes: [
      "By default it looks for a scrollable container near the viewport center and pierces open shadow roots; at the boundary or with no scrollable container, text mode prints a warning (exit code stays 0) and JSON reports scrollOffset.scrolled=false.",
      "For directional scroll, --selector matches simple selectors inside shadow roots; descendant combinators crossing the shadow boundary (e.g. host main) cannot match because of CSS limits. For scroll into-view prefer a @N ref from snap or a structured locator such as text=/role=; bare CSS selectors cannot resolve across the shadow boundary.",
    ],
  },
  resize: {
    summary:
      "Adjust the current tab viewport size via CDP device metrics emulation (CSS pixels).",
    args: {
      width: "Viewport width (positive integer, CSS pixels)",
      height: "Viewport height (positive integer, CSS pixels)",
    },
    options: {
      "--scale <n>":
        "Device pixel ratio DPR (positive number, decimals allowed, e.g. 2.625; default 1)",
      "--mobile": "Emulate mobile viewport behavior (mobile=true)",
    },
    notes: [
      "Emulation.setDeviceMetricsOverride is sent only when explicitly called; a tab that has never had emulation set produces no Emulation calls on attach/reconnect.",
      "To reset the viewport and other emulation settings, use `emulate --reset`.",
    ],
  },
  emulate: {
    summary:
      "Emulate a named device, mobile touch viewport, or CSS media features (color scheme, reduced motion, media type); --reset clears all emulation overrides.",
    options: {
      "--device <name>":
        "Named device preset (case-insensitive): iPhone 15, iPhone 15 Pro, iPhone 14, iPhone SE, Pixel 7, iPad Pro 11; also sets viewport, UA, and touch",
      "--color-scheme <scheme>":
        "Emulate prefers-color-scheme: light, dark, or no-preference",
      "--reduced-motion <motion>":
        "Emulate prefers-reduced-motion: reduce or no-preference",
      "--media <type>": "Emulate CSS media type: screen or print",
      "--mobile":
        "Enable mobile viewport and touch emulation (default mobile viewport 390x844@2 when no --device/previous viewport)",
      "--scale <n>":
        "Override device pixel ratio DPR (positive number; requires --device, --mobile, or a previous resize)",
      "--reset":
        "Clear all emulation overrides for the current tab (viewport, UA, touch, CSS media); cannot be combined with other options",
    },
    notes: [
      "Media features from multiple calls (color scheme, reduced motion, media) are merged incrementally by field; unspecified items stay unchanged.",
      "Remote Hub calls are rejected by default (sensitive command); the local CLI is unaffected. Set BB_ALLOW_SENSITIVE_REMOTE=1 explicitly to allow remote calls.",
    ],
  },
  back: { summary: "Go back in browser history." },
  forward: { summary: "Go forward in browser history." },
  reload: { summary: "Reload the current tab." },
  close: { summary: "Close the current tab." },
  tab: {
    summary:
      "List, create, or switch tabs; ref can be a short ID, targetId, or index.",
    options: {
      "--isolated-context <name>":
        "tab new: create the new tab in an isolated CDP BrowserContext session",
    },
  },
  session: {
    summary:
      "List or close isolated named browser-context sessions (used with the global --session <name>).",
    args: {
      subcommand: "list | close <name> | close-all",
    },
  },
  auth: {
    summary:
      "Manage the AES-256-GCM encrypted credential vault and safely fill login forms after verifying the page origin matches.",
    options: {
      "--url <url>": "save: target login page URL (used for origin verification)",
      "--username <user>": "save: username",
      "--password <pass>":
        "save: password (can also be passed via the BB_AUTH_PASSWORD env var or stdin)",
      "--username-selector <sel>":
        "save: custom CSS selector for the username input",
      "--password-selector <sel>":
        "save: custom CSS selector for the password input",
      "--submit-selector <sel>":
        "save: custom CSS selector for the submit button",
      "--no-submit": "login: fill credentials only; do not auto-submit the form",
    },
  },
  status: { summary: "Show managed browser and daemon status." },
  doctor: {
    summary:
      "Read-only diagnostics for local Node, config directory permissions, browser/CDP, daemon, and site adapters; does not start the daemon/Chrome or write files. Exit code 1 when any fail check exists.",
    options: {
      "--cdp-url <url>":
        "Explicitly specify the CDP URL to diagnose (http/https/ws/wss); takes precedence over --cdp-host and BB_BROWSER_CDP_URL",
      "--cdp-headers <json>":
        "Custom headers sent with remote CDP probes (JSON object or comma-separated 'Key: Value' pairs)",
      "--cdp-host <host>":
        "Explicitly specify the Chrome CDP host to diagnose; when omitted, only local read-only probing is done",
      "--port <n>":
        "Explicitly specify the CDP port to diagnose (can be paired with --cdp-host)",
    },
    notes: [
      "Checks are classified ok / warn / fail / info; only fail makes the exit code 1, warn and info do not affect it.",
      "Explicitly passing --cdp-url, --cdp-host, or --port means the target is being diagnosed; an unreachable or malformed target is recorded as fail. When unspecified and no live CDP exists locally it is only info (the first browser command still discovers/starts it on demand).",
      "doctor does not start the daemon or Chrome, does not create/modify files, and does not run git network operations; daemon tokens, URL credentials, and --cdp-headers secrets never appear in output.",
      "When remote CDP is unreachable it gives protocol-matched curl/HTTPS/WebSocket or WSL2 netsh portproxy fix hints.",
    ],
  },
  frame: {
    summary:
      "List all frames on the page or switch to a matching iframe (same-origin, cross-origin OOPIF, and nested supported); `frame main` returns to the main frame.",
    args: {
      target:
        "list | main | CSS selector of the iframe, element ref (@3), name, or URL",
    },
  },
  dialog: {
    summary:
      "Handle, inspect, or disarm the browser's native dialog handler (by default unhandled alert/beforeunload are auto-accepted).",
    args: {
      text: "Input text for a prompt dialog (optional; accept only)",
    },
  },
  network: {
    summary:
      "Inspect, intercept, toggle offline mode for, or clear network requests of the current tab.",
    options: {
      "--with-body":
        "requests: include request/response bodies (text mode previews only the first 200 characters; use --json for the full content). Bodies are fetched at query time; after reload/navigation CDP may have released the response resource, so the body can be missing with only a bodyError. Query immediately after the request completes and before navigation.",
      "--exclude-static": "requests: exclude static resources",
      "--method <method>": "requests: filter by HTTP method",
      "--status <code|4xx|5xx>":
        "requests: filter by status code; route sets the mock status code",
      "--abort": "route: directly abort matching requests",
      "--body <json>": "route: use the given JSON as the response body",
      "--header <Name: Value>": "route: set mock response headers (repeatable)",
      "--resource-type <type>":
        "route/unroute: filter by CDP resource type (e.g. Fetch, XHR, Script, Image)",
      "--since <seq>": "requests: incremental query from the given seq",
      "--filter <str>": "requests: filter by URL/text",
      "--limit <n>": "requests: limit the number of returned items",
    },
    notes: [
      "--with-body calls Network.getResponseBody at query time. If a reload/navigation happens after the request completes, CDP may have released the response resource, leaving responseBody absent and only bodyError (e.g. \"No resource with given identifier found\"). Query immediately after the request finishes and before navigating, or save the body to a file before the page jumps. Text mode prints a prominent warning with the cause and next steps; --json keeps the raw bodyError field unchanged.",
    ],
  },
  console: {
    summary: "View or clear page console messages.",
    options: {
      "--clear": "Clear console records",
      "--since <seq>": "Incremental query from the given seq",
    },
  },
  errors: {
    summary: "View or clear page JS errors.",
    options: {
      "--clear": "Clear error records",
      "--since <seq>": "Incremental query from the given seq",
    },
  },
  cookies: {
    summary:
      "List, read, write, delete, or clear cookies; clearing defaults to the current page origin.",
    args: {
      "list|get|set|delete|clear": "Subcommand (default list)",
      name: "Cookie name",
      value: "Cookie value for set",
    },
    options: {
      "--filter <str>": "list: filter by name/domain/value",
      "--url <url>": "Cookie URL scope",
      "--domain <domain>": "Cookie domain scope",
      "--path <path>": "Cookie path (default /)",
      "--expires <seconds>":
        "Expiry time as Unix seconds (0 = session cookie)",
      "--same-site <policy>": "strict, lax, or none",
      "--secure": "Send only over HTTPS",
      "--http-only": "Prevent JavaScript reads",
      "--all":
        "clear: clear the whole browser context, not just the current origin",
    },
  },
  storage: {
    summary:
      "Read, write, delete, or clear localStorage/sessionStorage for the current origin.",
    args: {
      "list|get|set|delete|clear": "Subcommand",
      key: "Storage key name",
      value: "Value for set",
    },
    options: {
      "--type <local|session>": "Storage type, default local",
      "--origin <origin>":
        "Target origin, default the current tab's HTTP(S) origin",
    },
  },
  state: {
    summary:
      "Save or restore cookies and localStorage snapshots; files are written only to $BB_BROWSER_HOME/state-snapshots/ (inaccessible via Hub DataCommand).",
    args: {
      "save|load": "Subcommand",
      name: "Snapshot filename or a relative path inside the managed directory; auto-generated when omitted on save",
    },
  },
  source: {
    summary: "Search loaded JS source.",
    args: {
      grep: "Subcommand",
      pattern: "Text/regex to search for",
    },
  },
  trace: {
    summary:
      "Record, export, and query a unified timeline of actions + network + navigation + console/errors (--tab optional).",
    options: {
      "--screenshots":
        "start: automatically capture a viewport screenshot for each action (saved to a temp directory)",
      "--snapshots":
        "start: automatically capture an accessibility snapshot for each action (saved to a temp directory)",
      "--since <seq>": "events: query from the given seq",
      "--type <t>":
        "events: filter event types (action/request/response/navigation/console/error)",
      "--filter <str>": "events: URL or text filter",
      "--limit <n>": "events: limit returned items",
      "--exclude-static": "events: exclude static resources",
      "--request-id <id>": "body: request ID",
    },
  },
  record: {
    summary:
      "Record the tab screen video via CDP Page.startScreencast plus the host ffmpeg (.webm/.mp4).",
    args: {
      path: "Output video path (defaults to PINIX_HOME/data/browser/recordings/*.webm)",
    },
    options: {
      "--cursor": "start: draw a visual cursor indicator during recording",
      "--tab <tabId>": "Short tab ID (required for start; optional for stop/status)",
    },
  },
  site: {
    summary:
      "Manage and run website adapters (community library + local overrides in ~/.bb-browser/sites).",
    options: {
      "--jq <expr>":
        "Apply a jq filter to adapter JSON output (site commands only)",
      "--raw-envelope":
        "Keep the original __pinix_site_result carrier metadata returned by the adapter (default auto-unwraps data)",
    },
    notes: [
      'Report an issue: gh issue create --repo ID-VerNe/bb-browser --title "[adapter-name] description"',
      '     or: bb-browser site github/issue-create ID-VerNe/bb-browser --title "[adapter-name] description"',
      "Contribute to the community: https://github.com/ID-VerNe/bb-sites",
    ],
  },
  daemon: {
    summary:
      "Manage the background daemon. `daemon start` forwards security and connection options to the newly started background daemon; `--foreground` / `run` run in the current terminal in the foreground (logs print directly), suited to sandboxes/Windows Job Objects that clean up child processes, or to process managers.",
    options: {
      "--foreground": "Run the daemon in the foreground (equivalent to daemon run)",
      "-p, --port <port>": "HTTP port (forwarded to the daemon, default 19824)",
      "--host <host>": "HTTP listen address (forwarded)",
      "--cdp-port <port>": "Chrome CDP port (forwarded)",
      "--cdp-host <host>": "Chrome CDP host (forwarded)",
      "--cdp-url <url>": "Remote/cloud CDP URL (http://, https://, ws://, wss://; BB_BROWSER_CDP_URL can also be set)",
      "--cdp-ws-url <url>": "Browser-level CDP WebSocket URL",
      "--cdp-headers <headers>": "Custom HTTP/WebSocket headers for remote CDP (JSON or comma-separated Key:Value; BB_BROWSER_CDP_HEADERS can also be set)",
      "--headless": "Launch managed Chrome in headless mode (--headless=new; BB_CHROME_HEADLESS=1 can also be set)",
      "--proxy <url>": "Proxy server URL for managed Chrome (--proxy-server; BB_CHROME_PROXY can also be set)",
      "--proxy-bypass <list>": "Proxy bypass list (--proxy-bypass-list; BB_CHROME_PROXY_BYPASS can also be set)",
      "--executable-path <path>": "Custom Chrome/Chromium executable path (BB_CHROME_EXECUTABLE_PATH can also be set)",
      "--no-chrome": "Do not auto-manage Chrome",
      "--token <token>": "Bearer auth token (forwarded)",
      "--hub <url>": "Enable Hub mode (forwarded)",
      "--hub-token <token>": "Hub auth token (forwarded)",
      "--allowed-domains <list>":
        "Comma-separated allowlist of domains (e.g. example.com,*.example.com; BB_ALLOWED_DOMAINS can also be set)",
      "--content-boundaries":
        "Wrap page content returned by snap/get/eval with a per-process random nonce boundary (BB_CONTENT_BOUNDARIES=1 can also be set)",
    },
    notes: [
      "Calling `daemon start` without extra arguments reuses a healthy running daemon.",
      "If the running daemon's policy for --allowed-domains or --content-boundaries differs from the request, `daemon start` fails and exits; run `bb-browser daemon stop` first and restart to switch the security policy.",
    ],
  },
  config: {
    summary:
      "View/modify local CLI config (~/.bb-browser/config.json). Current options: update-interval (npm registry update-check interval, default 6h, format <positive integer><m|h|d>, range 1m~30d). BB_BROWSER_UPDATE_INTERVAL takes precedence over the config file.",
    args: {
      "update-interval": "Update-check interval, e.g. 30m, 6h, 1d",
    },
  },
  mcp: {
    summary:
      "Start the native stdio MCP server (JSON-RPC 2.0) so MCP clients such as Claude Code and Cursor can call browser and site tools directly.",
    options: {
      "--group <groups>":
        "Expose only the given tool groups (comma-separated: navigate,observe,interact,tab,frame,site,debug)",
      "--session <name>":
        "Bind a default isolated session name (BB_BROWSER_SESSION can also be set)",
      "--port <n>": "Specify the Chrome CDP port",
      "--cdp-host <host>": "Specify the Chrome CDP host (default 127.0.0.1)",
    },
    notes: [
      "stdout is reserved strictly for MCP JSON-RPC frames; internal logs and diagnostics go to stderr.",
      "On stdin EOF, SIGINT, or SIGTERM it exits cleanly without terminating the shared background daemon.",
    ],
  },
  skills: {
    summary:
      "View Agent skill docs shipped with the npm package and install them offline into each Agent's skills directory; no daemon or Chrome is needed.",
    args: {
      subcommand: "list (default) | get | install",
      name: "Skill name (required for list/get; for install it may be omitted or `all` to install everything)",
      file: "Filename under references/ read on get, e.g. site-system.md (defaults to SKILL.md when omitted)",
    },
    options: {
      "--ref <file>":
        "get: read the specified reference file under references/ (path traversal forbidden)",
      "--target <agents|claude|all>":
        "install: install target, default agents; agents writes .agents/skills, claude writes .claude/skills, all writes both",
      "--global":
        "install: install into the user home (~/.agents/skills, ~/.claude/skills); default installs into the current project",
      "--dir <path>":
        "install: custom skills parent directory (final path <dir>/<name>); cannot be combined with --target/--global",
      "--force":
        "install: delete and overwrite when the target exists with different content; by default conflicts are pre-checked and the whole install aborts",
    },
    notes: [
      "install pre-checks all targets: identical content is recorded as unchanged (idempotent success); when differences exist and --force is not set it aborts wholesale without partial writes.",
      "Skills ship with the npm package; the source repository keeps them in the skills/ directory. The `skill` alias is equivalent to `skills`.",
    ],
  },
  profiles: {
    summary:
      "List discovered local Chrome, Chromium, Edge, and Brave profiles (read-only; does not start the daemon or browser).",
    notes: [
      "Reads each browser's Local State file to list profile display names and directory names for use with --profile <name|path>.",
      "Named profiles (such as --profile \"Work\" or --profile chrome:Work) launch from a lock-safe temporary snapshot without touching your open browser.",
      "Directory paths (such as --profile ~/.bb-profiles/staging) persist logins directly in that custom directory.",
    ],
  },
  guide: {
    summary: "See how to wrap any website as a site adapter.",
  },
  star: {
    summary: "Star the maintained fork repository (requires a logged-in gh).",
  },
};

type HelpFieldKind = "summary" | "args" | "options" | "notes";

/**
 * Resolve one user-facing help field. `zh-CN` is always the registry source
 * verbatim; `en` uses the structured overlay, shared option table, then the
 * original Chinese string (the en coverage test treats any remaining CJK as
 * a failure unless explicitly allowlisted).
 */
function translateField(
  commandName: string,
  kind: HelpFieldKind,
  key: string | number,
  zh: string,
  locale: Locale,
): string {
  if (locale !== "en") return zh;
  const overlay = COMMAND_HELP_EN[commandName];
  if (kind === "summary") return overlay?.summary ?? zh;
  if (kind === "args") return overlay?.args?.[String(key)] ?? zh;
  if (kind === "options") {
    // Shared options (e.g. --json) must resolve even when the command has no
    // per-command overlay entry, so do not early-return on a missing overlay.
    return (
      overlay?.options?.[String(key)] ??
      SHARED_OPTION_EN[String(key)] ??
      zh
    );
  }
  const index = Number(key);
  return overlay?.notes?.[index] ?? zh;
}

function renderSection(
  title: string,
  lines: HelpLine[],
  locale: Locale,
  commandName: string,
  kind: "args" | "options",
): string[] {
  const width = Math.max(...lines.map(([flag]) => flag.length)) + 2;
  return [
    "",
    `${title}:`,
    ...lines.map(
      ([flag, description]) =>
        `  ${flag.padEnd(width)}${translateField(
          commandName,
          kind,
          flag,
          description,
          locale,
        )}`,
    ),
  ];
}

export function renderCommandHelp(
  entry: CommandHelpEntry,
  locale: Locale = getCliLocale(),
  commandName?: string,
): string {
  const name = commandName ?? "";
  const titles = SECTION_TITLES[locale];
  const lines: string[] = [
    translateField(name, "summary", 0, entry.summary, locale),
    "",
    `${titles.usage}:`,
  ];
  for (const usage of entry.usage) lines.push(`  ${usage}`);
  if (entry.args?.length) {
    lines.push(...renderSection(titles.args, entry.args, locale, name, "args"));
  }
  if (entry.options?.length) {
    lines.push(
      ...renderSection(titles.options, entry.options, locale, name, "options"),
    );
  }
  if (entry.notes?.length) {
    lines.push("", `${titles.notes}:`);
    entry.notes.forEach((note, index) => {
      lines.push(
        `  ${translateField(name, "notes", index, note, locale)}`,
      );
    });
  }
  lines.push(
    ...renderSection(titles.common, COMMON_OPTIONS, locale, "__common__", "options"),
  );
  return lines.join("\n");
}

export function getCommandHelp(
  command: string | null | undefined,
  locale: Locale = getCliLocale(),
): string | null {
  if (!command) return null;
  const name = normalizeCommand(command);
  const entry = COMMAND_REGISTRY[name];
  return entry ? renderCommandHelp(entry, locale, name) : null;
}

export { CLI_COMMAND_HELP_KEYS };
