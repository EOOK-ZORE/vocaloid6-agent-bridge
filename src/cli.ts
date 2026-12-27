import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  openOrGuideReload,
  type EditorEnvironmentStatus,
} from "./editor/vocaloid6.js";
import { cleanStaleLocks, inspectLocks } from "./guard/lock.js";
import { BridgeRuntime, runToolSafely, stringifyPayload } from "./runtime.js";
import {
  dispatchBridgeCall,
  isBridgeToolName,
  type BridgeCall,
  type BridgeToolName,
} from "./tools/dispatch.js";
import { handleQuery } from "./tools/query.js";
import { handleReview } from "./tools/review.js";
import { handleStatus } from "./tools/status.js";
import { BridgeError } from "./types/protocol.js";
import { BRIDGE_VERSION } from "./version.js";

export const CLI_VERSION = BRIDGE_VERSION;

export type McpConfigCheckStatus =
  | "registered_ok"
  | "registered_path_mismatch"
  | "registered_missing_entry"
  | "registered_disabled"
  | "not_registered"
  | "parse_error";

export interface McpHostConfigCandidate {
  host: string;
  configPath: string;
}

export interface McpHostRegistrationItem {
  host: string;
  configPath: string;
  status: McpConfigCheckStatus;
  serverKey?: string;
  configuredCommand?: string;
  configuredEntryPath?: string | null;
  detail: string;
}

export interface McpRegistrationReport {
  entryPath: string;
  entryExists: boolean;
  checkedExistingFiles: number;
  registeredCount: number;
  healthyCount: number;
  items: McpHostRegistrationItem[];
  diagnostics: string[];
  recommendedSnippet: Record<string, unknown>;
}

const SCORE_EXTENSIONS = new Set([
  ".mid",
  ".midi",
  ".musicxml",
  ".xml",
  ".mxl",
  ".vsqx",
  ".svp",
]);

function normalizePathForCompare(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    const stat = await fs.stat(filePath);
    return stat.isFile();
  } catch {
    return false;
  }
}

/**
 * 构建主流 MCP 宿主的常见配置文件路径候选清单（完全基于环境目录动态拼接，零硬编码私人路径）。
 */
export function getDefaultMcpHostConfigCandidates(
  cwd: string = process.cwd(),
): McpHostConfigCandidate[] {
  const home = os.homedir();
  const appData = process.env.APPDATA || path.join(home, "AppData", "Roaming");
  const xdgConfig = process.env.XDG_CONFIG_HOME || path.join(home, ".config");

  const claudeDesktopPath =
    process.platform === "win32"
      ? path.join(appData, "Claude", "claude_desktop_config.json")
      : process.platform === "darwin"
        ? path.join(home, "Library", "Application Support", "Claude", "claude_desktop_config.json")
        : path.join(xdgConfig, "Claude", "claude_desktop_config.json");

  const raw: McpHostConfigCandidate[] = [
    { host: "Antigravity", configPath: path.join(home, ".gemini", "config", "mcp_config.json") },
    { host: "Antigravity (Legacy)", configPath: path.join(home, ".gemini", "antigravity", "mcp_config.json") },
    { host: "Gemini CLI", configPath: path.join(home, ".gemini", "settings.json") },
    { host: "Claude Desktop", configPath: claudeDesktopPath },
    { host: "Claude Code (User)", configPath: path.join(home, ".claude.json") },
    { host: "Claude Code (Workspace)", configPath: path.join(cwd, ".mcp.json") },
    { host: "Cursor (User)", configPath: path.join(home, ".cursor", "mcp.json") },
    { host: "Cursor (Workspace)", configPath: path.join(cwd, ".cursor", "mcp.json") },
    { host: "VS Code (Workspace)", configPath: path.join(cwd, ".vscode", "mcp.json") },
    { host: "Windsurf", configPath: path.join(home, ".codeium", "windsurf", "mcp_config.json") },
  ];

  // 去重同路径候选
  const seen = new Set<string>();
  const deduped: McpHostConfigCandidate[] = [];
  for (const item of raw) {
    const key = normalizePathForCompare(item.configPath);
    if (!seen.has(key)) {
      seen.add(key);
      deduped.push({ host: item.host, configPath: path.resolve(item.configPath) });
    }
  }
  return deduped;
}

function extractBridgeServerEntry(
  parsed: unknown,
  expectedEntryPath: string,
): {
  serverKey: string;
  config: Record<string, unknown>;
} | null {
  if (!parsed || typeof parsed !== "object") return null;
  const root = parsed as Record<string, unknown>;
  const maps: Array<Record<string, unknown>> = [];
  if (root.mcpServers && typeof root.mcpServers === "object" && !Array.isArray(root.mcpServers)) {
    maps.push(root.mcpServers as Record<string, unknown>);
  }
  if (root.servers && typeof root.servers === "object" && !Array.isArray(root.servers)) {
    maps.push(root.servers as Record<string, unknown>);
  }

  const expectedNorm = normalizePathForCompare(expectedEntryPath);

  for (const serverMap of maps) {
    for (const [key, val] of Object.entries(serverMap)) {
      if (!val || typeof val !== "object" || Array.isArray(val)) continue;
      const cfg = val as Record<string, unknown>;
      const keyLower = key.toLowerCase();
      const cmdStr = typeof cfg.command === "string" ? cfg.command : "";
      const argsList = Array.isArray(cfg.args)
        ? cfg.args.filter((x): x is string => typeof x === "string")
        : [];

      const keyMatch =
        keyLower.includes("vocaloid6-agent-bridge") ||
        keyLower.includes("vocaloid6") ||
        keyLower === "v6-bridge" ||
        keyLower === "v6_bridge";
      const cmdMatch = cmdStr.toLowerCase().includes("vocaloid6-agent-bridge");
      const argMatch = argsList.some((arg) => {
        const lower = arg.toLowerCase();
        if (lower.includes("vocaloid6-agent-bridge")) return true;
        try {
          return normalizePathForCompare(arg) === expectedNorm;
        } catch {
          return false;
        }
      });

      if (keyMatch || cmdMatch || argMatch) {
        return { serverKey: key, config: cfg };
      }
    }
  }
  return null;
}

function detectScriptArgPath(
  cfg: Record<string, unknown>,
  configDir: string,
): string | null {
  const argsList = Array.isArray(cfg.args)
    ? cfg.args.filter((x): x is string => typeof x === "string")
    : [];
  for (const arg of argsList) {
    const trimmed = arg.trim();
    if (!trimmed || trimmed.startsWith("-")) continue;
    if (/\.(?:mjs|cjs|js|ts)$/i.test(trimmed)) {
      return path.isAbsolute(trimmed) ? path.resolve(trimmed) : path.resolve(configDir, trimmed);
    }
  }
  return null;
}

/**
 * 扫描并校验常见 MCP 宿主配置文件中的 vocaloid6-agent-bridge 注册状态。
 */
