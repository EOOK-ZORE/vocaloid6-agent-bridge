# 使用说明与接入模式选型指南

[English](usage-guide.md) | [简体中文](usage-guide_CN.md)

本文说明**如何在 Agent CLI、精简 MCP（Lite）与完整 MCP（Full）之间做出选择**，解释为何“随手多挂一个 MCP”会给 Agent 带来额外负担，并提供完整的接入配置与 VOCALOID6 日常协作步骤。

---

## 1. 为什么优先推荐 Agent CLI？（正确理解 MCP 带来的负担）

三种接入模式共用同一套分发层、乐观锁、`phoneme` 门禁与分层快照，核心功能完全一致；真正的区别在于**它们会给 AI Agent 增加多少上下文与调度负担**。

给宿主额外注册一个 MCP 服务并不是零成本的：

1. **常驻上下文开销（即使在做无关任务也会消耗）**
   - 一旦在宿主中注册了 MCP，在不支持延迟加载（lazy-load）的客户端里，每次对话都会把这批工具 Schema 注入上下文——哪怕你当下只是在写代码、改文档或闲聊。
   - 按 [milestone-v1.2.md](milestone-v1.2.md) 中 `o200k_base` 实测：**完整 MCP** 工具定义约占 `1,191` Token，**精简 MCP** 约占 `314` Token，而 **Skill + Agent CLI** 的常驻开销为 **`0`**（仅当真正处理 VOCALOID6 任务时按需读取 `SKILL.md`）。
2. **工具列表膨胀、注意力分散与常驻进程负担**
   - 宿主挂载的 MCP 越多，Agent 面临的候选工具列表越长，越容易分散注意力、增加选错工具或无效试探的概率；同时每个 MCP 还会增加一个本地常驻子进程的启动与维护成本。
3. **避免同时重复挂载 Skill + CLI 和 MCP**
   - 对已经具备终端权限的 Agent，装好 `Skill + CLI` 就具备全部能力；此时再额外挂上 MCP 不会带来新功能，反而会扩大工具面，甚至让 Agent 在 CLI 和 MCP 之间来回摇摆。
   - 如果 MCP 进程未开启 `V6MCP_PERSIST_CONTEXTS=1` 或未共享 `V6MCP_STATE_DIR`，两边签发的 `contextId` 还会互不相认，平白增加排错成本。
4. **大结果回流上下文 vs. 本地脚本消费（真正的大头）**
   - 工具定义只是相对较小的一部分，真正容易撑爆上下文的是**整轨音符 JSON 直接进入对话历史**。在 v1.2 对 625 音符真实工程的基线测试中，未裁剪的全量前后读取在 MCP 下合计约 `233k` Token，而 CLI 配合 `--out` 落盘与本地脚本统计仅约 `4.2k` Token。
   - **客观补充**：v1.2 已新增服务端减负三件套（`noteFields` 字段投影、`where` 条件过滤 + `dryRun` 预览、写后结构化 `diff` 核对），纯 MCP 场景的常规精修负担已大幅下降。但在需要**全曲自定义统计、跨轨批量核对、或结合 Python/Node 对参考干声/伴奏 WAV 做深度分析**时，Agent CLI + 本地脚本依然拥有不可替代的低负担优势。

### 选型速查表

| 你使用的 Agent 宿主 | 推荐模式 | 是否需要配置 MCP？ |
| --- | --- | --- |
| 支持终端的 Agent（Antigravity、Claude Code、Codex、Cursor、Windsurf、Gemini CLI） | **Skill + Agent CLI** | **不需要** — 保持 0 常驻上下文，避免重复工具路径 |
| 无终端权限的纯 MCP 客户端（如 Claude Desktop） | **精简 MCP（`--lite`）** | **需要** — 仅暴露 1 个 `v6` 工具，常驻负担最小 |
| 希望在 UI 按职责分列工具，或所用模型对单聚合工具路由不够稳定的纯 MCP 客户端 | **完整 MCP** | **需要** — 暴露 6 个按职责聚合的工具（`v6_status` .. `v6_editor`） |

---

## 2. 方式一：Skill + Agent CLI 接入（推荐）

