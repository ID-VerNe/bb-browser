/**
 * @bb-browser/shared
 * 共享类型和工具函数
 */

export {
  type ActionType,
  type ConsoleMessageInfo,
  type DaemonStatus,
  type JSErrorInfo,
  type NetworkRequestInfo,
  type RefInfo,
  type Request,
  type Response,
  type ResponseData,
  type ResponseError,
  type RootChainStep,
  type SnapshotData,
  type TabInfo,
  type TraceEntry,
  type TraceAction,
  type TraceRequest,
  type TraceResponse,
  type TraceNavigation,
  type TraceStatus,
} from "./protocol.js";

export {
  BUILD_VERSION,
  COMMAND_TIMEOUT,
  DAEMON_HOST,
  DAEMON_PORT,
  MAX_TIMEOUT_MS,
  PROTOCOL_VERSION,
  SSE_HEARTBEAT_INTERVAL,
  SSE_MAX_RECONNECT_ATTEMPTS,
  SSE_RECONNECT_DELAY,
  formatEvalTimeoutMessage,
} from "./constants.js";

export {
  type CommandDef,
  type ParamDef,
  COMMANDS,
  commandToJsonSchema,
  getCommand,
  getCommandsByGroup,
} from "./commands.js";

export {
  MODIFIER_BITS,
  formatModifierTypoError,
  parseKeyCombo,
  type ModifierName,
  type ModifierTypo,
  type ParsedKeyCombo,
} from "./key-combo.js";

export {
  type DaemonInfo,
  DAEMON_DIR,
  DAEMON_JSON,
  DaemonTimeoutError,
  readDaemonJson,
  isProcessAlive,
  httpJson,
} from "./daemon-client.js";

export {
  type BrowserPlatform,
  type BrowserProbe,
  type BrowserResolveDeps,
  browserProbes,
  resolveSystemBrowser,
} from "./browser-paths.js";

export {
  ALLOWED_SCHEMES_ANY_SOURCE,
  ALLOWED_SCHEMES_LOCAL_ONLY,
  DENIED_SCHEMES,
  HOST_PORT_PATTERN,
  KNOWN_SCHEMES,
  SCHEME_PATTERN,
  normalizeNavigationUrl,
  parseUrlScheme,
  stripUrlIgnoredChars,
} from "./url-normalization.js";

export {
  type ComposeSiteScriptOptions,
  type GetAllSitesOptions,
  type SiteArgDef,
  type SiteDirectories,
  type SiteMeta,
  composeSiteScript,
  findMatchingSites,
  getAllSites,
  getRegistrableDomain,
  getSiteDirectories,
  isSiteAdapterFile,
  matchSiteDomain,
  normalizeHostname,
  parseSiteMeta,
  readSiteHelperScript,
  scanSites,
  stripSiteMeta,
  stripWww,
} from "./site-adapter.js";
