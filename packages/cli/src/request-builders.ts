/**
 * Central registry mapping every daemon-backed CLI command name to its pure,
 * synchronous request builder.
 *
 * Both standalone CLI command handlers (via each module's `build*Request`) and
 * `tokensToBatchRequest` in `commands/batch.ts` share this single source of
 * truth so flag parsing, validation, normalization, and subcommand dispatch
 * never drift between standalone and batch execution.
 */

import { validateSessionName, type Request } from "@bb-browser/shared";
import { CliUsageError } from "./cli-errors.js";
import type { ParsedArgs } from "./parse-args.js";
import {
  rejectBatchOnlyFlags,
  type CommandRequestBuilder,
  type RequestBuildDefaults,
} from "./request-builder-utils.js";
import { buildAuthRequest } from "./commands/auth.js";
import { buildCheckRequest, buildUncheckRequest } from "./commands/check.js";
import { buildClickRequest } from "./commands/click.js";
import { buildDblclickRequest } from "./commands/dblclick.js";
import { buildDragRequest } from "./commands/drag.js";
import { buildMouseRequest } from "./commands/mouse.js";
import { buildClipboardRequest } from "./commands/clipboard.js";
import { buildCloseRequest } from "./commands/close.js";
import { buildConsoleRequest } from "./commands/console.js";
import { buildCookiesRequest } from "./commands/cookies.js";
import { buildDialogRequest } from "./commands/dialog.js";
import { buildDownloadRequest } from "./commands/download.js";
import { buildErrorsRequest } from "./commands/errors.js";
import { buildEvalRequest } from "./commands/eval.js";
import { buildFillRequest } from "./commands/fill.js";
import { buildFrameRequest } from "./commands/frame.js";
import { buildGetRequest } from "./commands/get.js";
import { buildFindRequest } from "./commands/find.js";
import { buildGotoRequest } from "./commands/goto.js";
import { buildHoverRequest } from "./commands/hover.js";
import { buildInitScriptRequest } from "./commands/init-script.js";
import { buildBackRequest, buildForwardRequest, buildReloadRequest } from "./commands/nav.js";
import { buildNetworkRequest } from "./commands/network.js";
import { buildOpenRequest } from "./commands/open.js";
import { buildPressRequest } from "./commands/press.js";
import { buildReadRequest } from "./commands/read.js";
import { buildRecordRequest } from "./commands/record.js";
import { buildPdfRequest } from "./commands/pdf.js";
import { buildScreenshotRequest } from "./commands/screenshot.js";
import { buildScrollRequest } from "./commands/scroll.js";
import { buildResizeRequest } from "./commands/resize.js";
import { buildEmulateRequest } from "./commands/emulate.js";
import { buildSelectRequest } from "./commands/select.js";
import { buildSessionRequest } from "./commands/session.js";
import { buildSnapshotRequest } from "./commands/snapshot.js";
import { buildSourceRequest } from "./commands/source.js";
import { buildStateRequest } from "./commands/state.js";
import { buildStorageRequest } from "./commands/storage.js";
import { buildTabRequest } from "./commands/tab.js";
import { buildTraceRequest } from "./commands/trace.js";
import { buildTypeRequest } from "./commands/type.js";
import { buildUploadRequest } from "./commands/upload.js";

export type { CommandRequestBuilder, RequestBuildDefaults };

/**
 * Map of CLI command name -> pure `Request` builder.
 */
export const COMMAND_REQUEST_BUILDERS: Readonly<Record<string, CommandRequestBuilder>> = {
  open: buildOpenRequest,
  goto: buildGotoRequest,
  back: buildBackRequest,
  forward: buildForwardRequest,
  reload: buildReloadRequest,
  close: buildCloseRequest,
  snap: buildSnapshotRequest,
  screenshot: buildScreenshotRequest,
  pdf: buildPdfRequest,
  get: buildGetRequest,
  read: buildReadRequest,
  find: buildFindRequest,
  eval: buildEvalRequest,
  click: buildClickRequest,
  dblclick: buildDblclickRequest,
  drag: buildDragRequest,
  mouse: buildMouseRequest,
  hover: buildHoverRequest,
  fill: buildFillRequest,
  type: buildTypeRequest,
  check: buildCheckRequest,
  uncheck: buildUncheckRequest,
  select: buildSelectRequest,
  press: buildPressRequest,
  scroll: buildScrollRequest,
  resize: buildResizeRequest,
  emulate: buildEmulateRequest,
  clipboard: buildClipboardRequest,
  upload: buildUploadRequest,
  download: buildDownloadRequest,
  tab: buildTabRequest,
  session: buildSessionRequest,
  frame: buildFrameRequest,
  dialog: buildDialogRequest,
  network: buildNetworkRequest,
  console: buildConsoleRequest,
  errors: buildErrorsRequest,
  trace: buildTraceRequest,
  record: buildRecordRequest,
  cookies: buildCookiesRequest,
  storage: buildStorageRequest,
  state: buildStateRequest,
  source: buildSourceRequest,
  "init-script": buildInitScriptRequest,
  auth: buildAuthRequest,
};

/**
 * Build a daemon `Request` from parsed CLI arguments using the shared registry.
 */
export function buildCommandRequest(
  parsed: ParsedArgs,
  defaults?: RequestBuildDefaults,
): Request {
  const cmd = parsed.command;
  if (!cmd) {
    throw new CliUsageError("缺少命令名称");
  }

  rejectBatchOnlyFlags(cmd, parsed, defaults);

  const builder = COMMAND_REQUEST_BUILDERS[cmd];
  if (!builder) {
    throw new CliUsageError(`批处理不支持未知命令 "${cmd}"`);
  }

  const request = builder(parsed, defaults);

  if (parsed.flags.session !== undefined) {
    let validatedSession: string;
    try {
      validatedSession = validateSessionName(parsed.flags.session);
    } catch (error) {
      throw new CliUsageError(
        error instanceof Error ? error.message : String(error),
      );
    }
    if (request.session !== undefined && request.session !== validatedSession) {
      throw new CliUsageError(
        `Conflicting session targets: command targets session "${request.session}" but --session specified "${validatedSession}"`,
      );
    }
    request.session = validatedSession;
  }

  return request;
}