### 第一步：编译并注册全局命令

```powershell
npm install
npm run build
npm link
vocaloid6-agent-bridge doctor
```

执行 `npm link` 后，全局命令 `vocaloid6-agent-bridge` 可在任意歌曲目录直接运行，无需反复拼接源码仓库路径。

### 第二步：为 Agent 安装 Skill

将仓库中的 `skills/vocaloid6-agent-bridge/` 目录（包含 [SKILL.md](../skills/vocaloid6-agent-bridge/SKILL.md) 与按需参考页 [references/workflows.md](../skills/vocaloid6-agent-bridge/references/workflows.md)）复制或软链接到宿主的 Skills 目录，例如：

- **通用 Skills 目录**：`%USERPROFILE%\.agents\skills\vocaloid6-agent-bridge`
- **各宿主专用 Skills 目录**：按 Claude Code / Codex / Cursor / Antigravity 各自的 skills 目录放入整个 `vocaloid6-agent-bridge` 文件夹。

Skill 安装完毕且 `vocaloid6-agent-bridge doctor` 自检通过后，**无需再配置 MCP** 即可直接使用。

### Windows PowerShell 5.1 传参提示

Windows PowerShell 5.1 在向外部原生程序传参时会吞掉内联 JSON 中的双引号。手工或由 Agent 调用 CLI 时：

- 复杂参数优先使用 `--args-file ops.json` 或 `--args -`（通过 stdin 传入）。
- 简单标量或字段参数可用 `--set key=value`（例如 `--set trackIndex=0 --set barStart=1 --set barEnd=8`）。

---

## 3. 方式二：MCP (`stdio`) 接入（仅无终端客户端按需启用）

仅当你的客户端无法运行终端命令（或明确需要纯 MCP 集成）时启用。

### 选项 A：精简 MCP（MCP 宿主优先推荐）

只暴露 1 个 `v6(tool, action, args)` 入口工具（约 `314` Token），完整支持 `noteFields`、`where`、`dryRun` 与 `diff`：

```json
{
  "mcpServers": {
    "vocaloid6-agent-bridge": {
      "command": "node",
      "args": [
        "C:/path/to/vocaloid6-agent-bridge/dist/src/index.js",
        "--lite"
      ]
    }
  }
}
```

> 也可以不传 `--lite`，改为在 `env` 中设置 `"V6MCP_TOOL_PROFILE": "lite"`。

### 选项 B：完整 MCP（6 个工具）

去掉 `--lite`，暴露 `v6_status`、`v6_describe`、`v6_query`、`v6_command`、`v6_review`、`v6_editor`：

```json
{
  "mcpServers": {
    "vocaloid6-agent-bridge": {
      "command": "node",
      "args": [
        "C:/path/to/vocaloid6-agent-bridge/dist/src/index.js"
      ]
    }
  }
}
```

### 校验挂载状态

运行 `vocaloid6-agent-bridge doctor` 即可自动巡检常见宿主配置文件（Claude Desktop、Claude Code、Antigravity、Cursor、VS Code、Windsurf、Gemini CLI）中的 JSON 语法、编译产物路径和启用状态。

### 混用 MCP 与 CLI 的注意事项（非必要不建议）

如果确有场景需要在同一工作流中混用 MCP 与 CLI（例如 MCP 读、CLI 写），请在 MCP 配置中开启持久化凭证并保证共享同一个 `stateDir`：

```json
{
  "mcpServers": {
    "vocaloid6-agent-bridge": {
      "command": "node",
      "args": [
        "C:/path/to/vocaloid6-agent-bridge/dist/src/index.js",
        "--lite"
      ],
      "env": {
        "V6MCP_PERSIST_CONTEXTS": "1"
      }
    }
  }
}
```

如果后续改用纯 Skill + CLI，建议将宿主配置中的 `vocaloid6-agent-bridge` MCP 条目移除或禁用，避免继续承担常驻工具定义与子进程开销。

---

## 4. 与 VOCALOID6 的日常人机协作闭环

### 一次性配置热重载快捷键（1 秒试听）