export async function inspectMcpHostRegistrations(
  entryPath: string,
  options?: {
    cwd?: string;
    extraConfigPaths?: string[];
    configCandidatesOverride?: McpHostConfigCandidate[];
  },
): Promise<McpRegistrationReport> {
  const absEntry = path.resolve(entryPath);
  const entryExists = await fileExists(absEntry);

  const candidates: McpHostConfigCandidate[] = options?.configCandidatesOverride
    ? options.configCandidatesOverride.map((c) => ({
        host: c.host,
        configPath: path.resolve(c.configPath),
      }))
    : getDefaultMcpHostConfigCandidates(options?.cwd);

  if (options?.extraConfigPaths) {
    for (const p of options.extraConfigPaths) {
      const abs = path.resolve(p);
      if (!candidates.some((c) => normalizePathForCompare(c.configPath) === normalizePathForCompare(abs))) {
        candidates.unshift({ host: "Custom (--config)", configPath: abs });
      }
    }
  }

  const items: McpHostRegistrationItem[] = [];
  const diagnostics: string[] = [];

  if (!entryExists) {
    diagnostics.push(
      `当前编译入口不存在 (${absEntry})，请先在项目目录执行 \`npm run build\` 生成 dist/src/index.js。`,
    );
  }

  for (const cand of candidates) {
    const exists = await fileExists(cand.configPath);
    if (!exists) {
      continue;
    }

    let parsed: unknown;
    try {
      const raw = await fs.readFile(cand.configPath, "utf8");
      parsed = JSON.parse(raw);
    } catch (err) {
      items.push({
        host: cand.host,
        configPath: cand.configPath,
        status: "parse_error",
        detail: `JSON 解析失败: ${(err as Error).message}`,
      });
      diagnostics.push(`${cand.host} 配置文件 (${cand.configPath}) JSON 语法无效，请检查修正。`);
      continue;
    }

    const found = extractBridgeServerEntry(parsed, absEntry);
    if (!found) {
      items.push({
        host: cand.host,
        configPath: cand.configPath,
        status: "not_registered",
        detail: "配置文件存在，但尚未注册 vocaloid6-agent-bridge MCP 服务。",
      });
      continue;
    }

    const { serverKey, config } = found;
    const configuredCommand = typeof config.command === "string" ? config.command : "";
    const configuredEntry = detectScriptArgPath(config, path.dirname(cand.configPath));

    if (config.disabled === true || config.enabled === false) {
      items.push({
        host: cand.host,
        configPath: cand.configPath,
        status: "registered_disabled",
        serverKey,
        configuredCommand,
        configuredEntryPath: configuredEntry,
        detail: `已注册为 "${serverKey}"，但处于禁用状态 (disabled=true / enabled=false)。`,
      });
      diagnostics.push(`${cand.host} 中的 "${serverKey}" 当前被禁用，如需启用请移除 disabled 标志。`);
      continue;
    }

    if (configuredEntry) {
      const configuredExists = await fileExists(configuredEntry);
      if (!configuredExists) {
        items.push({
          host: cand.host,
          configPath: cand.configPath,
          status: "registered_missing_entry",
          serverKey,
          configuredCommand,
          configuredEntryPath: configuredEntry,
          detail: `已注册为 "${serverKey}"，但入口脚本不存在: ${configuredEntry}`,
        });
        diagnostics.push(
          `${cand.host} 中的 "${serverKey}" 指向的脚本不存在 (${configuredEntry})，请执行 npm run build 或更新路径。`,
        );
        continue;
      }

      if (configuredEntry.toLowerCase().endsWith(".ts")) {
        items.push({
          host: cand.host,
          configPath: cand.configPath,
          status: "registered_path_mismatch",
          serverKey,
          configuredCommand,
          configuredEntryPath: configuredEntry,
          detail: `已注册为 "${serverKey}"，但指向 TypeScript 源文件 (${configuredEntry})，建议指向编译后的 ${absEntry}。`,
        });
        diagnostics.push(
          `${cand.host} 中的 "${serverKey}" 指向 .ts 源文件，标准 node 启动会失败，请改为 ${absEntry}。`,
        );
        continue;
      }

      if (normalizePathForCompare(configuredEntry) !== normalizePathForCompare(absEntry)) {
        items.push({
          host: cand.host,
          configPath: cand.configPath,
          status: "registered_path_mismatch",
          serverKey,
          configuredCommand,
          configuredEntryPath: configuredEntry,
          detail: `已注册为 "${serverKey}"（脚本有效），但指向另一份路径: ${configuredEntry}（当前 CLI 入口为 ${absEntry}）。`,
        });
        diagnostics.push(
          `${cand.host} 中的 "${serverKey}" 指向另一份安装路径 (${configuredEntry})；若刚迁移仓库请同步更新。`,
        );
        continue;
      }
    }

    items.push({
      host: cand.host,
      configPath: cand.configPath,
      status: "registered_ok",
      serverKey,
      configuredCommand,
      configuredEntryPath: configuredEntry,
      detail: `已正确注册为 "${serverKey}"，入口脚本校验通过。`,
    });
  }

  const registeredCount = items.filter((i) =>
    i.status === "registered_ok" ||
    i.status === "registered_path_mismatch" ||
    i.status === "registered_missing_entry" ||
    i.status === "registered_disabled",
  ).length;
  const healthyCount = items.filter((i) => i.status === "registered_ok").length;

  if (registeredCount === 0) {
    diagnostics.push(
      items.length > 0
        ? `已在本地发现 ${items.length} 份 MCP 客户端配置文件，但均未注册 vocaloid6-agent-bridge；请将下方配置片段加入所用客户端的 mcpServers 中并重载客户端。`
        : "未在常见默认位置发现 MCP 客户端配置文件；请将下方配置片段加入所用客户端的 MCP 配置中。",
    );
  } else if (healthyCount > 0) {
    const okHosts = items
      .filter((i) => i.status === "registered_ok")
      .map((i) => `${i.host} (${i.serverKey})`)
      .join("、");
    diagnostics.unshift(`MCP 挂载自检通过：已在 ${okHosts} 检测到有效的 vocaloid6-agent-bridge 注册项。`);
  }

  const recommendedSnippet = {
    mcpServers: {
      "vocaloid6-agent-bridge": {
        command: "node",
        args: [absEntry],
      },
    },
  };

  return {
    entryPath: absEntry,
    entryExists,
    checkedExistingFiles: items.length,
    registeredCount,
    healthyCount,
    items,
    diagnostics,
    recommendedSnippet,
  };
}

export interface CliExecutionResult {
  exitCode: number;
  stdout: string;
  stderr?: string;
}

export interface RunCliOptions {
  entryPath?: string;
  runtime?: BridgeRuntime;
  cwd?: string;
  configCandidatesOverride?: McpHostConfigCandidate[];
  editorStatusOverride?: EditorEnvironmentStatus;
  /** 测试注入：读取标准输入全部内容（用于 --args -） */
  readStdin?: () => Promise<string>;
}

