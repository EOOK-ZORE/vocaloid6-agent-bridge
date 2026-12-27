import os from "node:os";
import path from "node:path";

export interface BridgeConfig {
  /** 本地运行时状态目录（默认项目工作目录下 .v6-bridge 或由 V6MCP_STATE_DIR 指定） */
  stateDir: string;
  /** 本地快照目录 */
  snapshotsDir: string;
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
}

export function loadBridgeConfig(cwd: string = process.cwd()): BridgeConfig {
  const stateDir = path.resolve(
    process.env.V6MCP_STATE_DIR || path.join(cwd, ".v6-bridge"),
  );
  const snapshotsDir = path.resolve(
    process.env.V6MCP_SNAPSHOTS_DIR || path.join(stateDir, "snapshots"),
  );
  const voicebankCachePath = path.resolve(
    process.env.V6MCP_VOICEBANK_CACHE || path.join(stateDir, "voicebanks.local.json"),
  );
  const watchDir = path.resolve(
    process.env.V6MCP_WATCH_DIR || path.join(stateDir, "watch"),
  );

  const parsedMax = Number.parseInt(process.env.V6MCP_MAX_SNAPSHOTS || "30", 10);
  const maxSnapshotsPerProject = Number.isFinite(parsedMax) && parsedMax > 0 ? parsedMax : 30;

  const config: BridgeConfig = {
    stateDir,
    snapshotsDir,
    voicebankCachePath,
    watchDir,
    maxSnapshotsPerProject,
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
