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
    description: "Navigate to a URL, or open a blank tab (about:blank) when URL is omitted.",
    requiresTab: false,
    params: {
      url: { type: "string", required: false, position: 0, description: "URL to open (omit to open a new about:blank tab)" },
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
      diff: { type: "boolean", required: false, description: "Compare with this tab's latest compatible snapshot and return an incremental diff" },
      waitFor: { type: "string", required: false, description: "CLI-only: poll a boolean JS expression before taking the snapshot", cliOnly: true },
      waitNetworkIdle: { type: "boolean", required: false, description: "CLI-only: wait for network idle before taking the snapshot", cliOnly: true },
      timeoutMs: { type: "number", required: false, description: "CLI-only: timeout for waitFor/waitNetworkIdle in milliseconds (default 5000)", cliOnly: true },
    },
  },
  {
    method: "screenshot", group: "observe",
    description: "Take a screenshot of the current page, an element ref, or the full page and return it as a base64 data URL",
    requiresTab: true,
    params: {
      tab: { type: "string", required: true, description: "Tab short ID" },
      fullPage: { type: "boolean", required: false, description: "Capture the full scrollable page instead of just the viewport (mutually exclusive with ref)" },
      annotate: { type: "boolean", required: false, description: "Overlay numbered labels on interactive elements and return interactive refs" },
      ref: { type: "string", required: false, description: "Element ref from snapshot to clip the screenshot to (mutually exclusive with fullPage)" },
      format: { type: "string", required: false, description: "Image format: png (default), jpeg, or webp" },
      quality: { type: "number", required: false, description: "Compression quality 0-100 for jpeg/webp (ignored for png)" },
      ifChanged: { type: "boolean", required: false, description: "Compare against this tab's cached baseline PNG and skip saving when pixelChangeRatio <= threshold" },
      threshold: { type: "number", required: false, description: "Pixel change ratio threshold in [0, 1] for --if-changed (default 0)" },
    },
  },
  {
    method: "diff", group: "observe",
    description: "Visually diff the current page against a baseline PNG or compare two URLs at the pixel level",
    requiresTab: false,
    params: {
      action: { type: "string", required: true, position: 0, description: "Subcommand: screenshot or url" },
      baseline: { type: "string", required: false, description: "Local baseline PNG file path for diff screenshot (local CLI only)" },
      baselineBase64: { type: "string", required: false, description: "Base64-encoded baseline PNG payload for diff screenshot (max 16 MB)" },
      url1: { type: "string", required: false, description: "First URL to capture for diff url" },
      url2: { type: "string", required: false, description: "Second URL to capture for diff url" },
      screenshot: { type: "boolean", required: false, description: "Capture and diff screenshots for diff url" },
      output: { type: "string", required: false, description: "CLI-only: output file path for the diff PNG", cliOnly: true },
      threshold: { type: "number", required: false, description: "Pixel change ratio threshold in [0, 1] (default 0)" },
      fullPage: { type: "boolean", required: false, description: "Capture the full scrollable page instead of just the viewport" },
      ref: { type: "string", required: false, description: "Element ref from snapshot to clip diff screenshot to" },
      selector: { type: "string", required: false, description: "CSS selector to clip diff screenshot to" },
      tab: { type: "string", required: false, description: "Tab short ID (required for diff screenshot)" },
    },
  },
  {
    method: "get", group: "observe",
    description: "Get element text, attribute, count, bounding box, or page-level values (url, title)",
    requiresTab: true,
    params: {
      attribute: { type: "string", required: true, position: 0, description: "Attribute to retrieve (text/url/title/value/html/count/box or any HTML attribute name)" },
      ref: { type: "string", required: false, description: "Element ref from snapshot (optional for url/title; ref or selector for box)" },
      selector: { type: "string", required: false, description: "CSS selector (used by get count and get box)" },
      tab: { type: "string", required: true, description: "Tab short ID" },
    },
  },
  {
    method: "find", group: "observe",
    description: "Find elements by CSS, text, ARIA role, associated label, or test id; optionally perform an action on the match",
    requiresTab: true,
    params: {
      kind: { type: "string", required: true, position: 0, description: "Locator kind: css, text, role, label, or testid" },
      query: { type: "string", required: true, position: 1, description: "Locator query (CSS selector, text, role name, label text, or test id)" },
      action: { type: "string", required: false, position: 2, description: "Optional action to perform on the match: click, dblclick, hover, fill, type, check, uncheck, select, get" },
      actionArgs: { type: "object", required: false, description: "Array of arguments for the action (fill/type text, select value, get attribute); pass as a JSON array" },
      name: { type: "string", required: false, description: "Accessible-name filter for role locators" },
      exact: { type: "boolean", required: false, description: "Exact text/name match (default: case-insensitive substring)" },
      nth: { type: "number", required: false, description: "0-based match index for an action (default 0)" },
      limit: { type: "number", required: false, description: "Maximum matches returned without an action (default 50, max 500)" },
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
  {
    method: "read", group: "observe",
    description: "Extract clean readable Markdown from an active tab or fetch a URL directly with Markdown negotiation and llms.txt discovery",
    requiresTab: false,
    params: {
      url: { type: "string", required: false, position: 0, description: "URL to fetch directly without launching Chrome (omit to read active tab)" },
      tab: { type: "string", required: false, description: "Tab short ID (required when url is omitted)" },
      outline: { type: "boolean", required: false, description: "Return only the heading tree outline" },
      filter: { type: "string", required: false, description: "Keep only sections matching pattern" },
      selector: { type: "string", required: false, description: "CSS selector to scope active-tab extraction" },
      raw: { type: "boolean", required: false, description: "Return unprocessed Markdown or HTML text" },
      llms: { type: "string", required: false, description: "Discover nearest-ancestor llms.txt ('index') or llms-full.txt ('full')" },
      requireMd: { type: "boolean", required: false, description: "Fail cleanly if Markdown cannot be obtained directly" },
      timeoutMs: { type: "number", required: false, description: "Request timeout in milliseconds for direct URL fetch" },
    },
  },

  // ---------------------------------------------------------------------------
  // Interact
  // ---------------------------------------------------------------------------
  {
    method: "click", group: "interact",
    description: "Click an element by ref number from snapshot",
    requiresTab: true,
    params: {
      ref: { type: "string", required: true, position: 0, description: "Element ref from snapshot" },
      tab: { type: "string", required: true, description: "Tab short ID" },
      waitFor: { type: "string", required: false, description: "CLI-only: poll a boolean JS expression after the click", cliOnly: true },
      waitNetworkIdle: { type: "boolean", required: false, description: "CLI-only: wait for network idle after the click", cliOnly: true },
      timeoutMs: { type: "number", required: false, description: "CLI-only: timeout for waitFor/waitNetworkIdle in milliseconds (default 5000)", cliOnly: true },
    },
  },
  {
    method: "dblclick", group: "interact",
    description: "Double-click an element by ref number from snapshot",
    requiresTab: true,
    params: {
      ref: { type: "string", required: true, position: 0, description: "Element ref from snapshot" },
      button: { type: "string", required: false, description: "Mouse button: left (default), right, or middle" },
      tab: { type: "string", required: true, description: "Tab short ID" },
      waitFor: { type: "string", required: false, description: "CLI-only: poll a boolean JS expression after the dblclick", cliOnly: true },
      waitNetworkIdle: { type: "boolean", required: false, description: "CLI-only: wait for network idle after the dblclick", cliOnly: true },
      timeoutMs: { type: "number", required: false, description: "CLI-only: timeout for waitFor/waitNetworkIdle in milliseconds (default 5000)", cliOnly: true },
    },
  },
  {
    method: "drag", group: "interact",
    description: "Drag from one element ref to another (mouse press, interpolated moves, release)",
    requiresTab: true,
    params: {
      ref: { type: "string", required: true, position: 0, description: "Source element ref from snapshot" },
      targetRef: { type: "string", required: true, position: 1, description: "Target element ref from snapshot" },
      button: { type: "string", required: false, description: "Mouse button: left (default), right, or middle" },
      tab: { type: "string", required: true, description: "Tab short ID" },
    },
  },
  {
    method: "mouse", group: "interact",
    description: "Raw mouse input: move, down, up, or wheel at explicit coordinates (or the last pointer position)",
    requiresTab: true,
    params: {
      action: { type: "string", required: true, position: 0, description: "Sub-action: move, down, up, or wheel" },
      x: { type: "number", required: false, description: "Viewport x coordinate (move/down/up); defaults to last pointer x" },
      y: { type: "number", required: false, description: "Viewport y coordinate (move/down/up); defaults to last pointer y" },
      deltaX: { type: "number", required: false, description: "Horizontal wheel delta (wheel)" },
      deltaY: { type: "number", required: false, description: "Vertical wheel delta (wheel)" },
      button: { type: "string", required: false, description: "Mouse button for down/up: left (default), right, or middle" },
      tab: { type: "string", required: true, description: "Tab short ID" },
    },
  },
  {
    method: "hover", group: "interact",
    description: "Hover over an element by ref number from snapshot",
    requiresTab: true,
    params: {
      ref: { type: "string", required: true, position: 0, description: "Element ref from snapshot" },
      tab: { type: "string", required: true, description: "Tab short ID" },
    },
  },
  {
    method: "fill", group: "interact",
    description: "Clear an input field and fill it with new text",
    requiresTab: true,
    params: {
      ref: { type: "string", required: true, position: 0, description: "Element ref from snapshot" },
      text: { type: "string", required: true, position: 1, description: "Text to fill" },
      tab: { type: "string", required: true, description: "Tab short ID" },
    },
  },
  {
    method: "type", group: "interact",
    description: "Type text into an input field without clearing existing content",
    requiresTab: true,
    params: {
      ref: { type: "string", required: true, position: 0, description: "Element ref from snapshot" },
      text: { type: "string", required: true, position: 1, description: "Text to type" },
      tab: { type: "string", required: true, description: "Tab short ID" },
    },
  },
  {
    method: "check", group: "interact",
    description: "Check a checkbox element",
    requiresTab: true,
    params: {
      ref: { type: "string", required: true, position: 0, description: "Element ref from snapshot" },
      tab: { type: "string", required: true, description: "Tab short ID" },
    },
  },
  {
    method: "uncheck", group: "interact",
    description: "Uncheck a checkbox element",
    requiresTab: true,
    params: {
      ref: { type: "string", required: true, position: 0, description: "Element ref from snapshot" },
      tab: { type: "string", required: true, description: "Tab short ID" },
    },
  },
  {
    method: "select", group: "interact",
    description: "Select a value from a dropdown (select element)",
    requiresTab: true,
    params: {
      ref: { type: "string", required: true, position: 0, description: "Element ref from snapshot" },
      value: { type: "string", required: true, position: 1, description: "Option value to select" },
      tab: { type: "string", required: true, description: "Tab short ID" },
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
    description: "Scroll the page, a container selector, or scroll an element into view",
    requiresTab: true,
    params: {
      direction: { type: "string", required: true, position: 0, description: "Scroll direction (up/down/left/right) or into-view" },
      pixels: { type: "number", required: false, description: "Scroll distance in pixels (for directional scroll)", default: 300 },
      ref: { type: "string", required: false, description: "Target element ref (for scroll into-view)" },
      selector: { type: "string", required: false, description: "Target CSS selector (container for directional scroll, or element for scroll into-view)" },
      tab: { type: "string", required: true, description: "Tab short ID" },
    },
  },
  {
    method: "resize", group: "interact",
    description: "Resize the tab viewport via CDP device metrics emulation",
    requiresTab: true,
    params: {
      width: { type: "number", required: true, position: 0, description: "Viewport width in CSS pixels (positive integer)" },
      height: { type: "number", required: true, position: 1, description: "Viewport height in CSS pixels (positive integer)" },
      deviceScaleFactor: { type: "number", required: false, description: "Device scale factor / DPR (positive number, default 1)" },
      mobile: { type: "boolean", required: false, description: "Emulate mobile viewport behavior" },
      tab: { type: "string", required: true, description: "Tab short ID" },
    },
  },
  {
    method: "emulate", group: "interact",
    description: "Emulate a named device profile, mobile/touch viewport, or CSS media features (color scheme, reduced motion, media type), or clear all overrides with --reset",
    requiresTab: true,
    params: {
      device: { type: "string", required: false, description: "Named device preset (e.g. 'iPhone 15', 'Pixel 7')" },
      colorScheme: { type: "string", required: false, description: "Emulate prefers-color-scheme: light, dark, or no-preference" },
      reducedMotion: { type: "string", required: false, description: "Emulate prefers-reduced-motion: reduce or no-preference" },
      media: { type: "string", required: false, description: "Emulate CSS media type: screen or print" },
      mobile: { type: "boolean", required: false, description: "Emulate mobile viewport and touch input" },
      deviceScaleFactor: { type: "number", required: false, description: "Device scale factor / DPR (positive number)" },
      reset: { type: "boolean", required: false, description: "Clear all active emulation overrides on this tab" },
      tab: { type: "string", required: true, description: "Tab short ID" },
    },
  },
  {
    method: "clipboard", group: "interact",
    description: "Read or write clipboard text via the browser clipboard API",
    requiresTab: true,
    params: {
      action: { type: "string", required: true, position: 0, description: "Clipboard action: read or write" },
      text: { type: "string", required: false, position: 1, description: "Text to write to the clipboard (required for write)" },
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
    description: "Download a page image (by URL or img ref), click a non-image ref to capture a browser download, or wait/list browser downloads",
    requiresTab: true,
    params: {
      action: { type: "string", required: false, description: "Optional sub-command: wait or list" },
      url: { type: "string", required: false, position: 0, description: "Image URL to download (mutually exclusive with ref)" },
      ref: { type: "string", required: false, position: 0, description: "Element ref from snapshot (image currentSrc/src or click-to-download trigger); mutually exclusive with url" },
      path: { type: "string", required: false, position: 1, description: "Local output file path (required except for action=list)" },
      since: { type: "string", required: false, description: "Incremental seq threshold (number or 'last_action') for wait/list" },
      timeoutMs: { type: "number", required: false, description: "Download timeout in milliseconds (default 30000)" },
      tab: { type: "string", required: true, description: "Tab short ID" },
    },
  },
  {
    method: "pdf", group: "observe",
    description: "Print the current page to a PDF and return it as a base64 data URL",
    requiresTab: true,
    params: {
      tab: { type: "string", required: true, description: "Tab short ID" },
      landscape: { type: "boolean", required: false, description: "Use landscape orientation (default false)" },
      displayHeaderFooter: { type: "boolean", required: false, description: "Print header and footer (default false)" },
      printBackground: { type: "boolean", required: false, description: "Print background graphics and colors (default false)" },
      preferCSSPageSize: { type: "boolean", required: false, description: "Prefer the page's CSS @page size over paperWidth/paperHeight (default false)" },
      scale: { type: "number", required: false, description: "Print scale factor (default 1)" },
      paperWidth: { type: "number", required: false, description: "Paper width in inches" },
      paperHeight: { type: "number", required: false, description: "Paper height in inches" },
      marginTop: { type: "number", required: false, description: "Top margin in inches" },
      marginBottom: { type: "number", required: false, description: "Bottom margin in inches" },
      marginLeft: { type: "number", required: false, description: "Left margin in inches" },
      marginRight: { type: "number", required: false, description: "Right margin in inches" },
      pageRanges: { type: "string", required: false, description: "Page ranges to print, e.g. '1-3,5'" },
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
    description: "Open a new browser tab, optionally navigating to a URL or isolating it in a named browser context",
    requiresTab: false,
    params: {
      url: { type: "string", required: false, position: 0, description: "URL to open in the new tab (defaults to about:blank)" },
      isolatedContext: { type: "string", required: false, description: "Create the tab inside a named isolated CDP browser context" },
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
  {
    method: "session_list", group: "tab",
    description: "List active named isolated browser sessions and their tab counts",
    requiresTab: false,
    params: {},
  },
  {
    method: "session_close", group: "tab",
    description: "Close all tabs in a named session and dispose its CDP browser context",
    requiresTab: false,
    params: {
      session: { type: "string", required: true, position: 0, description: "Named session to close" },
    },
  },
  {
    method: "session_close_all", group: "tab",
    description: "Close all active named sessions and dispose their CDP browser contexts",
    requiresTab: false,
    params: {},
  },

  // ---------------------------------------------------------------------------
  // Frame
  // ---------------------------------------------------------------------------
  {
    method: "frame", group: "frame",
    description: "Switch context to an iframe by CSS selector, element ref, frame name, or frame URL",
    requiresTab: true,
    params: {
      selector: { type: "string", required: true, position: 0, description: "CSS selector, element ref (@3 / 3), frame name, or frame URL" },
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
    method: "frame_list", group: "frame",
    description: "List all frames in the tab (including same-origin, cross-origin OOPIF, and nested iframes)",
    requiresTab: true,
    params: {
      tab: { type: "string", required: true, description: "Tab short ID" },
    },
  },
  {
    method: "dialog", group: "frame",
    description: "Inspect, disarm, or arm/handle browser dialogs (alert, confirm, prompt, beforeunload)",
    requiresTab: true,
    params: {
      dialogResponse: { type: "string", required: true, position: 0, description: "Dialog action: accept, dismiss, status, or disarm", default: "accept" },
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
      rawEnvelope: { type: "boolean", required: false, description: "Return raw __pinix_site_result carrier metadata instead of unwrapping data" },
    },
  },

  // ---------------------------------------------------------------------------
  // Debug
  // ---------------------------------------------------------------------------
  {
    method: "network", group: "debug",
    description: "Inspect or manage network activity. Supports incremental queries with since, Fetch-domain route interception (with headers and resourceType), route listing, and offline emulation.",
    requiresTab: true,
    params: {
      action: { type: "string", required: false, position: 0, description: "Sub-command: requests (default), route, routes, unroute, offline, clear", default: "requests" },
      url: { type: "string", required: false, description: "URL pattern for route/unroute (e.g. \"*/api/user\"). \"*\" matches everything." },
      routeOptions: { type: "object", required: false, description: "route behaviour: {abort: boolean, body: string, status: number, headers: object, resourceType: string}. abort blocks the request; body returns it as a mock; neither just registers the rule." },
      offline: { type: "boolean", required: false, description: "Toggle offline emulation for action=offline" },
      filter: { type: "string", required: false, description: "URL substring filter for requests" },
      since: { type: "string", required: false, description: "Incremental query: 'last_action' for events since last operation, or a seq number" },
      httpMethod: { type: "string", required: false, description: "Filter by HTTP method (GET, POST, etc.)" },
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
    description: "Record and export a unified timeline of actions, navigations, network requests, console logs, and errors",
    requiresTab: false,
    params: {
      action: { type: "string", required: true, position: 0, description: "Sub-command: start, stop, status, events, body, export" },
      tab: { type: "string", required: false, description: "Tab short ID (start: trace only this tab; events: filter by tab)" },
      path: { type: "string", required: false, position: 1, description: "Output path (.zip or .json) for trace stop / trace export" },
      screenshots: { type: "boolean", required: false, description: "Capture per-action viewport PNGs during trace start" },
      snapshots: { type: "boolean", required: false, description: "Capture per-action accessibility snapshots during trace start" },
      since: { type: "string", required: false, description: "Incremental query cursor (seq number)" },
      traceType: { type: "string", required: false, description: "Filter by event type: action, request, response, navigation, console, error" },
      filter: { type: "string", required: false, description: "URL or text substring filter" },
      limit: { type: "number", required: false, description: "Max number of events to return" },
      requestId: { type: "string", required: false, description: "Request ID (for trace body)" },
      excludeStatic: { type: "boolean", required: false, description: "Exclude static assets (.js, .css, .png, etc.)" },
    },
  },
  {
    method: "record", group: "debug",
    description: "Record a browser session video (.webm or .mp4) via CDP screencast and ffmpeg",
    requiresTab: false,
    params: {
      action: { type: "string", required: true, position: 0, description: "Sub-command: start, stop, status" },
      path: { type: "string", required: false, position: 1, description: "Output video file path (.webm or .mp4) for record start" },
      cursor: { type: "boolean", required: false, description: "Render cursor/click highlight overlay during recording" },
      tab: { type: "string", required: false, description: "Tab short ID to record" },
    },
  },
  {
    method: "cookies", group: "debug",
    description: "List, get, set, delete, or clear cookies for the current page or a specified origin",
    requiresTab: true,
    params: {
      action: { type: "string", required: false, position: 0, description: "Sub-command: list (default), get, set, delete, clear" },
      name: { type: "string", required: false, position: 1, description: "Cookie name" },
      value: { type: "string", required: false, position: 2, description: "Cookie value for set" },
      tab: { type: "string", required: false, description: "Tab ID" },
      filter: { type: "string", required: false, description: "Filter by cookie name or domain (list)" },
      url: { type: "string", required: false, description: "Cookie URL used for scope and validation" },
      domain: { type: "string", required: false, description: "Cookie domain" },
      cookiePath: { type: "string", required: false, description: "Cookie path (default: /)" },
      expires: { type: "number", required: false, description: "Expiry as Unix seconds; 0 means a session cookie" },
      sameSite: { type: "string", required: false, description: "SameSite policy: strict, lax, or none" },
      secure: { type: "boolean", required: false, description: "Mark cookie secure" },
      httpOnly: { type: "boolean", required: false, description: "Mark cookie HttpOnly" },
      all: { type: "boolean", required: false, description: "Clear all browser-context cookies instead of the current origin" },
    },
  },
  {
    method: "storage", group: "debug",
    description: "List, get, set, delete, or clear localStorage/sessionStorage for the current origin",
    requiresTab: true,
    params: {
      action: { type: "string", required: true, position: 0, description: "Sub-command: list, get, set, delete, clear" },
      name: { type: "string", required: false, position: 1, description: "Storage key" },
      value: { type: "string", required: false, position: 2, description: "Storage value for set" },
      tab: { type: "string", required: false, description: "Tab ID" },
      storageType: { type: "string", required: false, description: "Storage type: local (default) or session" },
      origin: { type: "string", required: false, description: "Target origin; defaults to the current tab origin" },
    },
  },
  {
    method: "state", group: "debug",
    description: "Save or load a sensitive browser state snapshot (cookies and localStorage) in the managed snapshot directory",
    requiresTab: true,
    params: {
      action: { type: "string", required: true, position: 0, description: "Sub-command: save or load" },
      path: { type: "string", required: false, position: 1, description: "Snapshot file name or relative path under the managed state directory" },
      tab: { type: "string", required: false, description: "Tab ID" },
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
  {
    method: "auth", group: "interact",
    description: "Manage AES-256-GCM encrypted login profiles and fill credentials without exposing passwords",
    requiresTab: false,
    params: {
      action: { type: "string", required: true, position: 0, description: "Sub-command: save, login, list, delete" },
      profile: { type: "string", required: false, position: 1, description: "Auth vault profile name" },
      tab: { type: "string", required: false, description: "Tab short ID (required for auth login)" },
      noSubmit: { type: "boolean", required: false, description: "Fill credentials without submitting the login form" },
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