interface ParsedFlags {
  positionals: string[];
  json: boolean;
  strict: boolean;
  noJaHints: boolean;
  cleanLocks: boolean;
  minPitch?: string;
  maxPitch?: string;
  minNoteMs?: number;
  configPaths: string[];
}

function parseCliArgs(args: string[]): ParsedFlags {
  const positionals: string[] = [];
  const configPaths: string[] = [];
  let json = false;
  let strict = false;
  let noJaHints = false;
  let cleanLocks = false;
  let minPitch: string | undefined;
  let maxPitch: string | undefined;
  let minNoteMs: number | undefined;

  for (let i = 0; i < args.length; i++) {
    const tok = args[i]!;
    if (tok === "--json") {
      json = true;
    } else if (tok === "--strict") {
      strict = true;
    } else if (tok === "--no-ja-hints") {
      noJaHints = true;
    } else if (tok === "--clean-locks") {
      cleanLocks = true;
    } else if (tok === "--min-pitch" && args[i + 1] !== undefined) {
      minPitch = args[++i]!;
    } else if (tok.startsWith("--min-pitch=")) {
      minPitch = tok.slice("--min-pitch=".length);
    } else if (tok === "--max-pitch" && args[i + 1] !== undefined) {
      maxPitch = args[++i]!;
    } else if (tok.startsWith("--max-pitch=")) {
      maxPitch = tok.slice("--max-pitch=".length);
    } else if (tok === "--min-note-ms" && args[i + 1] !== undefined) {
      const n = Number.parseFloat(args[++i]!);
      if (Number.isFinite(n)) minNoteMs = n;
    } else if (tok.startsWith("--min-note-ms=")) {
      const n = Number.parseFloat(tok.slice("--min-note-ms=".length));
      if (Number.isFinite(n)) minNoteMs = n;
    } else if (tok === "--config" && args[i + 1] !== undefined) {
      configPaths.push(args[++i]!);
    } else if (tok.startsWith("--config=")) {
      configPaths.push(tok.slice("--config=".length));
    } else if (!tok.startsWith("-")) {
      positionals.push(tok);
    }
  }

  const parsed: ParsedFlags = { positionals, json, strict, noJaHints, cleanLocks, configPaths };
  if (minPitch !== undefined) parsed.minPitch = minPitch;
  if (maxPitch !== undefined) parsed.maxPitch = maxPitch;
  if (minNoteMs !== undefined) parsed.minNoteMs = minNoteMs;
  return parsed;
}

function formatHelpText(): string {
  return [
    `vocaloid6-agent-bridge CLI (v${CLI_VERSION})`,
    "",
    "MCP Server (default when no subcommand is given):",
    "  vocaloid6-agent-bridge                          Start MCP stdio server (default, 6 tools)",
    "  vocaloid6-agent-bridge --lite                   Start MCP stdio server in lite profile (single `v6` tool)",
    "",
    "Shortcuts (for humans; add --json for structured output):",
    "  vocaloid6-agent-bridge doctor [--json] [--clean-locks] [--config <path>]",
    "  vocaloid6-agent-bridge --doctor [--json]        Environment, lock & MCP host registration check",
    "  vocaloid6-agent-bridge preflight <file.vpr> [--min-pitch F3] [--max-pitch A5] [--no-ja-hints] [--strict] [--json]",
    "  vocaloid6-agent-bridge inspect <file.vpr|score> Inspect .vpr overview or MIDI/MusicXML/VSQX/.svp score [--json]",
    "  vocaloid6-agent-bridge open <file.vpr> [--json] Open in VOCALOID6 or print window-aware Revert/Open guidance",
    "",
    "Agent CLI (six-verb JSON interface; same guards as MCP; write contexts persist across processes):",
    "  vocaloid6-agent-bridge status",
    "  vocaloid6-agent-bridge describe [--list | action [--brief]]",
    "  vocaloid6-agent-bridge query <action>   [--project p.vpr] [--write] [--fields a,b] [args]",
    "  vocaloid6-agent-bridge command <action> [--project p.vpr] --context <id> [--must-change] [args]",
    "  vocaloid6-agent-bridge review [preflight|wav_basic|watch_folder|score_audio_align] [args]",
    "  vocaloid6-agent-bridge editor [bind_project|open_or_reload|revert_guide] [--project p.vpr]",
    "",
    "  args : --args-file ops.json | --args @ops.json | --args - (stdin) | --args '<json>' | --set key=value (repeatable)",
    "  out  : --out result.json  create a new JSON file outside bridge state and print a summary",
    "         --summary          print summary only (no file)",
    "         --pretty           indent JSON output",
    "",
    "  vocaloid6-agent-bridge --help | --version",
    "",
  ].join("\n");
}

