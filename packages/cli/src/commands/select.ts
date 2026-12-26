/**
 * select 命令 - 在下拉框中选择选项
 */

import type { Request, Response } from "@bb-browser/shared";
import { sendCommand } from "../client.js";
import { unwrapCommandResponse } from "../cli-errors.js";
import { ensureDaemon } from "../daemon-manager.js";
import { emitJsonResponse } from "../json-output.js";
import { parseRef } from "../ref-utils.js";

export interface SelectOptions {
  json?: boolean;
  tabId?: string | number;
  /** Test seams — production uses the real daemon client and discovery. */
  send?: (request: Request) => Promise<Response>;
  ensure?: () => Promise<void>;
}

export async function selectCommand(
  ref: string,
  value: string,
  options: SelectOptions = {}
): Promise<void> {
  if (!ref) throw new Error("缺少 ref 参数");
  if (value === undefined || value === null) throw new Error("缺少 value 参数");

  const ensure = options.ensure ?? ensureDaemon;
  await ensure();

  const request: Request = {
    method: "select",
    ref: parseRef(ref),
    value,
    tabId: options.tabId,
  };

  const send = options.send ?? sendCommand;
  const response: Response = await send(request);
  const result = unwrapCommandResponse(response, "select failed");

  if (options.json) {
    emitJsonResponse(response, { pretty: true });
  } else {
    const selectedValue = result.value ?? value;
    console.log(`已选择: "${selectedValue}"`);
  }
}
