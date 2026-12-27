import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  openOrGuideReload,
  type EditorEnvironmentStatus,
} from "./editor/vocaloid6.js";
import { BridgeRuntime, runToolSafely } from "./runtime.js";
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
}

interface ParsedFlags {
  positionals: string[];
  json: boolean;
  strict: boolean;
  noJaHints: boolean;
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

  const parsed: ParsedFlags = { positionals, json, strict, noJaHints, configPaths };
  if (minPitch !== undefined) parsed.minPitch = minPitch;
  if (maxPitch !== undefined) parsed.maxPitch = maxPitch;
  if (minNoteMs !== undefined) parsed.minNoteMs = minNoteMs;
  return parsed;
}

function formatHelpText(): string {
  return [
    `vocaloid6-agent-bridge CLI (v${CLI_VERSION})`,
    "",
    "Usage:",
    "  vocaloid6-agent-bridge                          Start MCP stdio server (default)",
    "  vocaloid6-agent-bridge doctor [--json] [--config <path>]",
    "  vocaloid6-agent-bridge --doctor [--json]        Environment & MCP host registration check",
    "  vocaloid6-agent-bridge preflight <file.vpr> [--min-pitch F3] [--max-pitch A5] [--no-ja-hints] [--strict] [--json]",
    "  vocaloid6-agent-bridge inspect <file.vpr|score> Inspect .vpr overview or MIDI/MusicXML/VSQX/.svp score [--json]",
    "  vocaloid6-agent-bridge open <file.vpr> [--json] Open in VOCALOID6 or print window-aware Revert/Open guidance",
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

  if (!status.ok) {
    return {
      exitCode: 1,
      stdout: `${JSON.stringify(status, null, 2)}\n`,
    };
  }

  const enrichedPayload = {
    ...status,
    data: {
      ...status.data,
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

  const runtime = options.runtime ?? new BridgeRuntime();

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