async function runDoctorCommand(
  runtime: BridgeRuntime,
  flags: ParsedFlags,
  options: RunCliOptions,
): Promise<CliExecutionResult> {
  const entryPath = options.entryPath
    ? path.resolve(options.entryPath)
    : path.resolve(fileURLToPath(new URL("./index.js", import.meta.url)));

  const regOpts: Parameters<typeof inspectMcpHostRegistrations>[1] = {};
  if (options.cwd) regOpts.cwd = options.cwd;
  if (flags.configPaths.length > 0) regOpts.extraConfigPaths = flags.configPaths;
  if (options.configCandidatesOverride) {
    regOpts.configCandidatesOverride = options.configCandidatesOverride;
  }

  const [status, mcpRegistration] = await Promise.all([
    handleStatus(runtime, { includeUnindexedBuiltins: true }),
    inspectMcpHostRegistrations(entryPath, regOpts),
  ]);

  const lockCheck = flags.cleanLocks
    ? cleanStaleLocks(runtime.config.stateDir, runtime.config.locksDir)
    : {
        inspected: inspectLocks(runtime.config.stateDir, runtime.config.locksDir),
        removed: [] as string[],
        keptActive: [] as string[],
      };

  if (!status.ok) {
    return {
      exitCode: 1,
      stdout: `${JSON.stringify(status, null, 2)}\n`,
    };
  }

  const staleLockCount = lockCheck.inspected.filter((l) => l.stale).length;
  const activeLockCount = lockCheck.inspected.filter((l) => !l.stale).length;

  const enrichedPayload = {
    ...status,
    data: {
      ...status.data,
      locks: {
        locksDir: runtime.config.locksDir,
        total: lockCheck.inspected.length,
        activeCount: activeLockCount,
        staleCount: staleLockCount,
        cleaned: flags.cleanLocks,
        removed: lockCheck.removed,
        items: lockCheck.inspected,
      },
      mcpRegistration,
    },
  };

  if (flags.json) {
    return {
      exitCode: 0,
      stdout: `${JSON.stringify(enrichedPayload, null, 2)}\n`,
    };
  }

  const data = status.data as {
    bridge: {
      version: string;
      nodeVersion: string;
      stateDir: string;
      watchDir: string;
      audioZipCompression?: string;
    };
    editor: {
      installed: boolean;
      editorExe: string | null;
      editorVersion: string | null;
      isRunning: boolean;
      pids: number[];
      activeWindowTitle?: string | null;
    };
    voicebanks: {
      usableCount: number;
      total: number;
      items: Array<{
        compID: string;
        name: string;
        usable: boolean;
        source: string;
        comfortRange?: { minNoteName?: string; maxNoteName?: string };
      }>;
    };
    stylePresets?: { total: number; cachedCount: number };
    composerProvider: { defaultEngine: string; externalConfigured: boolean; externalUrl: string | null };
    watchFolder: { dir: string; wavCount: number };
  };

  const statusTag = (s: McpConfigCheckStatus): string => {
    switch (s) {
      case "registered_ok":
        return "[OK]";
      case "registered_path_mismatch":
      case "registered_disabled":
      case "registered_missing_entry":
      case "parse_error":
        return "[WARN]";
      default:
        return "[--]";
    }
  };

  const lines: string[] = [
    `=== vocaloid6-agent-bridge doctor (v${data.bridge.version}) ===`,
    `Node.js       : ${data.bridge.nodeVersion}`,
    `VOCALOID6     : ${data.editor.installed ? `Installed (${data.editor.editorVersion ?? "unknown"})` : "NOT FOUND"}`,
    `  Exe         : ${data.editor.editorExe ?? "-"}`,
    `  Running     : ${data.editor.isRunning ? `Yes (PID: ${data.editor.pids.join(", ")})` : "No"}`,
  ];
  if (data.editor.activeWindowTitle) {
    lines.push(`  Window      : ${data.editor.activeWindowTitle}`);
  }
  lines.push(
    `Voicebanks    : ${data.voicebanks.usableCount} usable / ${data.voicebanks.total} total`,
    ...data.voicebanks.items
      .filter((v) => v.usable)
      .map((v) => {
        const rangeTag = v.comfortRange?.minNoteName && v.comfortRange?.maxNoteName
          ? ` [${v.comfortRange.minNoteName}..${v.comfortRange.maxNoteName}]`
          : "";
        return `  [OK] ${v.name} (${v.compID}) [${v.source}]${rangeTag}`;
      }),
    `Style Presets : ${data.stylePresets?.cachedCount ?? 0} cached / ${data.stylePresets?.total ?? 0} total`,
    `Audio ZIP     : ${data.bridge.audioZipCompression ?? "STORE"}`,
    `Composer      : ${data.composerProvider.defaultEngine}${data.composerProvider.externalUrl ? ` -> ${data.composerProvider.externalUrl}` : ""}`,
    `Watch Folder  : ${data.watchFolder.dir} (${data.watchFolder.wavCount} WAVs)`,
    `State Dir     : ${data.bridge.stateDir}`,
    `Locks         : ${activeLockCount} active, ${staleLockCount} stale${flags.cleanLocks ? ` (cleaned ${lockCheck.removed.length})` : ""}`,
  );
  if (lockCheck.inspected.length > 0) {
    for (const item of lockCheck.inspected) {
      const tag = item.stale
        ? (lockCheck.removed.includes(item.lockFile) ? "[CLEANED]" : "[STALE]")
        : item.alive
          ? "[ACTIVE]"
          : "[UNKNOWN]";
      const owner = item.metadata
        ? `PID=${item.metadata.pid}${item.metadata.action ? ` action=${item.metadata.action}` : ""}${item.metadata.projectPath ? ` project=${item.metadata.projectPath}` : ""}`
        : "unreadable metadata";
      lines.push(`  ${tag} ${path.basename(item.lockFile)} (${owner})`);
    }
    if (!flags.cleanLocks && staleLockCount > 0) {
      lines.push("  * Run `vocaloid6-agent-bridge doctor --clean-locks` to safely remove stale locks.");
    }
  }
  lines.push(
    "",
    `MCP Host Config Check (${mcpRegistration.healthyCount} healthy / ${mcpRegistration.registeredCount} registered / ${mcpRegistration.checkedExistingFiles} config files scanned):`,
  );

  if (mcpRegistration.items.length === 0) {
    lines.push("  [--] No known MCP client config files detected in default paths.");
  } else {
    for (const item of mcpRegistration.items) {
      lines.push(`  ${statusTag(item.status)} ${item.host}: ${item.configPath}`);
      lines.push(`       ${item.detail}`);
    }
  }

  for (const diag of mcpRegistration.diagnostics) {
    lines.push(`  * ${diag}`);
  }

  if (mcpRegistration.healthyCount === 0) {
    lines.push(
      "",
      "MCP Host Config Snippet:",
      JSON.stringify(mcpRegistration.recommendedSnippet, null, 2),
    );
  }

  lines.push(
    "",
    "Tip: Run `vocaloid6-agent-bridge preflight <file.vpr>` / `inspect <file>` / `open <file.vpr>` or `--doctor --json`.",
  );

  return {
    exitCode: 0,
    stdout: `${lines.join("\n")}\n`,
  };
}

