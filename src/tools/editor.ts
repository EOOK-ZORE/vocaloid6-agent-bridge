import fs from "node:fs/promises";
import path from "node:path";
import { openOrGuideReload } from "../editor/vocaloid6.js";
import { okResult, type BridgeRuntime } from "../runtime.js";
import { BridgeError, type ToolResult } from "../types/protocol.js";
import { computeFileSha256 } from "../vpr/archive.js";

export interface EditorParams {
  operation: "bind_project" | "open_or_reload" | "revert_guide";
  projectPath?: string;
}

export async function handleEditor(
  runtime: BridgeRuntime,
  params: EditorParams,
): Promise<ToolResult<Record<string, unknown>>> {
  if (params.operation === "revert_guide") {
    return okResult({
      operation: "revert_guide",
      workflow: [
        "1. 准备让 AI 修改前：在 VOCALOID6 按 Ctrl+S 保存当前最新进度。",
        "2. AI 通过 v6_query(writeIntent) 读取并经 v6_command 原子写盘（自动保存本地快照）。",
        "3. AI 改盘完成后：在 VOCALOID6 直接触发 File → Revert 即可 1 秒从磁盘热重载，无需重启编辑器。",
      ],
      shortcutSetup:
        "在 VOCALOID6 菜单打开 Preferences → Shortcuts，搜索 FileRevertCommand 并为其绑定顺手的快捷键（例如 Ctrl+Shift+R）。",
      warning:
        "单实例提示：VOCALOID6 运行中重复执行 VOCALOID6.exe <vpr> 会静默退出，不会重载工程，请务必使用 File → Revert。",
    });
  }

  if (params.operation === "bind_project") {
    if (!params.projectPath) {
      return okResult({
        operation: "bind_project",
        activeProjectPath: runtime.activeProjectPath,
      });
    }
    const absPath = path.resolve(params.projectPath);
    try {
      await fs.access(absPath);
    } catch {
      throw new BridgeError("PROJECT_NOT_FOUND", `工程文件不存在: ${absPath}`, {
        details: { projectPath: absPath },
      });
    }
    runtime.activeProjectPath = absPath;
    const sha = await computeFileSha256(absPath);
    await runtime.watchStore.recordActiveProjectRevision(absPath, sha);
    return okResult({
      operation: "bind_project",
      activeProjectPath: runtime.activeProjectPath,
      fileSha256: sha,
    });
  }

  if (params.operation === "open_or_reload") {
    const projectPath = runtime.resolveProjectPath(params.projectPath);
    const result = await openOrGuideReload(projectPath, runtime.config.editorExeOverride);
    runtime.activeProjectPath = result.projectPath;
    return okResult({
      operation: "open_or_reload",
      ...result,
    });
  }

  throw new BridgeError("INVALID_ARGS", `v6_editor 不支持 operation: ${String(params.operation)}`);
}
