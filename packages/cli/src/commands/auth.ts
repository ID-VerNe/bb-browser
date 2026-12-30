/**
 * auth command - AES-256-GCM encrypted auth vault & origin-verified login
 * Usage:
 *   bb-browser auth save <profile> --url <url> --username <user> [--password <pass>]
 *   bb-browser auth login <profile> --tab <tabId> [--no-submit]
 *   bb-browser auth list
 *   bb-browser auth delete <profile>
 */

import {
  deleteVaultProfileAsync,
  listVaultProfilesAsync,
  saveVaultProfileAsync,
  type VaultOptions,
  type Request,
  type Response,
} from "@bb-browser/shared";
import { sendCommand, type SendCommandOptions } from "../client.js";
import { CliUsageError, unwrapCommandResponse } from "../cli-errors.js";
import { emitJsonResponse } from "../json-output.js";
import type { ParsedArgs } from "../parse-args.js";
import {
  createParsedArgs,
  resolveTabId,
  type RequestBuildDefaults,
} from "../request-builder-utils.js";

const LOCAL_ONLY_AUTH_SUBCOMMANDS = new Set(["save", "list", "delete"]);

/**
 * Pure request builder for daemon-backed `auth login`.
 * Explicitly rejects local-only vault subcommands (`save`, `list`, `delete`).
 */
export function buildAuthRequest(
  parsed: ParsedArgs,
  defaults: RequestBuildDefaults = {},
): Request {
  const subcommand = parsed.args[0];
  if (!subcommand) {
    throw new CliUsageError(
      "缺少 auth 子命令",
      "用法：bb-browser auth <save|login|list|delete> ...",
    );
  }

  if (LOCAL_ONLY_AUTH_SUBCOMMANDS.has(subcommand)) {
    throw new CliUsageError(
      `批处理不支持本地凭证库子命令 "auth ${subcommand}"，请单独运行 bb-browser auth ${subcommand}`,
    );
  }

  if (subcommand !== "login") {
    throw new CliUsageError(
      `未知的 auth 子命令: ${subcommand}`,
      "用法：bb-browser auth <save|login|list|delete> ...",
    );
  }

  const profile = parsed.args[1];
  if (!profile) {
    throw new CliUsageError(
      "缺少 profile 名称",
      "用法：bb-browser auth login <profile> --tab <tabId> [--no-submit]",
    );
  }

  const tabId = resolveTabId(parsed, defaults);
  if (defaults.mode !== "batch" && !tabId) {
    throw new CliUsageError(
      "Missing --tab. Run 'bb-browser tab list' to see open tabs.",
    );
  }

  return {
    method: "auth",
    action: "login",
    profile,
    ...(tabId !== undefined ? { tabId } : {}),
    ...(parsed.flags.noSubmit ? { noSubmit: true } : {}),
  };
}

export interface AuthCommandOptions {
  json?: boolean;
  tabId?: string;
  url?: string;
  username?: string;
  password?: string;
  usernameSelector?: string;
  passwordSelector?: string;
  submitSelector?: string;
  noSubmit?: boolean;
  /** Test seams. */
  vaultOptions?: VaultOptions;
  readPasswordFromStdin?: () => Promise<string>;
  send?: (request: Request) => Promise<Response>;
  ensure?: () => Promise<void>;
}

async function defaultReadPasswordFromStdin(): Promise<string> {
  if (process.stdin.isTTY) {
    throw new CliUsageError(
      "缺少密码参数",
      "请通过 --password <pass>、BB_AUTH_PASSWORD 环境变量或标准输入提供密码",
    );
  }
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
  }
  return Buffer.concat(chunks).toString("utf8").replace(/\r?\n$/, "");
}