async function runPreflightCommand(
  runtime: BridgeRuntime,
  flags: ParsedFlags,
): Promise<CliExecutionResult> {
  const target = flags.positionals[0];
  if (!target) {
    const err = {
      ok: false,
      error: {
        code: "INVALID_ARGS",
        message: "preflight 子命令需要提供目标 .vpr 文件路径，例如: vocaloid6-agent-bridge preflight song.vpr",
      },
    };
    return {
      exitCode: 1,
      stdout: flags.json ? `${JSON.stringify(err, null, 2)}\n` : "",
      stderr: flags.json ? "" : `${err.error.message}\n`,
    };
  }

  const args: Record<string, unknown> = { projectPath: path.resolve(target) };
  if (flags.minPitch !== undefined) args.minPitch = flags.minPitch;
  if (flags.maxPitch !== undefined) args.maxPitch = flags.maxPitch;
  if (flags.minNoteMs !== undefined) args.minNoteMs = flags.minNoteMs;
  if (flags.noJaHints) args.enableJaPronunciationHints = false;

  const res = await runToolSafely(() =>
    handleReview(runtime, { operation: "preflight", args }),
  );

  if (!res.ok) {
    return {
      exitCode: 1,
      stdout: flags.json ? `${JSON.stringify(res, null, 2)}\n` : "",
      stderr: flags.json ? "" : `[${res.error.code}] ${res.error.message}\n`,
    };
  }

  const report = res.data.report as {
    passed: boolean;
    errorCount: number;
    warningCount: number;
    infoCount: number;
    totalNotesChecked: number;
    summaryByCategory: Record<string, number>;
    voicebankRangesUsed: Record<string, { voiceName: string; rangeLabel: string; source: string }>;
    issues: Array<{
      severity: string;
      category: string;
      trackIndex: number;
      partIndex?: number;
      noteIndex?: number;
      bar?: number;
      message: string;
    }>;
  };

  const exitCode = !report.passed || (flags.strict && report.warningCount > 0) ? 1 : 0;

  if (flags.json) {
    return {
      exitCode,
      stdout: `${JSON.stringify(res, null, 2)}\n`,
    };
  }

  const lines: string[] = [
    `=== Preflight: ${String(res.data.projectPath)} ===`,
    `Status   : ${report.passed ? "PASSED" : "FAILED"}${flags.strict && report.warningCount > 0 ? " (strict failed on warnings)" : ""}`,
    `Checked  : ${report.totalNotesChecked} notes | ${report.errorCount} errors, ${report.warningCount} warnings, ${report.infoCount} infos`,
  ];

  const ranges = Object.values(report.voicebankRangesUsed ?? {});
  if (ranges.length > 0) {
    lines.push(
      `Ranges   : ${ranges.map((r) => `${r.voiceName} [${r.rangeLabel}] (${r.source})`).join(", ")}`,
    );
  }

  const categories = Object.entries(report.summaryByCategory ?? {});
  if (categories.length > 0) {
    lines.push(
      `Summary  : ${categories.map(([k, v]) => `${k}=${v}`).join(", ")}`,
    );
  }

  if (report.issues.length > 0) {
    lines.push("", "Issues:");
    for (const issue of report.issues) {
      const loc = [
        `T${issue.trackIndex}`,
        issue.partIndex !== undefined ? `P${issue.partIndex}` : null,
        issue.bar !== undefined ? `Bar ${issue.bar}` : null,
        issue.noteIndex !== undefined ? `Note #${issue.noteIndex}` : null,
      ]
        .filter(Boolean)
        .join(" ");
      lines.push(`  [${issue.severity.toUpperCase()}][${issue.category}] (${loc}) ${issue.message}`);
    }
  }

  return {
    exitCode,
    stdout: `${lines.join("\n")}\n`,
  };
}

async function runInspectCommand(
  runtime: BridgeRuntime,
  flags: ParsedFlags,
): Promise<CliExecutionResult> {
  const target = flags.positionals[0];
  if (!target) {
    const err = {
      ok: false,
      error: {
        code: "INVALID_ARGS",
        message: "inspect 子命令需要提供 .vpr 或曲谱路径 (.mid/.musicxml/.vsqx/.svp)，例如: vocaloid6-agent-bridge inspect song.vpr",
      },
    };
    return {
      exitCode: 1,
      stdout: flags.json ? `${JSON.stringify(err, null, 2)}\n` : "",
      stderr: flags.json ? "" : `${err.error.message}\n`,
    };
  }

  const absTarget = path.resolve(target);
  const ext = path.extname(absTarget).toLowerCase();

  if (ext === ".vpr") {
    const [overviewRes, snapRes] = await Promise.all([
      runToolSafely(() =>
        handleQuery(runtime, {
          action: "project_overview",
          contextMode: "readOnly",
          args: { projectPath: absTarget },
        }),
      ),
      runToolSafely(() =>
        handleQuery(runtime, {
          action: "list_snapshots",
          args: { projectPath: absTarget, limit: 5 },
        }),
      ),
    ]);

    if (!overviewRes.ok) {
      return {
        exitCode: 1,
        stdout: flags.json ? `${JSON.stringify(overviewRes, null, 2)}\n` : "",
        stderr: flags.json ? "" : `[${overviewRes.error.code}] ${overviewRes.error.message}\n`,
      };
    }

    const snapCount = snapRes.ok ? Number(snapRes.data.count ?? 0) : 0;
    const payload = {
      ...overviewRes,
      data: {
        ...overviewRes.data,
        snapshotCount: snapCount,
      },
    };

    if (flags.json) {
      return { exitCode: 0, stdout: `${JSON.stringify(payload, null, 2)}\n` };
    }

    const ov = overviewRes.data.overview as {
      title: string;
      version: string;
      samplingRate: number;
      bpm: number;
      timeSignatures: Array<{ bar: number; numer: number; denom: number }>;
      trackCount: number;
      totalNotes: number;
      tracks: Array<{
        trackIndex: number;
        name: string;
        typeLabel: string;
        partCount: number;
        noteCount: number;
        volumeDb: number;
        isMuted: boolean;
        audioParts?: Array<{ originalName: string; durationMs: number | null }>;
      }>;
    };
    const sizeBytes = Number(overviewRes.data.sizeBytes ?? 0);
    const sizeText =
      sizeBytes >= 1024 * 1024
        ? `${(sizeBytes / (1024 * 1024)).toFixed(2)} MB`
        : `${(sizeBytes / 1024).toFixed(1)} KiB`;
    const ts = ov.timeSignatures[0] ? `${ov.timeSignatures[0].numer}/${ov.timeSignatures[0].denom}` : "4/4";

    const lines: string[] = [
      `=== VPR Inspect: ${absTarget} ===`,
      `Title      : ${ov.title} (VPR ${ov.version}, ${sizeText})`,
      `Tempo/Sig  : ${ov.bpm} BPM | ${ts} | ${ov.samplingRate} Hz`,
      `Summary    : ${ov.trackCount} tracks, ${ov.totalNotes} notes, ${snapCount} local snapshots`,
      "Tracks:",
    ];
    for (const tr of ov.tracks) {
      const muteTag = tr.isMuted ? " [MUTED]" : "";
      const detail =
        tr.typeLabel === "audio" && tr.audioParts?.length
          ? `${tr.audioParts.length} audio clip(s): ${tr.audioParts.map((a) => `${a.originalName}${a.durationMs ? ` (${(a.durationMs / 1000).toFixed(1)}s)` : ""}`).join(", ")}`
          : `${tr.partCount} part(s), ${tr.noteCount} notes`;
      lines.push(`  #${tr.trackIndex} [${tr.typeLabel}] ${tr.name} (${tr.volumeDb} dB${muteTag}) — ${detail}`);
    }
    return { exitCode: 0, stdout: `${lines.join("\n")}\n` };
  }

  if (SCORE_EXTENSIONS.has(ext)) {
    const res = await runToolSafely(() =>
      handleQuery(runtime, {
        action: "inspect_score",
        args: { scorePath: absTarget },
      }),
    );

    if (!res.ok) {
      return {
        exitCode: 1,
        stdout: flags.json ? `${JSON.stringify(res, null, 2)}\n` : "",
        stderr: flags.json ? "" : `[${res.error.code}] ${res.error.message}\n`,
      };
    }

    if (flags.json) {
      return { exitCode: 0, stdout: `${JSON.stringify(res, null, 2)}\n` };
    }

    const rep = res.data.report as {
      format: string;
      title: string;
      bpm: number;
      timeSig: string;
      tracks: Array<{
        trackIndex: number;
        name: string;
        noteCount: number;
        pitchRangeLabel: string;
        groupCount?: number;
        customPhonemeCount?: number;
        isPolyphonic: boolean;
      }>;
      audioTracks?: Array<{ name: string; filename: string }>;
      recommendation: string;
    };

    const lines: string[] = [
      `=== Score Inspect (${rep.format.toUpperCase()}): ${absTarget} ===`,
      `Title      : ${rep.title}`,
      `Tempo/Sig  : ${rep.bpm} BPM | ${rep.timeSig}`,
      "Vocal/MIDI Tracks:",
    ];
    for (const tr of rep.tracks) {
      const extras: string[] = [];
      if (tr.groupCount && tr.groupCount > 1) extras.push(`${tr.groupCount} groups`);
      if (tr.customPhonemeCount) extras.push(`${tr.customPhonemeCount} custom phonemes`);
      if (tr.isPolyphonic) extras.push("polyphonic");
      lines.push(
        `  #${tr.trackIndex} ${tr.name}: ${tr.noteCount} notes (${tr.pitchRangeLabel})${extras.length ? ` [${extras.join(", ")}]` : ""}`,
      );
    }
    if (rep.audioTracks && rep.audioTracks.length > 0) {
      lines.push(
        `Audio Tracks (${rep.audioTracks.length}): ${rep.audioTracks.map((a) => `${a.name} (${a.filename})`).join(", ")}`,
      );
    }
    lines.push(`Recommendation: ${rep.recommendation}`);
    return { exitCode: 0, stdout: `${lines.join("\n")}\n` };
  }

  const err = new BridgeError(
    "INVALID_ARGS",
    `inspect 不支持的文件类型 "${ext || "(无扩展名)"}"，支持 .vpr / .mid / .musicxml / .xml / .mxl / .vsqx / .svp。`,
  );
  const failure = { ok: false, error: { code: err.code, message: err.message } };
  return {
    exitCode: 1,
    stdout: flags.json ? `${JSON.stringify(failure, null, 2)}\n` : "",
    stderr: flags.json ? "" : `[${err.code}] ${err.message}\n`,
  };
}

