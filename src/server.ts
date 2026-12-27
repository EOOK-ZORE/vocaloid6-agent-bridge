import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { BridgeRuntime, runToolSafely, stringifyPayload } from "./runtime.js";
import { handleCommand } from "./tools/command.js";
import { handleDescribe } from "./tools/describe.js";
import { BRIDGE_TOOL_NAMES, dispatchBridgeCall, type BridgeCall } from "./tools/dispatch.js";
import { handleEditor } from "./tools/editor.js";
import { handleQuery } from "./tools/query.js";
import { handleReview } from "./tools/review.js";
import { handleStatus } from "./tools/status.js";
import { BRIDGE_NAME, BRIDGE_VERSION } from "./version.js";

export type McpToolProfile = "full" | "lite";

export interface CreateServerOptions {
  /** full（默认）= 6 个聚合工具；lite = 单个 v6 工具，工具说明常驻上下文开销最小 */
  profile?: McpToolProfile;
}

export function createVocaloid6McpServer(
  runtime: BridgeRuntime = new BridgeRuntime(),
  options: CreateServerOptions = {},
): McpServer {
  const pretty = runtime.config.prettyJson;
  const toMcpTextResponse = (payload: unknown) => ({
    content: [
      {
        type: "text" as const,
        text: stringifyPayload(payload, pretty),
      },
    ],
  });

  const server = new McpServer({
    name: BRIDGE_NAME,
    version: BRIDGE_VERSION,
  });

  if (options.profile === "lite") {
    registerLiteTool(server, runtime, toMcpTextResponse);
    return server;
  }

  // 1. v6_status
  server.tool(
    "v6_status",
    "检测本机 VOCALOID6 安装与进程状态、已索引声库（注册表+模板缓存含舒适音域）、已采集 Style 预设字典、当前绑定工作副本、快照与热文件夹状态。",
    {
      includeUnindexedBuiltins: z
        .boolean()
        .optional()
        .describe("是否一并列出尚未通过模板 .vpr 采集的内置 .vtb2 声库提示（默认 true）"),
    },
    async (args) => {
      const res = await runToolSafely(() =>
        handleStatus(
          runtime,
          args.includeUnindexedBuiltins !== undefined
            ? { includeUnindexedBuiltins: args.includeUnindexedBuiltins }
            : {},
        ),
      );
      return toMcpTextResponse(res);
    },
  );

  // 2. v6_describe
  server.tool(
    "v6_describe",
    "列出聚合工具能力目录与 V6 协作铁律，或传入单个 action 名按需获取其完整参数 Schema。",
    {
      action: z
        .string()
        .min(1)
        .max(100)
        .optional()
        .describe('可选：具体动作名，如 "edit_notes"、"compose_draft"、"track_notes"'),
    },
    async (args) => {
      const res = await runToolSafely(async () => handleDescribe(args.action));
      return toMcpTextResponse(res);
    },
  );

  // 3. v6_query
  server.tool(
    "v6_query",
    "执行有界只读查询或写前探测。readOnly 上下文不可授权写入；writeIntent 会签发绑定当前 .vpr SHA-256 的 contextId。",
    {
      action: z
        .string()
        .min(1)
        .max(100)
        .describe(
          "查询动作名：project_overview / track_notes / query_curve / list_snapshots / prepare_lyrics / inspect_score",
        ),
      args: z.record(z.string(), z.unknown()).optional().describe("动作参数对象"),
      contextMode: z
        .enum(["readOnly", "writeIntent"])
        .optional()
        .describe("上下文模式：readOnly（默认）或 writeIntent（修改已有工程前必须使用）"),
      fields: z
        .array(z.string().max(100))
        .max(64)
        .optional()
        .describe("可选：仅返回顶层指定字段以压缩上下文"),
    },
    async (args) => {
      const queryParams: Parameters<typeof handleQuery>[1] = {
        action: args.action,
      };
      if (args.args !== undefined) queryParams.args = args.args;
      if (args.contextMode !== undefined) queryParams.contextMode = args.contextMode;
      if (args.fields !== undefined) queryParams.fields = args.fields;

      const res = await runToolSafely(() => handleQuery(runtime, queryParams));
      return toMcpTextResponse(res);
    },
  );

  // 4. v6_command
  server.tool(
    "v6_command",
    "受乐观锁、phoneme 写入门禁与分层本地快照保护的原子写入与生成入口（含 batch 单上下文原子事务、起稿、音符/歌词/声库/Style/aiExp/midiEffects/曲线/移调、轨道与 Part 结构管理、音频轨导入混音、.svp 等曲谱导入、和声、模板采集、声库音域配置与回滚）。",
    {
      action: z
        .string()
        .min(1)
        .max(100)
        .describe(
          "命令动作名：create_project / compose_draft / batch / add_notes / edit_notes / delete_notes / set_lyrics / set_voice / set_style / set_midi_effects / set_controllers / tune_ai_expression / transform_curve / transpose / import_score / export_score / generate_harmony / add_audio_track / remove_audio_track / set_track_mix / add_track / delete_track / create_part / rename_part / split_part / delete_part / import_template_voicebanks / configure_voicebank / rollback",
        ),
      args: z.record(z.string(), z.unknown()).optional().describe("命令参数对象"),
      contextId: z
        .string()
        .min(10)
        .max(128)
        .optional()
        .describe("修改已有 .vpr 时必需：来自 v6_query(contextMode='writeIntent') 的乐观锁指纹"),
      expectedEffect: z
        .enum(["allowAlreadySatisfied", "mustChange"])
        .optional()
        .describe("变更预期：allowAlreadySatisfied（默认）或 mustChange"),
    },
    async (args) => {
      const cmdParams: Parameters<typeof handleCommand>[1] = {
        action: args.action,
      };
      if (args.args !== undefined) cmdParams.args = args.args;
      if (args.contextId !== undefined) cmdParams.contextId = args.contextId;
      if (args.expectedEffect !== undefined) cmdParams.expectedEffect = args.expectedEffect;

      const res = await runToolSafely(() => handleCommand(runtime, cmdParams));
      return toMcpTextResponse(res);
    },
  );

  // 5. v6_review
  server.tool(
    "v6_review",
    "只读静态工程预检、热文件夹干声 WAV 轻量质检（BS.1770 LUFS/LRA）与深度“乐谱—音频”F0 音高/时值偏差分析。",
    {
      operation: z
        .enum(["preflight", "wav_basic", "watch_folder", "score_audio_align"])
        .default("preflight")
        .describe("体检模式：preflight / wav_basic / watch_folder / score_audio_align"),
      args: z.record(z.string(), z.unknown()).optional().describe("附加参数，如 projectPath / wavPath / trackIndex"),
    },
    async (args) => {
      const reviewParams: Parameters<typeof handleReview>[1] = {
        operation: args.operation,
      };
      if (args.args !== undefined) reviewParams.args = args.args;

      const res = await runToolSafely(() => handleReview(runtime, reviewParams));
      return toMcpTextResponse(res);
    },
  );

  // 6. v6_editor
  server.tool(
    "v6_editor",
    "VOCALOID6 宿主辅助：绑定工作工程、状态与窗口标题双感知冷启动打开，或精准区分目标工程（指引 File → Revert）与其他工程（指引 File → Open）。",
    {
      operation: z
        .enum(["bind_project", "open_or_reload", "revert_guide"])
        .default("open_or_reload")
        .describe("宿主辅助动作"),
      projectPath: z.string().optional().describe("可选：目标 .vpr 文件路径"),
    },
    async (args) => {
      const editorParams: Parameters<typeof handleEditor>[1] = {
        operation: args.operation,
      };
      if (args.projectPath !== undefined) editorParams.projectPath = args.projectPath;

      const res = await runToolSafely(() => handleEditor(runtime, editorParams));
      return toMcpTextResponse(res);
    },
  );

  return server;
}


