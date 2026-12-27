import { execFile, spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { getDefaultEditorCandidates } from "../config.js";
import { BridgeError } from "../types/protocol.js";

const execFileAsync = promisify(execFile);

export interface EditorProcessInfo {
  pid: number;
  mainWindowTitle: string;
  /** 标题采集来源：win32 原生标题或 WPF 自绘标题栏 UIA TextBlock */
  titleSource?: "win32" | "uia_titlebar";
}

export interface EditorEnvironmentStatus {
  platform: NodeJS.Platform;
  installed: boolean;
  editorExe: string | null;
  editorVersion: string | null;
  isRunning: boolean;
  pids: number[];
  windowTitles: string[];
  activeWindowTitle: string | null;
}

export type EditorTargetMatchStatus =
  | "target_open"
  | "other_project_open"
  | "untitled_open"
  | "unknown";

export interface EditorTargetMatch {
  status: EditorTargetMatchStatus;
  matchedWindowTitle: string | null;
  detectedProjectLabel: string | null;
  hasUnsavedChanges: boolean;
}

export interface ParsedWindowTitle {
  projectLabel: string | null;
  hasUnsavedChanges: boolean;
  isUntitled: boolean;
}

const PRODUCT_ONLY_TITLE_RE = /^(?:VOCALOID\s*6(?:\s+Editor)?|Check\s+for\s+Updates)$/i;
const UNTITLED_LABEL_RE = /^(?:untitled|無題|无题)(?:\s*\d+)?$/i;

function normalizeTitleCompareKey(label: string): string {
  return label
    .normalize("NFC")
    .trim()
    .replace(/\.vpr$/i, "")
    .toLowerCase();
}

/**
 * 解析 VOCALOID6.exe 的 MainWindowTitle，提取工程名、未保存星号标记与是否为空白未命名工程。
 * 兼容常见格式：
 * - "song.vpr - VOCALOID6" / "*song.vpr - VOCALOID6" / "song.vpr* - VOCALOID6 Editor"
 * - "VOCALOID6 - song.vpr" / "VOCALOID6 Editor - *song"
 * - "Untitled - VOCALOID6" / "VOCALOID6"
 */
export function parseProjectNameFromWindowTitle(rawTitle: string): ParsedWindowTitle {
  const title = rawTitle.normalize("NFC").trim();
  if (!title || PRODUCT_ONLY_TITLE_RE.test(title)) {
    return { projectLabel: null, hasUnsavedChanges: false, isUntitled: false };
  }

  let candidate: string | null = null;
  const suffixMatch = /^(.*?)\s*[-–—]\s*VOCALOID\s*6(?:\s+Editor)?(?:\s*\(.*\))?$/i.exec(title);
  if (suffixMatch && suffixMatch[1]) {
    candidate = suffixMatch[1].trim();
  } else {
    const prefixMatch = /^VOCALOID\s*6(?:\s+Editor)?\s*[-–—]\s*(.+)$/i.exec(title);
    if (prefixMatch && prefixMatch[1]) {
      candidate = prefixMatch[1].trim();
    } else if (/\.vpr\b/i.test(title)) {
      candidate = title;
    }
  }

  if (!candidate) {
    return { projectLabel: null, hasUnsavedChanges: false, isUntitled: false };
  }

  let hasUnsavedChanges = false;
  if (candidate.startsWith("*")) {
    hasUnsavedChanges = true;
    candidate = candidate.slice(1).trim();
  }
  if (candidate.endsWith("*")) {
    hasUnsavedChanges = true;
    candidate = candidate.slice(0, -1).trim();
  }
  // 兼容 "song.vpr (modified)" 或 "[modified]" 等修饰
  if (/\s*[\(\[]modified[\)\]]$/i.test(candidate)) {
    hasUnsavedChanges = true;
    candidate = candidate.replace(/\s*[\(\[]modified[\)\]]$/i, "").trim();
  }

  if (!candidate) {
    return { projectLabel: null, hasUnsavedChanges, isUntitled: false };
  }

  // 若标题含完整路径则取 basename
  const baseLabel = path.win32.basename(candidate);
  const stem = baseLabel.replace(/\.vpr$/i, "").trim();
  const isUntitled = UNTITLED_LABEL_RE.test(stem);

  return {
    projectLabel: baseLabel,
    hasUnsavedChanges,
    isUntitled,
  };
}

/**
 * 将采集到的 VOCALOID6 窗口标题列表与目标 .vpr 路径比对，区分已打开目标工程 / 其他工程 / 空白工程 / 未知。
 */
export function matchWindowTitleToProject(
  windowTitles: string[],
  targetProjectPath: string,
): EditorTargetMatch {
  const targetBase = path.basename(targetProjectPath).normalize("NFC");
  const targetKey = normalizeTitleCompareKey(targetBase);

  let otherMatch: EditorTargetMatch | null = null;
  let untitledMatch: EditorTargetMatch | null = null;

  for (const raw of windowTitles) {
    const title = raw.trim();
    if (!title) continue;
    const parsed = parseProjectNameFromWindowTitle(title);
    if (!parsed.projectLabel) continue;

    if (!parsed.isUntitled) {
      const labelKey = normalizeTitleCompareKey(parsed.projectLabel);
      if (labelKey === targetKey) {
        return {
          status: "target_open",
          matchedWindowTitle: title,
          detectedProjectLabel: parsed.projectLabel,
          hasUnsavedChanges: parsed.hasUnsavedChanges,
        };
      }
      if (!otherMatch) {
        otherMatch = {
          status: "other_project_open",
          matchedWindowTitle: title,
          detectedProjectLabel: parsed.projectLabel,
          hasUnsavedChanges: parsed.hasUnsavedChanges,
        };
      }
    } else if (!untitledMatch) {
      untitledMatch = {
        status: "untitled_open",
        matchedWindowTitle: title,
        detectedProjectLabel: parsed.projectLabel,
        hasUnsavedChanges: parsed.hasUnsavedChanges,
      };
    }
  }

  if (otherMatch) return otherMatch;
  if (untitledMatch) return untitledMatch;

  return {
    status: "unknown",
    matchedWindowTitle: windowTitles.find((t) => t.trim().length > 0) ?? null,
    detectedProjectLabel: null,
    hasUnsavedChanges: false,
  };
}

/**
 * 解析 PowerShell `Get-Process -Name 'VOCALOID6' | Select-Object Id, MainWindowTitle | ConvertTo-Json` 输出。
 */
export function parseEditorProcessesJson(stdout: string): EditorProcessInfo[] {
  const trimmed = stdout.trim();
  if (!trimmed) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return [];
  }
  const items = Array.isArray(parsed) ? parsed : [parsed];
  const out: EditorProcessInfo[] = [];
  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const pid = typeof rec.Id === "number" ? rec.Id : Number.parseInt(String(rec.Id ?? ""), 10);
    if (!Number.isFinite(pid)) continue;
    const rawWinTitle = typeof rec.MainWindowTitle === "string" ? rec.MainWindowTitle.trim() : "";
    const rawUiaTitle = typeof rec.UiaTitleBar === "string" ? rec.UiaTitleBar.trim() : "";
    // VOCALOID6 6.12.0.1 采用 WPF 自绘无边框标题栏：Win32 MainWindowTitle 恒为 "VOCALOID6 Editor"，
    // 真实 "VOCALOID6 Editor - <工程名>" 位于顶栏 UIA TextBlock 中，优先采用带工程名的 UIA 标题。
    if (rawUiaTitle && (!rawWinTitle || PRODUCT_ONLY_TITLE_RE.test(rawWinTitle))) {
      out.push({ pid, mainWindowTitle: rawUiaTitle, titleSource: "uia_titlebar" });
    } else {
      const info: EditorProcessInfo = { pid, mainWindowTitle: rawWinTitle };
      if (rawWinTitle) info.titleSource = "win32";
      out.push(info);
    }
  }
  return out;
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