async function runOpenCommand(
  runtime: BridgeRuntime,
  flags: ParsedFlags,
  options: RunCliOptions,
): Promise<CliExecutionResult> {
  const target = flags.positionals[0];
  if (!target) {
    const err = {
      ok: false,
      error: {
        code: "INVALID_ARGS",
        message: "open 子命令需要提供目标 .vpr 文件路径，例如: vocaloid6-agent-bridge open song.vpr",
      },
    };
    return {
      exitCode: 1,
      stdout: flags.json ? `${JSON.stringify(err, null, 2)}\n` : "",
      stderr: flags.json ? "" : `${err.error.message}\n`,
    };
  }

  const res = await runToolSafely(async () => {
    const openOpts = options.editorStatusOverride
      ? { statusOverride: options.editorStatusOverride }
      : undefined;
    const out = await openOrGuideReload(
      path.resolve(target),
      runtime.config.editorExeOverride,
      openOpts,
    );
    return {
      ok: true,
      data: {
        operation: "open_or_reload",
        ...out,
      },
    };
  });

  if (!res.ok) {
    return {
      exitCode: 1,
      stdout: flags.json ? `${JSON.stringify(res, null, 2)}\n` : "",
      stderr: flags.json ? "" : `[${res.error.code}] ${res.error.message}\n`,
    };
  }

  if (flags.json) {
    return { exitCode: 0, stdout: `${JSON.stringify(res, null, 2)}\n` };
  }

  const d = res.data as {
    actionTaken: string;
    projectPath: string;
    windowMatchStatus: string;
    activeWindowTitle: string | null;
    guidance: string;
    revertShortcutTip: string;
  };
  const lines = [
    `=== VOCALOID6 Open/Reload: ${d.projectPath} ===`,
    `Action       : ${d.actionTaken}`,
    `Window Match : ${d.windowMatchStatus}${d.activeWindowTitle ? ` (${d.activeWindowTitle})` : ""}`,
    `Guidance     : ${d.guidance}`,
    `Tip          : ${d.revertShortcutTip}`,
  ];
  return { exitCode: 0, stdout: `${lines.join("\n")}\n` };
}

// ───────────────────────── Agent CLI（与 MCP 等价的读写入口） ─────────────────────────

interface AgentCliFlags {
  positionals: string[];
  argsSources: string[];
  sets: Array<[string, string]>;
  project?: string;
  contextId?: string;
  write: boolean;
  mustChange: boolean;
  view?: "summary" | "list" | "brief";
  fields?: string[];
  out?: string;
  pretty: boolean;
}

function parseAgentCliFlags(args: string[]): AgentCliFlags {
  const flags: AgentCliFlags = {
    positionals: [],
    argsSources: [],
    sets: [],
    write: false,
    mustChange: false,
    pretty: false,
  };

  const takeValue = (tok: string, name: string, i: number): [string, number] => {
    if (tok.startsWith(`${name}=`)) return [tok.slice(name.length + 1), i];
    const next = args[i + 1];
    if (next === undefined) {
      throw new BridgeError("INVALID_ARGS", `参数 ${name} 缺少取值。`);
    }
    return [next, i + 1];
  };

  for (let i = 0; i < args.length; i++) {
    const tok = args[i]!;
    const name = tok.includes("=") ? tok.slice(0, tok.indexOf("=")) : tok;
    let value: string;
    switch (name) {
      case "--args":
        [value, i] = takeValue(tok, name, i);
        flags.argsSources.push(value);
        break;
      case "--args-file":
        [value, i] = takeValue(tok, name, i);
        flags.argsSources.push(`@${value}`);
        break;
      case "--set": {
        [value, i] = takeValue(tok, name, i);
        const eq = value.indexOf("=");
        if (eq <= 0) {
          throw new BridgeError("INVALID_ARGS", `--set 需要 key=value 形式，收到: ${value}`);
        }
        flags.sets.push([value.slice(0, eq), value.slice(eq + 1)]);
        break;
      }
      case "--project":
        [value, i] = takeValue(tok, name, i);
        flags.project = value;
        break;
      case "--context":
        [value, i] = takeValue(tok, name, i);
        flags.contextId = value;
        break;
      case "--fields":
        [value, i] = takeValue(tok, name, i);
        flags.fields = value
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean);
        break;
      case "--summary":
      case "--list":
      case "--brief":
        if (flags.view || tok !== name) throw new BridgeError("INVALID_ARGS", "请选择一种输出模式。");
        flags.view = name === "--summary" ? "summary" : name === "--brief" ? "brief" : "list";
        break;
      case "--out":
        [value, i] = takeValue(tok, name, i);
        if (!value.trim() || flags.out) throw new BridgeError("INVALID_ARGS", "需要唯一的 --out 路径。");
        flags.out = value;
        break;
      case "--write":
        flags.write = true;
        break;
      case "--must-change":
        flags.mustChange = true;
        break;
      case "--pretty":
        flags.pretty = true;
        break;
      case "--json":
        // Agent CLI 恒为 JSON 输出，兼容老习惯直接忽略
        break;
      default:
        if (tok.startsWith("--")) {
          throw new BridgeError("INVALID_ARGS", `未知参数: ${tok}`, {
            recoveryHint: "运行 vocaloid6-agent-bridge --help 查看可用参数。",
          });
        }
        flags.positionals.push(tok);
    }
  }
  return flags;
}

