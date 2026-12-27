import { execFile, spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { getDefaultEditorCandidates } from "../config.js";
import { BridgeError } from "../types/protocol.js";

const execFileAsync = promisify(execFile);

export interface EditorEnvironmentStatus {
  platform: NodeJS.Platform;
  installed: boolean;
  editorExe: string | null;
  editorVersion: string | null;
  isRunning: boolean;
  pids: number[];
}

export async function detectEditorExe(overridePath?: string): Promise<string | null> {
  const candidates = overridePath
    ? [overridePath, ...getDefaultEditorCandidates()]
    : getDefaultEditorCandidates();

  for (const candidate of candidates) {
    try {
      const stat = await fs.stat(candidate);
      if (stat.isFile()) {
        return candidate;
      }
    } catch {
      // ignore
    }
  }
  return null;
}

export async function detectRunningEditorPids(): Promise<number[]> {
  if (process.platform !== "win32") {
    return [];
  }
  try {
    const { stdout } = await execFileAsync(
      "tasklist.exe",
      ["/FI", "IMAGENAME eq VOCALOID6.exe", "/FO", "CSV", "/NH"],
      { windowsHide: true, timeout: 4000 },
    );
    const pids: number[] = [];
    for (const line of stdout.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed.toLowerCase().startsWith('"vocaloid6.exe"')) continue;
      const cols = trimmed.split('","');
      const pidStr = (cols[1] ?? "").replace(/"/g, "");
      const pid = Number.parseInt(pidStr, 10);
      if (Number.isFinite(pid)) {
        pids.push(pid);
      }
    }
    return pids;
  } catch {
    return [];
  }
}

export async function detectEditorFileVersion(editorExe: string): Promise<string | null> {
  if (process.platform !== "win32") {
    return null;
  }
  try {
    const escaped = editorExe.replace(/'/g, "''");
    const { stdout } = await execFileAsync(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        `(Get-Item -LiteralPath '${escaped}').VersionInfo.ProductVersion`,
      ],
      { windowsHide: true, timeout: 5000 },
    );
    const ver = stdout.trim();
    return ver.length > 0 ? ver : null;
  } catch {
    return null;
  }
}

export async function getEditorStatus(overrideExe?: string): Promise<EditorEnvironmentStatus> {
  const editorExe = await detectEditorExe(overrideExe);
  const [pids, editorVersion] = await Promise.all([
    detectRunningEditorPids(),
    editorExe ? detectEditorFileVersion(editorExe) : Promise.resolve(null),
  ]);
  return {
    platform: process.platform,
    installed: editorExe !== null,
    editorExe,
    editorVersion,
    isRunning: pids.length > 0,
    pids,
  };
}

export interface OpenOrReloadResult {
  actionTaken: "launched_cold" | "revert_guidance_only";
  projectPath: string;
  editorRunning: boolean;
  editorExe: string | null;
  guidance: string;
  revertShortcutTip: string;
}

/**
 * 状态感知唤起：
 * - 若 VOCALOID6 未运行：冷启动 VOCALOID6.exe <projectPath>
 * - 若 VOCALOID6 已在运行：因单实例重复调用会静默退出，直接返回 File → Revert 热重载指引
 */
export async function openOrGuideReload(
  projectPath: string,
  overrideExe?: string,
): Promise<OpenOrReloadResult> {
  const absPath = path.resolve(projectPath);
  try {
    await fs.access(absPath);
  } catch {
    throw new BridgeError("PROJECT_NOT_FOUND", `工程文件不存在: ${absPath}`, {
      details: { projectPath: absPath },
    });
  }

  const status = await getEditorStatus(overrideExe);
  const revertShortcutTip =
    "推荐在 VOCALOID6 的 Preferences → Shortcuts 中为 FileRevertCommand 绑定快捷键，后续每次改盘后 1 秒即可热重载。";

  if (status.isRunning) {
    return {
      actionTaken: "revert_guidance_only",
      projectPath: absPath,
      editorRunning: true,
      editorExe: status.editorExe,
      guidance:
        "检测到 VOCALOID6 已在运行（单实例应用，重复启动 exe 不会重载工程）。请直接在 VOCALOID6 中执行 File → Revert（或按下已绑定的 FileRevertCommand 快捷键）从磁盘 1 秒热重载最新 .vpr；若当前打开的是另一工程，请使用 File → Open 选择该文件。",
      revertShortcutTip,
    };
  }

  if (!status.editorExe) {
    throw new BridgeError("EDITOR_UNAVAILABLE", "未检测到本机 VOCALOID6.exe 安装路径。", {
      recoveryHint: "可通过环境变量 V6MCP_EDITOR_EXE 指定 VOCALOID6.exe 路径，或手动在 VOCALOID6 中打开该 .vpr 文件。",
    });
  }

  const child = spawn(status.editorExe, [absPath], {
    detached: true,
    stdio: "ignore",
    windowsHide: false,
  });
  child.unref();

  return {
    actionTaken: "launched_cold",
    projectPath: absPath,
    editorRunning: true,
    editorExe: status.editorExe,
    guidance:
      "已冷启动 VOCALOID6 打开工程文件。注意：若弹出 Check for Updates 更新提醒框，请先手动关闭弹窗后等待工程加载完成。",
    revertShortcutTip,
  };
}