/**
 * 精简模式：只注册一个 `v6` 工具，把 6 个聚合工具折叠为 tool 枚举。
 * 面向 Claude Desktop 等不能执行命令行的聊天客户端；可执行命令行的 Agent 建议直接用 CLI。
 */
function registerLiteTool(
  server: McpServer,
  runtime: BridgeRuntime,
  toMcpTextResponse: (payload: unknown) => { content: Array<{ type: "text"; text: string }> },
): void {
  server.tool(
    "v6",
    "VOCALOID6 .vpr 工程桥（精简模式）。首次使用先调 tool=describe 获取动作目录与协作铁律；describe 带 action 获取该动作参数。改已有工程：query(contextMode=writeIntent) 取 contextId → command 携带 contextId。",
    {
      tool: z.enum(BRIDGE_TOOL_NAMES).describe("status / describe / query / command / review / editor"),
      action: z
        .string()
        .max(100)
        .optional()
        .describe("query/command 动作名；review/editor 的 operation；describe 的可选动作名"),
      args: z.record(z.string(), z.unknown()).optional().describe("动作参数对象"),
      contextId: z.string().min(10).max(128).optional().describe("command 写入已有工程时必需"),
      contextMode: z.enum(["readOnly", "writeIntent"]).optional().describe("query 专用"),
      expectedEffect: z.enum(["allowAlreadySatisfied", "mustChange"]).optional().describe("command 专用"),
      fields: z.array(z.string().max(100)).max(64).optional().describe("query 专用：仅返回指定顶层字段"),
    },
    async (input) => {
      const call: BridgeCall = { tool: input.tool };
      if (input.action !== undefined) call.action = input.action;
      if (input.args !== undefined) call.args = input.args;
      if (input.contextId !== undefined) call.contextId = input.contextId;
      if (input.contextMode !== undefined) call.contextMode = input.contextMode;
      if (input.expectedEffect !== undefined) call.expectedEffect = input.expectedEffect;
      if (input.fields !== undefined) call.fields = input.fields;
      return toMcpTextResponse(await dispatchBridgeCall(runtime, call));
    },
  );
}

/** 解析 MCP 工具档位：命令行 --lite 优先，其次环境变量 V6MCP_TOOL_PROFILE=lite。 */
export function resolveServerProfile(
  argv: string[],
  env: NodeJS.ProcessEnv = process.env,
): { profile: McpToolProfile; rest: string[] } {
  const rest = argv.filter((a) => a !== "--lite" && a !== "--full");
  if (argv.includes("--lite")) return { profile: "lite", rest };
  if (argv.includes("--full")) return { profile: "full", rest };
  const fromEnv = (env.V6MCP_TOOL_PROFILE || "").trim().toLowerCase();
  return { profile: fromEnv === "lite" ? "lite" : "full", rest };
}