/** --set 取值：能按 JSON 解析（数字/布尔/null/数组/对象）就按 JSON，否则视为字符串。 */
function parseSetValue(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

async function readAllStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : (chunk as Buffer));
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function loadArgsSource(
  source: string,
  options: RunCliOptions,
  cwd: string,
): Promise<Record<string, unknown>> {
  let text: string;
  let label: string;
  if (source === "-") {
    text = await (options.readStdin ?? readAllStdin)();
    label = "stdin";
  } else if (source.startsWith("@")) {
    const filePath = path.resolve(cwd, source.slice(1));
    try {
      text = await fs.readFile(filePath, "utf8");
    } catch {
      throw new BridgeError("INVALID_ARGS", `无法读取参数文件: ${filePath}`);
    }
    label = filePath;
  } else {
    text = source;
    label = "--args";
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text.replace(/^\uFEFF/, ""));
  } catch (err) {
    throw new BridgeError(
      "INVALID_ARGS",
      `参数 JSON 解析失败（来源: ${label}）: ${err instanceof Error ? err.message : String(err)}`,
      {
        recoveryHint:
          "Windows PowerShell 5.1 传给外部程序时会吞掉内联 JSON 的双引号，推荐改用 --args-file 或 --set key=value。",
      },
    );
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new BridgeError("INVALID_ARGS", `参数必须是 JSON 对象（来源: ${label}）。`);
  }
  return parsed as Record<string, unknown>;
}

/** 为 --out / --summary 模式生成紧凑摘要：数组只报长度、对象按结构提取核心指标，写意图指纹必定保留。 */
export function summarizeResultForContext(
  res: Record<string, unknown>,
  savedTo?: string,
  bytes?: number,
): Record<string, unknown> {
  const summary: Record<string, unknown> = { ok: res.ok, savedTo, bytes };
  const data = res.data;
  if (data && typeof data === "object" && !Array.isArray(data)) {
    const shape: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(data as Record<string, unknown>)) {
      if (
        key === "slice" &&
        value &&
        typeof value === "object" &&
        Array.isArray((value as Record<string, unknown>).parts)
      ) {
        const s = value as {
          trackIndex?: number;
          range?: unknown;
          truncated?: boolean;
          parts: Array<{ returnedNotes?: number }>;
        };
        const sliceSummary: Record<string, unknown> = {
          trackIndex: s.trackIndex,
          partsCount: s.parts.length,
        };
        if (s.range !== undefined) sliceSummary.range = s.range;
        if (s.truncated !== undefined) sliceSummary.truncated = s.truncated;
        if (s.parts.some((p) => typeof p.returnedNotes === "number")) {
          sliceSummary.returnedNotes = s.parts.reduce(
            (count, part) => count + (typeof part.returnedNotes === "number" ? part.returnedNotes : 0),
            0,
          );
        }
        shape[key] = sliceSummary;
      } else if (key === "overview" && value && typeof value === "object") {
        const { bpm, trackCount, totalNotes } = value as Record<string, unknown>;
        shape[key] = { bpm, trackCount, totalNotes };
      } else if (key === "diff" && value && typeof value === "object") {
        const d = value as Record<string, unknown>;
        const diffSummary: Record<string, unknown> = {
          changed: d.changed,
          summary: d.summary,
        };
        if (d.notesAdded !== undefined) diffSummary.notesAdded = d.notesAdded;
        if (d.notesRemoved !== undefined) diffSummary.notesRemoved = d.notesRemoved;
        if (d.notesModified !== undefined) diffSummary.notesModified = d.notesModified;
        if (d.fieldChanges !== undefined) diffSummary.fieldChanges = d.fieldChanges;
        if (d.nonTargetFieldChanges !== undefined) {
          diffSummary.nonTargetFieldChanges = d.nonTargetFieldChanges;
        }
        shape[key] = diffSummary;
      } else if (key === "report" && value && typeof value === "object") {
        const r = value as Record<string, unknown>;
        if (typeof r.passed === "boolean") {
          shape[key] = {
            passed: r.passed,
            errorCount: r.errorCount,
            warningCount: r.warningCount,
            infoCount: r.infoCount,
            totalNotesChecked: r.totalNotesChecked,
            summaryByCategory: r.summaryByCategory,
          };
        } else if (typeof r.integratedLufs === "number" || typeof r.peakDbfs === "number") {
          shape[key] = {
            durationSec: r.durationSec,
            integratedLufs: r.integratedLufs,
            loudnessRangeLu: r.loudnessRangeLu,
            peakDbfs: r.peakDbfs,
            clippedSampleCount: r.clippedSampleCount,
          };
        } else {
          shape[key] = `object(${Object.keys(r).length} keys)`;
        }
      } else if (key === "alignment" && value && typeof value === "object") {
        const a = value as Record<string, unknown>;
        shape[key] = {
          summary: a.summary,
          noteResultCount: Array.isArray(a.notes) ? a.notes.length : undefined,
        };
      } else if (Array.isArray(value)) {
        shape[key] = `array(${value.length})`;
      } else if (value && typeof value === "object") {
        shape[key] = `object(${Object.keys(value).length} keys)`;
      } else if (typeof value === "string" && value.length > 200) {
        shape[key] = `string(${value.length})`;
      } else {
        shape[key] = value;
      }
    }
    summary.data = shape;
  }
  if (res.warnings !== undefined) summary.warnings = res.warnings;
  if (res.nextStepHint !== undefined) summary.nextStepHint = res.nextStepHint;
  return summary;
}

// Resolve existing parent junctions, including when the output directory is new.
async function canonicalPath(file: string): Promise<string> {
  try {
    return await fs.realpath(file);
  } catch (err) {
    const parent = path.dirname(file);
    if ((err as NodeJS.ErrnoException).code !== "ENOENT" || parent === file) throw err;
    return path.join(await canonicalPath(parent), path.basename(file));
  }
}

function isSameOrInsideDir(root: string, target: string): boolean {
  const normRoot = process.platform === "win32" ? root.toLowerCase() : root;
  const normTarget = process.platform === "win32" ? target.toLowerCase() : target;
  const rel = path.relative(normRoot, normTarget);
  return !path.isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + path.sep);
}