export async function authCommand(
  args: string[],
  options: AuthCommandOptions = {},
): Promise<void> {
  const subcommand = args[0];

  if (!subcommand) {
    throw new CliUsageError(
      "缺少 auth 子命令",
      "用法：bb-browser auth <save|login|list|delete> ...",
    );
  }

  switch (subcommand) {
    case "save": {
      const profile = args[1];
      if (!profile) {
        throw new CliUsageError(
          "缺少 profile 名称",
          "用法：bb-browser auth save <profile> --url <url> --username <user> [--password <pass>]",
        );
      }
      if (!options.url) {
        throw new CliUsageError(
          "缺少 --url 参数",
          "用法：bb-browser auth save <profile> --url <url> --username <user> [--password <pass>]",
        );
      }
      if (!options.username) {
        throw new CliUsageError(
          "缺少 --username 参数",
          "用法：bb-browser auth save <profile> --url <url> --username <user> [--password <pass>]",
        );
      }

      let password = options.password ?? process.env.BB_AUTH_PASSWORD;
      if (password === undefined) {
        const readStdin = options.readPasswordFromStdin ?? defaultReadPasswordFromStdin;
        password = await readStdin();
      }
      if (!password) {
        throw new CliUsageError("密码不能为空");
      }

      const summary = await saveVaultProfileAsync(
        {
          name: profile,
          url: options.url,
          username: options.username,
          password,
          usernameSelector: options.usernameSelector,
          passwordSelector: options.passwordSelector,
          submitSelector: options.submitSelector,
        },
        options.vaultOptions,
      );

      if (options.json) {
        emitJsonResponse(
          {
            result: {
              authResult: {
                profile: summary.name,
                origin: summary.origin,
                username: summary.username,
              },
              authProfiles: [summary],
            },
          },
          { pretty: true },
        );
      } else {
        console.log(`已保存凭证配置: ${summary.name} (${summary.origin})`);
      }
      return;
    }

    case "list": {
      const profiles = await listVaultProfilesAsync(options.vaultOptions);
      if (options.json) {
        emitJsonResponse(
          {
            result: { authProfiles: profiles },
          },
          { pretty: true },
        );
      } else if (profiles.length === 0) {
        console.log("当前没有已保存的认证配置。");
      } else {
        console.log(`已保存的认证配置（共 ${profiles.length} 个）：`);
        for (const p of profiles) {
          console.log(`  ${p.name}  origin=${p.origin}  user=${p.username}`);
        }
      }
      return;
    }

    case "delete": {
      const profile = args[1];
      if (!profile) {
        throw new CliUsageError(
          "缺少 profile 名称",
          "用法：bb-browser auth delete <profile>",
        );
      }
      const deleted = await deleteVaultProfileAsync(profile, options.vaultOptions);
      if (!deleted) {
        throw new Error(`Auth profile "${profile}" not found`);
      }
      if (options.json) {
        emitJsonResponse(
          {
            result: {
              authResult: {
                profile,
                deleted: true,
              },
            },
          },
          { pretty: true },
        );
      } else {
        console.log(`已删除认证配置: ${profile}`);
      }
      return;
    }

    case "login": {
      const request = buildAuthRequest(
        createParsedArgs("auth", args, {
          tab: options.tabId,
          noSubmit: options.noSubmit,
        }),
        { mode: "standalone" },
      );
      const profile = request.profile!;

      const send =
        options.send ??
        ((request: Request, sendOptions?: SendCommandOptions) =>
          sendCommand(request, { ...sendOptions, ensure: options.ensure }));
      const response = await send(request);
      const result = unwrapCommandResponse(response, "auth login failed", { json: options.json });

      if (options.json) {
        emitJsonResponse(response, { pretty: true });
      } else {
        const origin = result.authResult?.origin ?? "";
        const submitted = result.authResult?.submitted ? "并已提交" : "（未提交）";
        console.log(`已使用凭证 "${profile}" 填充登录表单 (${origin}) ${submitted}`);
      }
      return;
    }

    default:
      throw new CliUsageError(
        `未知的 auth 子命令: ${subcommand}`,
        "用法：bb-browser auth <save|login|list|delete> ...",
      );
  }
}
