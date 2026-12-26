/**
 * @bb-browser/shared
 * 共享类型和工具函数
 */

export {
  type ActionType,
  type AuthProfileSummary,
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
  type SessionInfo,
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
  type DaemonHttpErrorDetails,
  type DaemonInfo,
  DAEMON_DIR,
  DAEMON_JSON,
  DaemonHttpError,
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
  type CdpEndpoint,
  type DevToolsActivePortFilesOptions,
  type TryDevToolsActivePortOptions,
  type TryDevToolsActivePortSyncOptions,
  type WhichOnPathOptions,
  defaultDevToolsActivePortFiles,
  isLocalHost,
  parseDevToolsActivePort,
  tryDevToolsActivePort,
  tryDevToolsActivePortSync,
  whichOnPath,
} from "./cdp-discovery.js";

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
  type PinixSiteResultCarrier,
  isPinixSiteResultCarrier,
  unwrapPinixSiteResult,
} from "./pinix-carrier.js";

export {
  SITE_SCAN_CONCURRENCY,
  type SiteArgDef,
  type SiteMeta,
  type SiteCatalogDirs,
  type ResolvedSiteCatalogDirs,
  type FindSiteOptions,
  resolveSiteCatalogDirs,
  mapWithConcurrency,
  parseSiteMetaContent,
  parseSiteMeta,
  scanSites,
  getAllSites,
  isValidDirectSiteName,
  resolveDirectSitePath,
  findSite,
} from "./site-catalog.js";

export {
  type SiteWrapperOptions,
  buildSiteAdapterScript,
  buildOpenClawAdapterFn,
} from "./site-wrapper.js";

export {
  SESSION_NAME_PATTERN,
  MAX_SESSION_NAME_LENGTH,
  validateSessionName,
  resolveSessionName,
} from "./session.js";

export {
  VAULT_FILE_NAME,
  type VaultProfile,
  type VaultProfileSummary,
  type SaveVaultProfileInput,
  type VaultOptions,
  validateProfileName,
  normalizeProfileUrl,
  resolveVaultDir,
  resolveVaultPath,
  assertStrictPosixFileMode,
  encryptVaultPayload,
  decryptVaultPayload,
  saveVaultProfile,
  getVaultProfile,
  listVaultProfiles,
  deleteVaultProfile,
} from "./auth-vault.js";
