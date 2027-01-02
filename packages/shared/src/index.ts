/**
 * @bb-browser/shared
 * 共享类型和工具函数
 */

export {
  type ActionType,
  type AuthProfileSummary,
  type BatchRequest,
  type BrowserStateSnapshot,
  type CookieInfo,
  type StateOrigin,
  type StateSnapshotResult,
  type StorageEntry,
  type BatchResponse,
  type BatchStepResult,
  type ConsoleMessageInfo,
  type DownloadEntry,
  type DownloadedFileInfo,
  type FindMatch,
  type FindLocatorKind,
  type FindResult,
  type FrameListEntry,
  type InitScriptInfo,
  type JSErrorInfo,
  type MouseButton,
  type NetworkRequestInfo,
  type NetworkRouteInfo,
  type ReadOutlineItem,
  type RecordStatus,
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
  type TraceConsole,
  type TraceError,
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
  DEFAULT_BATCH_MAX_TIMEOUT_MS,
  MAX_TIMEOUT_MS,
  MIN_NODE_VERSION,
  PROTOCOL_VERSION,
  formatEvalTimeoutMessage,
} from "./constants.js";

export {
  type CommandDef,
  type ParamDef,
  COMMANDS,
  commandToJsonSchema,
  getCommand,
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
  type DaemonStartupPhase,
  type DaemonStartupStatus,
  DAEMON_DIR,
  DAEMON_JSON,
  DAEMON_LOG,
  DAEMON_STARTUP_IN_PROGRESS,
  DaemonHttpError,
  DaemonTimeoutError,
  isDaemonStartupInProgress,
  readDaemonJson,
  isProcessAlive,
  httpJson,
} from "./daemon-client.js";

export {
  type BrowserKind,
  type BrowserProbe,
  type BrowserResolveDeps,
  browserProbes,
  browserProbesForKind,
  resolveBrowserForKind,
  resolveSystemBrowser,
} from "./browser-paths.js";

export {
  type CdpEndpoint,
  type CdpProtocol,
  type ChromiumUserDataRoot,
  type DevToolsActivePortFilesOptions,
  type ManagedLaunchFlagsLike,
  type ParsedProxyConfig,
  type TryDevToolsActivePortOptions,
  type TryDevToolsActivePortSyncOptions,
  type WhichOnPathOptions,
  computeCdpAuthHash,
  defaultChromiumUserDataRoots,
  defaultDevToolsActivePortFiles,
  formatHostForUrl,
  hasManagedLaunchFlags,
  isLocalHost,
  parseCdpHeaders,
  parseCdpUrl,
  parseDevToolsActivePort,
  parseProxyConfig,
  redactCdpUrl,
  redactSensitiveText,
  tryDevToolsActivePort,
  tryDevToolsActivePortSync,
  validateExecutablePath,
  whichOnPath,
} from "./cdp-discovery.js";

export {
  SNAPSHOT_CACHE_DIRS,
  SNAPSHOT_LOCK_FILES,
  SNAPSHOT_OWNER_FILE,
  SQLITE_STATE_FILES,
  type DiscoverChromeProfilesOptions,
  type DiscoveredChromeProfile,
  type ProfileSnapshot,
  type PruneOrphanedSnapshotsOptions,
  type ResolvedProfileSpec,
  type SnapshotOwnerMetadata,
  createProfileSnapshot,
  discoverChromeProfiles,
  expandProfilePath,
  getProfileSnapshotsDir,
  isProfilePath,
  isSnapshotDirectory,
  parseLocalStateProfiles,
  pruneOrphanedProfileSnapshots,
  removeProfileSnapshot,
  resolveProfileSpec,
  writeSnapshotOwner,
} from "./chrome-profiles.js";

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
  type ParsedContentBoundary,
  parseContentBoundary,
  rewrapContentBoundary,
} from "./content-boundary.js";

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
  matchSiteSearch,
  isValidDirectSiteName,
  resolveDirectSitePath,
  findSite,
  validateSiteArgs,
} from "./site-catalog.js";

export {
  type SiteWrapperOptions,
  buildSiteAdapterScript,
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
  saveVaultProfileAsync,
  getVaultProfileAsync,
  listVaultProfilesAsync,
  deleteVaultProfileAsync,
} from "./auth-vault.js";

export {
  MAX_REGEX_PATTERN_LENGTH,
  hasUnsafeRegex,
  isLiteralRegexPattern,
  validateSafeRegexPattern,
} from "./safe-regex.js";

export {
  DEFAULT_READ_MAX_BYTES,
  DEFAULT_READ_MAX_REDIRECTS,
  DEFAULT_READ_TIMEOUT_MS,
  type FetchReadableUrlOptions,
  type FetchReadableUrlResult,
  type HtmlToMarkdownOptions,
  type PostProcessReadOptions,
  type PostProcessReadResult,
  type ReadContentSource,
  type ReadableExtractionResult,
  buildLlmsCandidateUrls,
  buildMarkdownFallbackUrl,
  decodeHtmlEntities,
  extractMarkdownOutline,
  extractReadableMarkdown,
  fetchReadableUrl,
  filterMarkdownSections,
  formatOutline,
  htmlToMarkdown,
  normalizeDirectReadUrl,
  normalizeMarkdown,
  postProcessReadContent,
} from "./read.js";

export {
  type LoadedInitScript,
  parseInitScriptsEnv,
  normalizeInitScriptPath,
  loadInitScriptSync,
  loadInitScriptAsync,
} from "./init-scripts.js";