async function prepareOutput(file: string, config: BridgeRuntime["config"]): Promise<string> {
  if (path.extname(file).toLowerCase() !== ".json" || file.slice(path.parse(file).root.length).includes(":")) {
    throw new BridgeError("INVALID_ARGS", "--out 仅支持新建 .json 文件。");
  }
  const target = await canonicalPath(file);
  for (const root of [
    config.stateDir,
    config.snapshotsDir,
    config.locksDir,
    config.watchDir,
    config.voicebankCachePath,
  ]) {
    if (isSameOrInsideDir(await canonicalPath(root), target)) {
      throw new BridgeError("INVALID_ARGS", "--out 禁止写入 Bridge 状态目录或缓存。");
    }
  }
  try {
    await fs.lstat(file);
    throw new BridgeError("INVALID_ARGS", `--out 文件已存在，请换用新文件: ${file}`);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  return target;
}

async function runAgentCliCommand(
  runtime: BridgeRuntime,
  tool: BridgeToolName,
  rest: string[],
  options: RunCliOptions,
): Promise<CliExecutionResult> {
  const cwd = options.cwd ?? process.cwd();
  let pretty = runtime.config.prettyJson;

  const fail = (err: unknown): CliExecutionResult => {
    const failure = {
      ok: false,
      error:
        err instanceof BridgeError
          ? {
              code: err.code,
              message: err.message,
              ...(err.recoveryHint ? { recoveryHint: err.recoveryHint } : {}),
            }
          : { code: "INTERNAL_ERROR", message: err instanceof Error ? err.message : String(err) },
    };
    return { exitCode: 1, stdout: `${stringifyPayload(failure, pretty)}\n` };
  };

  let call: BridgeCall;
  let flags: AgentCliFlags;
  let outPath: string | undefined;
  try {
    flags = parseAgentCliFlags(rest);
    pretty = pretty || flags.pretty;

    const args: Record<string, unknown> = {};
    for (const source of flags.argsSources) {
      Object.assign(args, await loadArgsSource(source, options, cwd));
    }
    for (const [key, raw] of flags.sets) {
      args[key] = parseSetValue(raw);
    }
    if (flags.project !== undefined) {
      args.projectPath = path.resolve(cwd, flags.project);
    }

    if (flags.positionals.length > 1) {
      throw new BridgeError(
        "INVALID_ARGS",
        `多余的位置参数: ${flags.positionals.slice(1).join(" ")}`,
        { recoveryHint: "动作参数请使用 --args-file / --set / --project 传入。" },
      );
    }

    call = { tool, args };
    if (flags.positionals[0] !== undefined) call.action = flags.positionals[0];
    if (flags.contextId !== undefined) call.contextId = flags.contextId;
    if (flags.write) call.contextMode = "writeIntent";
    if (flags.mustChange) call.expectedEffect = "mustChange";
    if (flags.fields !== undefined) call.fields = flags.fields;
    if ((flags.view === "list" && (tool !== "describe" || call.action)) ||
        (flags.view === "brief" && (tool !== "describe" || !call.action)) ||
        (flags.view && flags.out)) {
      throw new BridgeError("INVALID_ARGS", "使用 describe --list、describe <action> --brief 或单独使用 --out。");
    }
    if (flags.out) outPath = await prepareOutput(path.resolve(cwd, flags.out), runtime.config);
  } catch (err) {
    return fail(err);
  }

  const res = (await dispatchBridgeCall(runtime, call)) as unknown as Record<string, unknown>;
  const exitCode = res.ok === true ? 0 : 1;
  if (flags.view && res.ok === true) {
    const data = res.data as Record<string, unknown>;
    let result = summarizeResultForContext(res);
    if (flags.view === "list") result = { ok: true, data: data.tools };
    if (flags.view === "brief") {
      const { args, ...doc } = data.schema as Record<string, unknown>;
      delete doc.notes;
      result = { ok: true, data: { ...doc, args: Object.keys(args as object) } };
    }
    return { exitCode, stdout: stringifyPayload(result, pretty) + "\n" };
  }
  const fullText = stringifyPayload(res, pretty);

  if (outPath && res.ok === true) {
    try {
      await fs.mkdir(path.dirname(outPath), { recursive: true });
      await fs.writeFile(outPath, `${fullText}\n`, { encoding: "utf8", flag: "wx" });
    } catch (err) {
      // The action has completed. Keep its result so clients do not repeat mutations.
      const warning = `操作已成功，请勿重复执行。结果文件写出失败: ${outPath} (${String(err)})`;
      const fallback = { ...res, warnings: [...((res.warnings as string[]) ?? []), warning] };
      return { exitCode, stdout: stringifyPayload(fallback, pretty) + "\n" };
    }
    const summary = summarizeResultForContext(res, outPath, Buffer.byteLength(fullText, "utf8"));
    return { exitCode, stdout: `${stringifyPayload(summary, pretty)}\n` };
  }

  return { exitCode, stdout: `${fullText}\n` };
}

/**
 * 解析并执行轻量 CLI 子命令。
 * 若 argv 为空（默认无参启动 MCP stdio 服务），返回 null 交回调用方启动 MCP Server。
 */
export async function runCliCommand(
  argv: string[],
  options: RunCliOptions = {},
): Promise<CliExecutionResult | null> {
  if (argv.length === 0) {
    return null;
  }

  const first = argv[0]!;
  if (first === "--help" || first === "-h" || first === "help") {
    return { exitCode: 0, stdout: formatHelpText() };
  }
  if (first === "--version" || first === "-v" || first === "version") {
    return { exitCode: 0, stdout: `vocaloid6-agent-bridge v${CLI_VERSION}\n` };
  }

  // CLI 每次调用都是独立进程：开启 writeIntent 指纹落盘，使 query --write 与 command --context 可跨进程衔接
  const runtime = options.runtime ?? new BridgeRuntime({ persistContexts: true });

  if (isBridgeToolName(first)) {
    return runAgentCliCommand(runtime, first, argv.slice(1), options);
  }

  if (first === "--doctor" || first === "doctor" || argv.includes("--doctor")) {
    const rest = argv.filter((a) => a !== "--doctor" && a !== "doctor");
    const flags = parseCliArgs(rest);
    return runDoctorCommand(runtime, flags, options);
  }

  if (first === "preflight") {
    const flags = parseCliArgs(argv.slice(1));
    return runPreflightCommand(runtime, flags);
  }

  if (first === "inspect") {
    const flags = parseCliArgs(argv.slice(1));
    return runInspectCommand(runtime, flags);
  }

  if (first === "open") {
    const flags = parseCliArgs(argv.slice(1));
    return runOpenCommand(runtime, flags, options);
  }

  return {
    exitCode: 1,
    stdout: "",
    stderr: `未知 CLI 子命令或参数: ${first}\n\n${formatHelpText()}`,
  };
}
