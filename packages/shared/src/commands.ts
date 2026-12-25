/**
 * Unified command registry — single source of truth for all bb-browser commands.
 *
 * Every consumer (CLI, daemon dispatch, Hub registration) reads from this file.
 * This module is metadata only — it does not execute anything.
 */

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface ParamDef {
  /** JSON Schema primitive; "object" is pass-through (no sub-schema). */
  type: "string" | "number" | "boolean" | "object";
  required?: boolean;
  /** CLI positional arg index (0-based). Omit for flag-only params. */
  position?: number;
  description: string;
  default?: string | number | boolean;
  /**
   * CLI-only orchestration option. It is not sent as a daemon/Hub request field
   * and is omitted from the published JSON schema; the CLI implements it by
   * polling existing `eval`/`network` commands.
   */
  cliOnly?: boolean;
}

export interface CommandDef {
  /** Protocol method name (e.g. "snap", "open") */
  method: string;
  /** Command group */
  group: "navigate" | "observe" | "interact" | "tab" | "frame" | "site" | "debug";
  /** One-line description */
  description: string;
  /**
   * Declared tab requirement. Metadata only: the CLI enforces --tab through
   * its own TAB_REQUIRED_COMMANDS set (packages/cli/src/index.ts) and through
   * positional parsing (packages/cli/src/commands/tab.ts), not through this
   * field. `requiresTab` is currently asserted only in upload.test.ts.
   */
  requiresTab: boolean;
  /**
   * The command's operand *is* the tab (`tab_select`), rather than "where to
   * run this". The daemon already rejects a missing tab explicitly
   * ("Missing tab parameter", command-dispatch.ts), and the CLI requires a
   * positional tab — publishing it as `required` makes that real contract
   * discoverable to schema-driven callers. No runtime behaviour changes:
   * hub-bridge does not validate schemas today. Every other command treats
   * `tab` as a routing parameter (see commandToJsonSchema).
   */
  tabOperand?: boolean;
  /** Parameter definitions (tab is included where applicable) */
  params: Record<string, ParamDef>;
  // result schema is NOT needed here — it's daemon's concern
}

// ---------------------------------------------------------------------------
// Command definitions
// ---------------------------------------------------------------------------

