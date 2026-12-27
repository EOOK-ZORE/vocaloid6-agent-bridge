import os from "node:os";
import path from "node:path";

export type AudioZipCompressionMode = "STORE" | "DEFLATE_FAST";

export interface BridgeConfig {
  /** 本地运行时状态目录（默认用户级目录，可由 V6MCP_STATE_DIR 指定） */
  stateDir: string;
  /** 本地快照目录 */
  snapshotsDir: string;
  /** 工程与状态并发互斥锁目录 */
  locksDir: string;
  /** 本地模板采集声库缓存文件路径 */
  voicebankCachePath: string;
  /** 热文件夹（用户手动导出干声 WAV 目录） */
  watchDir: string;
  /** 可选：显式指定 VOCALOID6.exe 路径 */
  editorExeOverride?: string;
  /** 可选：启动时默认绑定的工作工程 .vpr 路径 */
  defaultProjectPath?: string;
  /** 可选：外部可插拔作曲服务 HTTP URL（如独立部署的 MIDI-GPT 服务） */
  externalComposerUrl?: string;
  /** 可选：外部作曲服务 Bearer Token */
  externalComposerToken?: string;
  /** 单工程保留的最大本地快照数量 */
  maxSnapshotsPerProject: number;
  /** VPR 打包时 Project/Audio/* 音频条目的 ZIP 压缩策略（默认 STORE 零重压缩开销） */
  audioZipCompression: AudioZipCompressionMode;
  /** 触发轻量 JSON 分层快照的附属音频体积阈值（字节，默认 64 KiB） */
  tieredSnapshotThresholdBytes: number;
  /** 是否把 writeIntent contextId 落盘到 stateDir/contexts.json（CLI 多进程调用必需；默认关闭） */
  persistContexts: boolean;
  /** 落盘 contextId 的有效期（分钟，默认 720） */
  contextTtlMinutes: number;
  /** MCP / CLI 返回 JSON 是否缩进美化（默认 false：紧凑 JSON 节省 token） */
  prettyJson: boolean;
}

export function isTruthyEnv(value: string | undefined): boolean {
  if (!value) return false;
  return ["1", "true", "yes", "on"].includes(value.trim().toLowerCase());
}

export function getDefaultStateDir(): string {
  if (process.platform === "win32") {
    const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
    return path.join(localAppData, "vocaloid6-agent-bridge");
  }
  return path.join(os.homedir(), ".v6-bridge");
}

export function loadBridgeConfig(_cwd?: string): BridgeConfig {
  const stateDir = path.resolve(
    process.env.V6MCP_STATE_DIR || getDefaultStateDir(),
  );
  const snapshotsDir = path.resolve(
    process.env.V6MCP_SNAPSHOTS_DIR || path.join(stateDir, "snapshots"),
  );
  const locksDir = path.resolve(
    process.env.V6MCP_LOCKS_DIR || path.join(stateDir, "locks"),
  );
  const voicebankCachePath = path.resolve(
    process.env.V6MCP_VOICEBANK_CACHE || path.join(stateDir, "voicebanks.local.json"),
  );
  const watchDir = path.resolve(
    process.env.V6MCP_WATCH_DIR || path.join(stateDir, "watch"),
  );

  const parsedMax = Number.parseInt(process.env.V6MCP_MAX_SNAPSHOTS || "30", 10);
  const maxSnapshotsPerProject = Number.isFinite(parsedMax) && parsedMax > 0 ? parsedMax : 30;

  const rawZipMode = (process.env.V6MCP_AUDIO_ZIP_COMPRESSION || "STORE").trim().toUpperCase();
  const audioZipCompression: AudioZipCompressionMode =
    rawZipMode === "DEFLATE_FAST" || rawZipMode === "DEFLATE" ? "DEFLATE_FAST" : "STORE";

  const parsedTierThreshold = Number.parseInt(
    process.env.V6MCP_TIERED_SNAPSHOT_BYTES || String(64 * 1024),
    10,
  );
  const tieredSnapshotThresholdBytes =
    Number.isFinite(parsedTierThreshold) && parsedTierThreshold >= 0
      ? parsedTierThreshold
      : 64 * 1024;

  const parsedTtl = Number.parseInt(process.env.V6MCP_CONTEXT_TTL_MINUTES || "720", 10);
  const contextTtlMinutes = Number.isFinite(parsedTtl) && parsedTtl > 0 ? parsedTtl : 720;

  const config: BridgeConfig = {
    stateDir,
    snapshotsDir,
    locksDir,
    voicebankCachePath,
    watchDir,
    maxSnapshotsPerProject,
    audioZipCompression,
    tieredSnapshotThresholdBytes,
    persistContexts: isTruthyEnv(process.env.V6MCP_PERSIST_CONTEXTS),
    contextTtlMinutes,
    prettyJson: isTruthyEnv(process.env.V6MCP_PRETTY_JSON),
  };

  if (process.env.V6MCP_EDITOR_EXE) {
    config.editorExeOverride = process.env.V6MCP_EDITOR_EXE;
  }
  if (process.env.V6MCP_PROJECT_PATH) {
    config.defaultProjectPath = path.resolve(process.env.V6MCP_PROJECT_PATH);
  }
  if (process.env.V6MCP_EXTERNAL_COMPOSER_URL) {
    config.externalComposerUrl = process.env.V6MCP_EXTERNAL_COMPOSER_URL.trim();
  }
  if (process.env.V6MCP_EXTERNAL_COMPOSER_TOKEN) {
    config.externalComposerToken = process.env.V6MCP_EXTERNAL_COMPOSER_TOKEN.trim();
  }
  return config;
}

export function getDefaultEditorCandidates(): string[] {
  const pf = process.env.ProgramFiles || "C:\\Program Files";
  const pf86 = process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)";
  const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
  return [
    path.join(pf, "VOCALOID6", "Editor", "VOCALOID6.exe"),
    path.join(pf86, "VOCALOID6", "Editor", "VOCALOID6.exe"),
    path.join(localAppData, "VOCALOID6", "Editor", "VOCALOID6.exe"),
  ];
}