1. 打开 **VOCALOID6 Editor** → `Preferences` → `Shortcuts`。
2. 搜索命令 **`FileRevertCommand`**。
3. 绑定顺手的快捷键（例如 `Ctrl+Shift+R`）。

### 回合制协同步骤

1. **改前保存（`Ctrl+S`）**：在让 Agent 检查或修改已有工程前，先在 VOCALOID6 按 `Ctrl+S` 将最新进度落盘。
2. **发出清晰指令**：可参考 [prompt-cookbook.md](prompt-cookbook.md) 中的提示词模板（涵盖新建工程、歌词切拍、条件批量调教 AI 表现力、跨引擎 `.svp`/`.mid` 流转等）。
3. **热重载试听**：Bridge 原子写盘完成后，在 VOCALOID6 按下绑定的 `FileRevertCommand` 快捷键（或点 `File → Revert`）即可约 1 秒从磁盘重载试听；若窗口打开的是其他工程，请按提示使用 `File → Open`。
4. **不满意一键回滚**：若听感不理想，直接让 Agent 执行 `rollback` 恢复改前快照。
5. **干声客观质检（可选）**：从 VOCALOID6 导出纯干声 `.wav` 到热文件夹（Windows 默认为 `%LOCALAPPDATA%\vocaloid6-agent-bridge\watch`），让 Agent 执行 `wav_basic` 查看 BS.1770 响度（LUFS/LRA）、峰值削波、静音占比与声道平衡。

---

## 5. 常用环境变量与排查速查

### 常用环境变量

| 变量名 | 默认值 | 用途 |
| --- | --- | --- |
| `V6MCP_STATE_DIR` | `%LOCALAPPDATA%\vocaloid6-agent-bridge`（Windows）/ `~/.v6-bridge` | 跨工程共享的快照、并发锁、声库缓存、热文件夹与持久化凭证目录 |
| `V6MCP_TOOL_PROFILE` | `full` | 设为 `lite` 启用单工具 MCP 模式（命令行 `--lite` / `--full` 优先级更高） |
| `V6MCP_PERSIST_CONTEXTS` | `false` | 混用 MCP + CLI 时在 MCP 侧设为 `1`，共享落盘 `contextId` |
| `V6MCP_PRETTY_JSON` | `false` | 设为 `1` 输出缩进 JSON（默认紧凑 JSON 以节省 Token） |
| `V6MCP_WATCH_DIR` | `<stateDir>/watch` | 自定义干声 `.wav` 导出热文件夹路径 |
| `V6MCP_EDITOR_EXE` | 自动探测 | 当 VOCALOID6 安装在非默认路径时显式指定 `VOCALOID6.exe` |
| `V6MCP_PROJECT_PATH` | 未设置 | 启动时默认绑定的 `.vpr` 工程路径 |
| `V6MCP_MAX_SNAPSHOTS` | `30` | 单工程保留的最大本地快照数量 |
| `V6MCP_AUDIO_ZIP_COMPRESSION` | `STORE` | 打包 `Project/Audio/*` 条目时的压缩策略（`STORE` 或 `DEFLATE_FAST`） |

### 常见问题排查

- **`STALE_CONTEXT`**：签发写凭证后磁盘上的 `.vpr` 已被改动（例如又在 V6 按了一次 `Ctrl+S` 或有其他写入完成）。重新执行带 `--write` / `writeIntent` 的查询获取新凭证即可。
- **`BRIDGE_BUSY` 或异常中断残留锁**：等待正在进行的写入完成；若持有进程已确认退出，Bridge 会按 PID 探活自动回收死锁，也可运行 `vocaloid6-agent-bridge doctor --clean-locks` 手动巡检清理。
- **VOCALOID6 加载后静默丢音符**：严格遵守非空 `phoneme` 门禁。普通发声保持 `"a"` 且 `isProtected: false` 交给原生 `G2PAManager_*`；指定音素或英/中文延音 `"-"` 必须设 `isProtected: true`。
- **`status` 未列出部分内置声库**：缺少注册表信息的内置 `.vtb2` 声库，可在 VOCALOID6 中新建并保存一份极简模板 `.vpr`，运行 `import_template_voicebanks` 完成采集索引。