export const COMMANDS: CommandDef[] = [
  // ---------------------------------------------------------------------------
  // Navigate
  // ---------------------------------------------------------------------------
  {
    method: "open", group: "navigate",
    description: "Navigate to a URL. Opens in a new tab if no tab is specified.",
    requiresTab: false,
    params: {
      url: { type: "string", required: true, position: 0, description: "URL to open" },
      tab: { type: "string", required: false, description: "Tab short ID to navigate in (omit to open in a new tab)" },
      waitFor: { type: "string", required: false, description: "CLI-only: poll a boolean JS expression after navigation starts", cliOnly: true },
      waitNetworkIdle: { type: "boolean", required: false, description: "CLI-only: wait for network idle after navigation starts", cliOnly: true },
      timeoutMs: { type: "number", required: false, description: "CLI-only: timeout for waitFor/waitNetworkIdle in milliseconds (default 5000)", cliOnly: true },
    },
  },
  {
    method: "goto", group: "navigate",
    description: "Navigate current tab to a URL (keeps tab context)",
    requiresTab: true,
    params: {
      url: { type: "string", required: true, position: 0, description: "URL to navigate to" },
      tab: { type: "string", required: false, description: "Tab ID" },
    },
  },
  {
    method: "back", group: "navigate",
    description: "Navigate back in browser history",
    requiresTab: true,
    params: {
      tab: { type: "string", required: true, description: "Tab short ID" },
    },
  },
  {
    method: "forward", group: "navigate",
    description: "Navigate forward in browser history",
    requiresTab: true,
    params: {
      tab: { type: "string", required: true, description: "Tab short ID" },
    },
  },
  {
    method: "reload", group: "navigate",
    description: "Reload the current page",
    requiresTab: true,
    params: {
      tab: { type: "string", required: true, description: "Tab short ID" },
    },
  },
  {
    method: "close", group: "navigate",
    description: "Close the current tab",
    requiresTab: true,
    params: {
      tab: { type: "string", required: true, description: "Tab short ID" },
    },
  },

  // ---------------------------------------------------------------------------
  // Observe
  // ---------------------------------------------------------------------------
  {
    method: "snap", group: "observe",
    description: "Get accessibility tree snapshot of the current page. Returns ref numbers for interactive elements.",
    requiresTab: true,
    params: {
      tab: { type: "string", required: true, description: "Tab short ID" },
      interactive: { type: "boolean", required: false, description: "Only show interactive elements" },
      compact: { type: "boolean", required: false, description: "Remove empty structural nodes for a more concise tree" },
      maxDepth: { type: "number", required: false, description: "Limit tree depth" },
      selector: { type: "string", required: false, description: "CSS selector to filter the snapshot scope" },
      waitFor: { type: "string", required: false, description: "CLI-only: poll a boolean JS expression before taking the snapshot", cliOnly: true },
      waitNetworkIdle: { type: "boolean", required: false, description: "CLI-only: wait for network idle before taking the snapshot", cliOnly: true },
      timeoutMs: { type: "number", required: false, description: "CLI-only: timeout for waitFor/waitNetworkIdle in milliseconds (default 5000)", cliOnly: true },
    },
  },
  {
    method: "screenshot", group: "observe",
    description: "Take a screenshot of the current page and return it as a PNG data URL",
    requiresTab: true,
    params: {
      tab: { type: "string", required: true, description: "Tab short ID" },
      fullPage: { type: "boolean", required: false, description: "Capture the full scrollable page instead of just the viewport" },
    },
  },
  {
    method: "get", group: "observe",
    description: "Get element text, attribute, or page-level values (url, title)",
    requiresTab: true,
    params: {
      attribute: { type: "string", required: true, position: 0, description: "Attribute to retrieve (text/url/title/value/html)" },
      ref: { type: "string", required: false, description: "Element ref from snapshot (optional for url/title)" },
      selector: { type: "string", required: false, description: "CSS selector for the target element" },
      locator: { type: "object", required: false, description: "Structured semantic locator ({kind, value, name?, exact?})" },
      nth: { type: "number", required: false, description: "0-based index among elements matched by selector or locator" },
      tab: { type: "string", required: true, description: "Tab short ID" },
    },
  },
  {
    method: "eval", group: "observe",
    description: "Execute JavaScript in the page context and return the result",
    requiresTab: false,
    params: {
      script: { type: "string", required: true, position: 0, description: "JavaScript source to execute" },
      tab: { type: "string", required: false, description: "Tab short ID (optional when domain is set)" },
      domain: { type: "string", required: false, description: "Target domain — auto-routes to a matching tab or creates one" },
      args: { type: "string", required: false, description: "JSON arguments to pass to the script (accessible as first arg in an IIFE)" },
      timeoutMs: { type: "number", required: false, description: "Per-command timeout in milliseconds; defaults to BB_BROWSER_TIMEOUT or 30000" },
      scoped: { type: "boolean", required: false, description: "Run in an isolated function scope so top-level const/let/class/var do not persist in the tab (default shares the page's top-level scope)" },
    },
  },

  // ---------------------------------------------------------------------------
  // Interact
  // ---------------------------------------------------------------------------
  {
    method: "click", group: "interact",
    description: "Click an element by snapshot ref, CSS selector, or semantic locator",
    requiresTab: true,
    params: {
      ref: { type: "string", required: false, position: 0, description: "Element ref from snapshot (e.g. @1 or 1)" },
      selector: { type: "string", required: false, description: "CSS selector for the target element" },
      locator: { type: "object", required: false, description: "Structured semantic locator ({kind, value, name?, exact?})" },
      nth: { type: "number", required: false, description: "0-based index among elements matched by selector or locator" },
      tab: { type: "string", required: true, description: "Tab short ID" },
      waitFor: { type: "string", required: false, description: "CLI-only: poll a boolean JS expression after the click", cliOnly: true },
      waitNetworkIdle: { type: "boolean", required: false, description: "CLI-only: wait for network idle after the click", cliOnly: true },
      timeoutMs: { type: "number", required: false, description: "CLI-only: timeout for waitFor/waitNetworkIdle in milliseconds (default 5000)", cliOnly: true },
    },
  },
  {
    method: "hover", group: "interact",
    description: "Hover over an element by snapshot ref, CSS selector, or semantic locator",
    requiresTab: true,
    params: {
      ref: { type: "string", required: false, position: 0, description: "Element ref from snapshot (e.g. @1 or 1)" },
      selector: { type: "string", required: false, description: "CSS selector for the target element" },
      locator: { type: "object", required: false, description: "Structured semantic locator ({kind, value, name?, exact?})" },
      nth: { type: "number", required: false, description: "0-based index among elements matched by selector or locator" },
      tab: { type: "string", required: true, description: "Tab short ID" },
    },
  },
  {
    method: "fill", group: "interact",
    description: "Clear an input field and fill it with new text",
    requiresTab: true,
    params: {
      ref: { type: "string", required: false, position: 0, description: "Element ref from snapshot (e.g. @1 or 1)" },
      selector: { type: "string", required: false, description: "CSS selector for the target element" },
      locator: { type: "object", required: false, description: "Structured semantic locator ({kind, value, name?, exact?})" },
      nth: { type: "number", required: false, description: "0-based index among elements matched by selector or locator" },
      text: { type: "string", required: true, position: 1, description: "Text to fill" },
      tab: { type: "string", required: true, description: "Tab short ID" },
    },
  },
  {
    method: "type", group: "interact",
    description: "Type text into an input field without clearing existing content",
    requiresTab: true,
    params: {
      ref: { type: "string", required: false, position: 0, description: "Element ref from snapshot (e.g. @1 or 1)" },
      selector: { type: "string", required: false, description: "CSS selector for the target element" },
      locator: { type: "object", required: false, description: "Structured semantic locator ({kind, value, name?, exact?})" },
      nth: { type: "number", required: false, description: "0-based index among elements matched by selector or locator" },
      text: { type: "string", required: true, position: 1, description: "Text to type" },
      tab: { type: "string", required: true, description: "Tab short ID" },
    },
  },
  {
    method: "check", group: "interact",
    description: "Check a checkbox element",
    requiresTab: true,
    params: {
      ref: { type: "string", required: false, position: 0, description: "Element ref from snapshot (e.g. @1 or 1)" },
      selector: { type: "string", required: false, description: "CSS selector for the target element" },
      locator: { type: "object", required: false, description: "Structured semantic locator ({kind, value, name?, exact?})" },
      nth: { type: "number", required: false, description: "0-based index among elements matched by selector or locator" },
      tab: { type: "string", required: true, description: "Tab short ID" },
    },
  },
  {
    method: "uncheck", group: "interact",
    description: "Uncheck a checkbox element",
    requiresTab: true,
    params: {
      ref: { type: "string", required: false, position: 0, description: "Element ref from snapshot (e.g. @1 or 1)" },
      selector: { type: "string", required: false, description: "CSS selector for the target element" },
      locator: { type: "object", required: false, description: "Structured semantic locator ({kind, value, name?, exact?})" },
      nth: { type: "number", required: false, description: "0-based index among elements matched by selector or locator" },
      tab: { type: "string", required: true, description: "Tab short ID" },
    },
  },
  {
    method: "select", group: "interact",
    description: "Select a value from a dropdown (select element)",
    requiresTab: true,
    params: {
      ref: { type: "string", required: false, position: 0, description: "Element ref from snapshot (e.g. @1 or 1)" },
      selector: { type: "string", required: false, description: "CSS selector for the target element" },
      locator: { type: "object", required: false, description: "Structured semantic locator ({kind, value, name?, exact?})" },
      nth: { type: "number", required: false, description: "0-based index among elements matched by selector or locator" },
      value: { type: "string", required: true, position: 1, description: "Option value to select" },
      tab: { type: "string", required: true, description: "Tab short ID" },
    },
  },
  {
    method: "find", group: "interact",
    description: "Find elements by semantic locator (role, text, label, testid) or CSS selector, optionally performing an action",
    requiresTab: true,
    params: {
      by: { type: "string", required: false, position: 0, description: "Locator kind: role, text, label, testid, or css" },
      query: { type: "string", required: false, position: 1, description: "Locator query (role name, text, label text, data-testid, or CSS selector)" },
      locator: { type: "object", required: false, description: "Structured semantic locator ({kind, value, name?, exact?})" },
      action: { type: "string", required: false, position: 2, description: "Optional action to execute: click, hover, fill, type, check, uncheck, select, get" },
      name: { type: "string", required: false, description: "Accessible name filter (used with role locator)" },
      exact: { type: "boolean", required: false, description: "Require exact text/name match" },
      nth: { type: "number", required: false, description: "0-based index among matched elements" },
      text: { type: "string", required: false, description: "Text argument for fill/type action" },
      value: { type: "string", required: false, description: "Option value for select action" },
      attribute: { type: "string", required: false, description: "Attribute for get action (text/value/html)" },
      tab: { type: "string", required: true, description: "Tab short ID" },
      waitFor: { type: "string", required: false, description: "CLI-only: poll a boolean JS expression after click", cliOnly: true },
      waitNetworkIdle: { type: "boolean", required: false, description: "CLI-only: wait for network idle after click", cliOnly: true },
      timeoutMs: { type: "number", required: false, description: "CLI-only: timeout for waitFor/waitNetworkIdle in milliseconds (default 5000)", cliOnly: true },
    },
  },
  {
    method: "press", group: "interact",
    description: "Press a keyboard key or modifier combo (e.g. Enter, Tab, Control+a, Ctrl+V, Meta+V, Shift+Tab). Ctrl/Cmd+V is a synthetic CDP chord and does not guarantee native clipboard paste; use fill/Input.insertText or a native setter for reliable value assignment.",
    requiresTab: true,
    params: {
      key: { type: "string", required: true, position: 0, description: "Key or chord to press, e.g. Enter, Control+a, Ctrl+V (Ctrl/Cmd aliases and case-insensitive); modifiers may also be supplied as a separate modifiers array" },
      tab: { type: "string", required: true, description: "Tab short ID" },
    },
  },
  {
    method: "scroll", group: "interact",
    description: "Scroll the page in a given direction",
    requiresTab: true,
    params: {
      direction: { type: "string", required: true, position: 0, description: "Scroll direction (up/down/left/right)" },
      pixels: { type: "number", required: false, description: "Scroll distance in pixels", default: 300 },
      tab: { type: "string", required: true, description: "Tab short ID" },
    },
  },
  {
    method: "upload", group: "interact",
    description: "Upload local file(s) to a file input element by ref or CSS selector",
    requiresTab: true,
    params: {
      ref: { type: "string", required: false, position: 0, description: "Element ref from snapshot (e.g. @1 or 1)" },
      selector: { type: "string", required: false, description: "CSS selector for the file input element" },
      nth: { type: "number", required: false, description: "0-based index among elements matched by selector (default 0; warns when selector matches multiple)" },
      files: { type: "string", required: true, position: 1, description: "File path(s) to upload (single path, comma-separated paths, or JSON array of paths)" },
      tab: { type: "string", required: true, description: "Tab short ID" },
    },
  },
  {
    method: "download", group: "observe",
    description: "Download a page image (by URL or element ref) to a local file",
    requiresTab: true,
    params: {
      url: { type: "string", required: false, position: 0, description: "Image URL to download (mutually exclusive with ref)" },
      ref: { type: "string", required: false, position: 0, description: "Element ref from snapshot (reads currentSrc / src); mutually exclusive with url" },
      path: { type: "string", required: true, position: 1, description: "Local output file path" },
      tab: { type: "string", required: true, description: "Tab short ID" },
    },
  },

  // ---------------------------------------------------------------------------
  // Tab
  // ---------------------------------------------------------------------------
  {
    method: "tab_list", group: "tab",
    description: "List all open browser tabs with their URLs, titles, and short IDs",
    requiresTab: false,
    params: {},
  },
  {
    method: "tab_new", group: "tab",
    description: "Open a new browser tab, optionally navigating to a URL",
    requiresTab: false,
    params: {
      url: { type: "string", required: false, position: 0, description: "URL to open in the new tab (defaults to about:blank)" },
    },
  },
  {
    method: "tab_select", group: "tab",
    description: "Make a tab the browser's active tab. Does not guarantee visibilityState is visible in an off-screen window; the response reports visibility/warning. Requires a tab argument.",
    requiresTab: false,
    tabOperand: true,
    params: {
      tab: { type: "string", required: true, position: 0, description: "Tab short ID, full target ID, or numeric index" },
    },
  },

  // ---------------------------------------------------------------------------
  // Frame
  // ---------------------------------------------------------------------------
  {
    method: "frame", group: "frame",
    description: "Switch context to an iframe by CSS selector",
    requiresTab: true,
    params: {
      selector: { type: "string", required: true, position: 0, description: "CSS selector for the iframe element" },
      tab: { type: "string", required: true, description: "Tab short ID" },
    },
  },
  {
    method: "frame_main", group: "frame",
    description: "Switch context back to the main frame",
    requiresTab: true,
    params: {
      tab: { type: "string", required: true, description: "Tab short ID" },
    },
  },
  {
    method: "dialog", group: "frame",
    description: "Arm a handler for the next browser dialog (alert, confirm, prompt, beforeunload). If a dialog is already open, handle it immediately",
    requiresTab: true,
    params: {
      dialogResponse: { type: "string", required: true, position: 0, description: "How to respond: accept or dismiss", default: "accept" },
      promptText: { type: "string", required: false, description: "Text to enter in a prompt dialog (optional, used with accept)" },
      tab: { type: "string", required: true, description: "Tab short ID" },
    },
  },

  // ---------------------------------------------------------------------------
  // Site
  // ---------------------------------------------------------------------------
  {
    method: "site_list", group: "site",
    description: "List all available site adapters",
    requiresTab: false,
    params: {},
  },
  {
    method: "site_search", group: "site",
    description: "Search site adapters by name, description, or domain",
    requiresTab: false,
    params: {
      query: { type: "string", required: true, position: 0, description: "Search query" },
    },
  },
  {
    method: "site_info", group: "site",
    description: "Show detailed metadata for a site adapter",
    requiresTab: false,
    params: {
      siteName: { type: "string", required: true, position: 0, description: "Adapter name (e.g. reddit/thread)" },
    },
  },
  {
    method: "site_run", group: "site",
    description: "Run a site adapter to extract structured data from a website",
    requiresTab: false,
    params: {
      siteName: { type: "string", required: true, position: 0, description: "Adapter name (e.g. reddit/thread, twitter/user)" },
      tab: { type: "string", required: false, description: "Tab short ID (auto-detected from adapter domain if omitted)" },
    },
  },

  // ---------------------------------------------------------------------------
  // Debug
  // ---------------------------------------------------------------------------
  {
    method: "network", group: "debug",
    description: "Inspect or manage network activity. Supports incremental queries with since. route/unroute install Fetch-domain interception: url is the pattern, routeOptions ({abort, body, status, headers}) decides the behaviour.",
    requiresTab: true,
    params: {
      action: { type: "string", required: false, position: 0, description: "Sub-command: requests (default), route, unroute, clear", default: "requests" },
      url: { type: "string", required: false, description: "URL pattern for route/unroute (e.g. \"*/api/user\"). \"*\" matches everything." },
      routeOptions: { type: "object", required: false, description: "route behaviour: {abort: boolean, body: string, status: number, headers: object}. abort blocks the request; body returns it as a mock; neither just registers the rule." },
      filter: { type: "string", required: false, description: "URL substring filter for requests" },
      since: { type: "string", required: false, description: "Incremental query: 'last_action' for events since last operation, or a seq number" },
      method: { type: "string", required: false, description: "Filter by HTTP method (GET, POST, etc.)" },
      status: { type: "string", required: false, description: "Filter by status: '4xx', '5xx', or exact code like '200'" },
      limit: { type: "number", required: false, description: "Max number of results to return" },
      withBody: { type: "boolean", required: false, description: "Include request and response bodies (text output previews the first 200 chars; use --json for full bodies)" },
      excludeStatic: { type: "boolean", required: false, description: "Exclude static assets (.js, .css, .png, etc.)" },
      tab: { type: "string", required: true, description: "Tab short ID" },
    },
  },
  {
    method: "console", group: "debug",
    description: "Get or clear console messages from the page",
    requiresTab: true,
    params: {
      action: { type: "string", required: false, description: "Sub-command: get (default) or clear", default: "get" },
      filter: { type: "string", required: false, description: "Filter console messages by text substring" },
      since: { type: "string", required: false, description: "Incremental query: 'last_action' for events since last operation, or a seq number" },
      limit: { type: "number", required: false, description: "Max number of results to return" },
      tab: { type: "string", required: true, description: "Tab short ID" },
    },
  },
  {
    method: "errors", group: "debug",
    description: "Get or clear JavaScript errors from the page",
    requiresTab: true,
    params: {
      action: { type: "string", required: false, description: "Sub-command: get (default) or clear", default: "get" },
      filter: { type: "string", required: false, description: "Filter errors by text substring" },
      since: { type: "string", required: false, description: "Incremental query: 'last_action' for events since last operation, or a seq number" },
      limit: { type: "number", required: false, description: "Max number of results to return" },
      tab: { type: "string", required: true, description: "Tab short ID" },
    },
  },
  {
    method: "trace", group: "debug",
    description: "Record a unified timeline of actions + network requests for site adapter creation",
    requiresTab: false,
    params: {
      action: { type: "string", required: true, position: 0, description: "Sub-command: start, stop, status, events, body" },
      tab: { type: "string", required: false, description: "Tab short ID (start: trace only this tab; events: filter by tab)" },
      since: { type: "string", required: false, description: "Incremental query cursor (seq number)" },
      type: { type: "string", required: false, description: "Filter by event type: action, request, response, navigation" },
      filter: { type: "string", required: false, description: "URL or text substring filter" },
      limit: { type: "number", required: false, description: "Max number of events to return" },
      requestId: { type: "string", required: false, description: "Request ID (for trace body)" },
      excludeStatic: { type: "boolean", required: false, description: "Exclude static assets (.js, .css, .png, etc.)" },
    },
  },
  {
    method: "cookies", group: "debug",
    description: "List cookies for the current page",
    requiresTab: true,
    params: {
      tab: { type: "string", required: false, description: "Tab ID" },
      filter: { type: "string", required: false, description: "Filter by cookie name or domain" },
    },
  },
  {
    method: "source", group: "debug",
    description: "Search loaded JavaScript sources (e.g. source grep '/api/')",
    requiresTab: true,
    params: {
      action: { type: "string", required: true, position: 0, description: "Sub-command: grep" },
      pattern: { type: "string", required: true, position: 1, description: "Search pattern (string or regex)" },
      tab: { type: "string", required: false, description: "Tab ID" },
    },
  },
];

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Convert a command definition to a JSON Schema string for Hub registration.
 *
 * `tab` is a **routing parameter**: Hub maps it to `Request.tabId` instead of
 * passing it through as a business argument, and its absence is legal on the
 * wire — `ensurePageTarget()` falls back to the current target, then to the
 * first page. So it is published as a property (it has to be: a caller reading
 * the schema otherwise cannot tell that `tab_select` takes nothing *but* a
 * tab) but never as `required`, because that would reject remote calls that
 * work today and are supposed to work tomorrow.
 *
 * `ParamDef.required` has exactly one consumer — this builder — so keeping it
 * off `required` for routing tabs is purely a schema decision. Do not infer
 * from it how the CLI behaves: the CLI has its own TAB_REQUIRED_COMMANDS set
 * in packages/cli/src/index.ts, and `CommandDef.requiresTab` is currently
 * only asserted in upload.test.ts. The one command that opts out is
 * `tab_select` (`tabOperand`), where the tab is the operand rather than the
 * routing target and the daemon refuses to run without one.
 *
 * Note that `filter`-style helpers that drop parameters are exactly how this
 * went wrong before: every wire parameter must show up in `properties`. The
 * only deliberate exception is `cliOnly`, which describes flags implemented by
 * the local CLI and is not accepted by the daemon/Hub protocol.
 */
export function commandToJsonSchema(cmd: CommandDef): string {
  const properties: Record<string, Record<string, unknown>> = {};
  const required: string[] = [];
  const tabIsOperand = cmd.tabOperand === true;
  for (const [name, def] of Object.entries(cmd.params)) {
    if (def.cliOnly === true) continue;
    const prop: Record<string, unknown> = { type: def.type, description: def.description };
    if (def.default !== undefined) prop.default = def.default;
    properties[name] = prop;
    if (name === "tab" && !tabIsOperand) continue;
    if (def.required) required.push(name);
  }
  return JSON.stringify({
    type: "object",
    properties,
    ...(required.length > 0 ? { required } : {}),
    additionalProperties: true,
  });
}

/** Find a command definition by its method name. */
export function getCommand(method: string): CommandDef | undefined {
  return COMMANDS.find((c) => c.method === method);
}

/** Get all commands in a given group. */
export function getCommandsByGroup(group: CommandDef["group"]): CommandDef[] {
  return COMMANDS.filter((c) => c.group === group);
}