/**
 * 检测运行中的 VOCALOID6.exe 进程列表及其真实窗口标题（UTF-8 编码避免中日文工程名乱码）。
 * 真机实测（VOCALOID6 6.12.0.1）：由于主窗口采用 WPF 自绘标题栏，Win32 MainWindowTitle 固定为
 * "VOCALOID6 Editor"，因此当 Win32 标题仅含产品名且存在有效句柄时，自动通过只读 UIAutomation
 * 读取顶栏 TextBlock 中的真实 "VOCALOID6 Editor - <project>" 标题。
 */
export async function detectRunningEditorProcesses(): Promise<EditorProcessInfo[]> {
  if (process.platform !== "win32") {
    return [];
  }
  try {
    const psScript = [
      "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)",
      "$procs = @(Get-Process -Name 'VOCALOID6' -ErrorAction SilentlyContinue)",
      "if ($procs.Count -gt 0) {",
      "  $uiaReady = $false",
      "  try { Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes -ErrorAction Stop; $uiaReady = $true } catch {}",
      "  $out = foreach ($pr in $procs) {",
      "    $wt = if ($pr.MainWindowTitle) { [string]$pr.MainWindowTitle } else { '' }",
      "    $uiaTitle = ''",
      "    if ($uiaReady -and $pr.MainWindowHandle -ne [IntPtr]::Zero -and ($wt -eq '' -or $wt -match '^VOCALOID\\s*6(\\s+Editor)?$')) {",
      "      try {",
      "        $el = [System.Windows.Automation.AutomationElement]::FromHandle($pr.MainWindowHandle)",
      "        if ($el -ne $null) {",
      "          $cond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Text)",
      "          $texts = $el.FindAll([System.Windows.Automation.TreeScope]::Descendants, $cond)",
      "          $limit = [Math]::Min(12, $texts.Count)",
      "          for ($i = 0; $i -lt $limit; $i++) {",
      "            $nm = $texts[$i].Current.Name",
      "            if ($nm -and $nm -match 'VOCALOID\\s*6.*[-–—]') { $uiaTitle = $nm; break }",
      "          }",
      "        }",
      "      } catch {}",
      "    }",
      "    [PSCustomObject]@{ Id = $pr.Id; MainWindowTitle = $wt; UiaTitleBar = $uiaTitle }",
      "  }",
      "  ConvertTo-Json -InputObject @($out) -Compress",
      "}",
    ].join("\n");
    const { stdout } = await execFileAsync(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", psScript],
      { windowsHide: true, timeout: 6000, encoding: "utf8" },
    );
    const parsed = parseEditorProcessesJson(stdout);
    if (parsed.length > 0) {
      return parsed;
    }
  } catch {
    // 回退到 tasklist.exe 仅获取 PID
  }

  const fallbackPids = await detectRunningEditorPids();
  return fallbackPids.map((pid) => ({ pid, mainWindowTitle: "" }));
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
  const [processes, editorVersion] = await Promise.all([
    detectRunningEditorProcesses(),
    editorExe ? detectEditorFileVersion(editorExe) : Promise.resolve(null),
  ]);
  const pids = processes.map((p) => p.pid);
  const windowTitles = processes
    .map((p) => p.mainWindowTitle)
    .filter((t) => t.length > 0);

  return {
    platform: process.platform,
    installed: editorExe !== null,
    editorExe,
    editorVersion,
    isRunning: pids.length > 0,
    pids,
    windowTitles,
    activeWindowTitle: windowTitles[0] ?? null,
  };
}

