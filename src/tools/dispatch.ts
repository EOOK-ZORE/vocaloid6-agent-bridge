import { runToolSafely, type BridgeRuntime } from "../runtime.js";
import {
  BridgeError,
  type ContextMode,
  type ExpectedEffect,
  type ToolResult,
} from "../types/protocol.js";
import { handleCommand } from "./command.js";
import { handleDescribe } from "./describe.js";
import { handleEditor, type EditorParams } from "./editor.js";
import { handleQuery } from "./query.js";
import { handleReview, type ReviewParams } from "./review.js";
import { handleStatus } from "./status.js";

/**
 * 统一调用分发层：CLI 子命令与 MCP 精简模式（单工具 v6）共用同一套入口，
 * 保证三种接入方式（完整 MCP / 精简 MCP / CLI）走的是完全相同的守卫与业务逻辑。
 */

export const BRIDGE_TOOL_NAMES = [
  "status",
  "describe",
  "query",
  "command",
  "review",
  "editor",
] as const;

export type BridgeToolName = (typeof BRIDGE_TOOL_NAMES)[number];

export const REVIEW_OPERATIONS = [
  "preflight",
  "wav_basic",
  "watch_folder",
  "score_audio_align",
] as const;

export const EDITOR_OPERATIONS = ["bind_project", "open_or_reload", "revert_guide"] as const;

export interface BridgeCall {
  tool: BridgeToolName;
  /** query/command 的动作名；review/editor 的 operation；describe 的可选动作名 */
  action?: string;
  args?: Record<string, unknown>;
  contextId?: string;
  contextMode?: ContextMode;
  expectedEffect?: ExpectedEffect;
  fields?: string[];
}

export function isBridgeToolName(value: string): value is BridgeToolName {
  return (BRIDGE_TOOL_NAMES as readonly string[]).includes(value);
}

function requireAction(call: BridgeCall): string {
  const action = call.action?.trim();
  if (!action) {
    throw new BridgeError("INVALID_ARGS", `${call.tool} 需要提供 action。`, {
      recoveryHint: "先调用 describe（不带 action）查看可用动作目录。",
    });
  }
  return action;
}

async function dispatchUnsafe(
  runtime: BridgeRuntime,
  call: BridgeCall,
): Promise<ToolResult<Record<string, unknown>>> {
  const args = call.args ?? {};

  switch (call.tool) {
    case "status": {
      return handleStatus(
        runtime,
        typeof args.includeUnindexedBuiltins === "boolean"
          ? { includeUnindexedBuiltins: args.includeUnindexedBuiltins }
          : {},
      );
    }
    case "describe": {
      return handleDescribe(call.action?.trim() || undefined);
    }
    case "query": {
      const params: Parameters<typeof handleQuery>[1] = { action: requireAction(call), args };
      if (call.contextMode !== undefined) params.contextMode = call.contextMode;
      if (call.fields !== undefined && call.fields.length > 0) params.fields = call.fields;
      return handleQuery(runtime, params);
    }
    case "command": {
      const params: Parameters<typeof handleCommand>[1] = { action: requireAction(call), args };
      if (call.contextId !== undefined) params.contextId = call.contextId;
      if (call.expectedEffect !== undefined) params.expectedEffect = call.expectedEffect;
      return handleCommand(runtime, params);
    }
    case "review": {
      const operation = (call.action?.trim() || "preflight") as ReviewParams["operation"];
      if (!(REVIEW_OPERATIONS as readonly string[]).includes(operation)) {
        throw new BridgeError("INVALID_ARGS", `未知 review operation: ${operation}`, {
          details: { availableOperations: [...REVIEW_OPERATIONS] },
        });
      }
      return handleReview(runtime, { operation, args });
    }
    case "editor": {
      const operation = (call.action?.trim() || "open_or_reload") as EditorParams["operation"];
      if (!(EDITOR_OPERATIONS as readonly string[]).includes(operation)) {
        throw new BridgeError("INVALID_ARGS", `未知 editor operation: ${operation}`, {
          details: { availableOperations: [...EDITOR_OPERATIONS] },
        });
      }
      const params: EditorParams = { operation };
      if (typeof args.projectPath === "string" && args.projectPath.trim()) {
        params.projectPath = args.projectPath;
      }
      return handleEditor(runtime, params);
    }
    default: {
      const unknownTool: string = call.tool;
      throw new BridgeError("INVALID_ARGS", `未知 tool: ${unknownTool}`, {
        details: { availableTools: [...BRIDGE_TOOL_NAMES] },
      });
    }
  }
}

/** 执行一次统一调用；所有异常都会被转换为 { ok:false, error } 结构，不会抛出。 */
export function dispatchBridgeCall(
  runtime: BridgeRuntime,
  call: BridgeCall,
): Promise<ToolResult<Record<string, unknown>>> {
  return runToolSafely(() => dispatchUnsafe(runtime, call));
}