export interface OpenOrReloadResult {
  actionTaken: "launched_cold" | "revert_guidance_only" | "open_other_project_guidance";
  projectPath: string;
  editorRunning: boolean;
  editorExe: string | null;
  windowMatchStatus: "not_running" | EditorTargetMatchStatus;
  activeWindowTitle: string | null;
  detectedOpenProject: string | null;
  hasUnsavedChangesInEditor: boolean;
  guidance: string;
  revertShortcutTip: string;
}

/**
 * 状态与窗口标题双感知唤起：
 * - 若 VOCALOID6 未运行：冷启动 VOCALOID6.exe <projectPath>
 * - 若 VOCALOID6 已在运行：读取 MainWindowTitle 精确区分
 *   1) 已打开目标工程 -> 指引 File → Revert（若带未保存 * 同步提醒）
 *   2) 打开了其他工程或空白工程 -> 明确指引 File → Open 打开目标工程，避免误导 Revert
 *   3) 窗口标题不可读（最小化/弹窗阻塞）-> 给出双路径安全指引
 */
export async function openOrGuideReload(
  projectPath: string,
  overrideExe?: string,
  options?: { statusOverride?: EditorEnvironmentStatus },
): Promise<OpenOrReloadResult> {
  const absPath = path.resolve(projectPath);
  try {
    await fs.access(absPath);
  } catch {
    throw new BridgeError("PROJECT_NOT_FOUND", `工程文件不存在: ${absPath}`, {
      details: { projectPath: absPath },
    });
  }

  const status = options?.statusOverride ?? (await getEditorStatus(overrideExe));
  const revertShortcutTip =
    "推荐在 VOCALOID6 的 Preferences → Shortcuts 中为 FileRevertCommand 绑定快捷键，后续每次改盘后 1 秒即可热重载。";

  if (status.isRunning) {
    const match = matchWindowTitleToProject(status.windowTitles, absPath);
    const targetName = path.basename(absPath);

    if (match.status === "target_open") {
      const unsavedNote = match.hasUnsavedChanges
        ? "（注意：窗口标题含 '*' 表示编辑器中存在未保存改动，Revert 会放弃这些界面未保存修改，如需保留请先另存。）"
        : "";
      return {
        actionTaken: "revert_guidance_only",
        projectPath: absPath,
        editorRunning: true,
        editorExe: status.editorExe,
        windowMatchStatus: "target_open",
        activeWindowTitle: match.matchedWindowTitle,
        detectedOpenProject: match.detectedProjectLabel,
        hasUnsavedChangesInEditor: match.hasUnsavedChanges,
        guidance: `检测到 VOCALOID6 已打开目标工程「${targetName}」（窗口标题：${match.matchedWindowTitle}）。请直接在 VOCALOID6 中执行 File → Revert（或按下已绑定的 FileRevertCommand 快捷键）1 秒从磁盘热重载最新 .vpr。${unsavedNote}`,
        revertShortcutTip,
      };
    }

    if (match.status === "other_project_open") {
      return {
        actionTaken: "open_other_project_guidance",
        projectPath: absPath,
        editorRunning: true,
        editorExe: status.editorExe,
        windowMatchStatus: "other_project_open",
        activeWindowTitle: match.matchedWindowTitle,
        detectedOpenProject: match.detectedProjectLabel,
        hasUnsavedChangesInEditor: match.hasUnsavedChanges,
        guidance: `检测到 VOCALOID6 当前打开的是另一工程「${match.detectedProjectLabel}」（窗口标题：${match.matchedWindowTitle}），并非目标工程「${targetName}」。此时执行 File → Revert 只会重载旧工程！请在 VOCALOID6 中执行 File → Open 选择打开：${absPath}`,
        revertShortcutTip,
      };
    }

    if (match.status === "untitled_open") {
      return {
        actionTaken: "open_other_project_guidance",
        projectPath: absPath,
        editorRunning: true,
        editorExe: status.editorExe,
        windowMatchStatus: "untitled_open",
        activeWindowTitle: match.matchedWindowTitle,
        detectedOpenProject: match.detectedProjectLabel,
        hasUnsavedChangesInEditor: match.hasUnsavedChanges,
        guidance: `检测到 VOCALOID6 当前处于空白/未命名工程（${match.matchedWindowTitle}），尚未打开目标工程「${targetName}」。请直接在 VOCALOID6 中执行 File → Open 选择打开：${absPath}`,
        revertShortcutTip,
      };
    }

    return {
      actionTaken: "revert_guidance_only",
      projectPath: absPath,
      editorRunning: true,
      editorExe: status.editorExe,
      windowMatchStatus: "unknown",
      activeWindowTitle: status.activeWindowTitle,
      detectedOpenProject: null,
      hasUnsavedChangesInEditor: false,
      guidance:
        "检测到 VOCALOID6 已在运行（单实例应用，重复启动 exe 不会重载工程），但暂未能从窗口标题识别当前工程（可能处于最小化或弹窗界面）。若当前已打开目标工程，请执行 File → Revert 1 秒热重载；若打开的是其他工程，请使用 File → Open 选择该文件。",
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
    windowMatchStatus: "not_running",
    activeWindowTitle: null,
    detectedOpenProject: null,
    hasUnsavedChangesInEditor: false,
    guidance:
      "已冷启动 VOCALOID6 打开工程文件。注意：若弹出 Check for Updates 更新提醒框，请先手动关闭弹窗后等待工程加载完成。",
    revertShortcutTip,
  };
}
