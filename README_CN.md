# vocaloid6-agent-bridge

[English](README.md) | [简体中文](README_CN.md)

面向 **VOCALOID6**（`.vpr` / VOCALOID:AI）的安全工程桥，同时提供 **Agent CLI** 与 **MCP (`stdio`)** 接口。通过无损读写原生 `.vpr`、乐观锁与分层快照、服务端裁剪过滤及 `File → Revert` 热重载闭环，让 AI Agent 能够安全、低 Token 开销地参与 VOCALOID6 工程编辑与客观质检。

[![CI](https://github.com/EOOK-ZORE/vocaloid6-agent-bridge/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/EOOK-ZORE/vocaloid6-agent-bridge/actions/workflows/ci.yml) ![platform](https://img.shields.io/badge/platform-Windows-green) ![runtime](https://img.shields.io/badge/Node.js-20.10%2B-blue) ![vpr](https://img.shields.io/badge/VPR-6.5.1%20verified-orange) ![license](https://img.shields.io/badge/license-MIT-blue)

> **设计边界**：Agent 自己更擅长做决策的事（写旋律、编和声、词曲切拍/注音、主观调教审美），Bridge 不写死规则去约束；Bridge 只把**高可靠 `.vpr` 读写、协议红线守卫、大工程事务回滚与客观物理体检**做到极致。详见 [设计边界与想法沉淀](docs/ideas-and-deferred.md)。

## 快速开始

### 环境要求

- Windows + 本地正版 **VOCALOID6 Editor**（已实测基线：`6.12.0.1` / `.vpr 6.5.1`）
- **Node.js 20.10+**（原生 Windows 运行，仅 3 个轻量运行时依赖，无需 Python / WSL2）

### 安装与自检

```powershell
npm install
npm run build
npm link                          # 注册全局命令 vocaloid6-agent-bridge（可在任意歌曲目录运行）
vocaloid6-agent-bridge doctor     # 检查 VOCALOID6 安装、声库、锁状态与 MCP 宿主配置
```

### 选择接入模式

三种模式共用同一分发层（`src/tools/dispatch.ts`），乐观锁、`phoneme` 门禁与分层快照完全一致：

| 模式 | 启动 / 调用方式 | 常驻上下文 | 适用场景 |
| --- | --- | --- | --- |
| **Agent CLI**（推荐） | `vocaloid6-agent-bridge <tool> [action] ...` | 0（按需读 `SKILL.md`） | Antigravity、Claude Code、Codex、Cursor 等支持终端的 Agent |
| **精简 MCP** | `node dist/src/index.js --lite`（或 `V6MCP_TOOL_PROFILE=lite`） | 1 个 `v6` 工具 | 仅支持 MCP 的聊天客户端（如 Claude Desktop） |
| **完整 MCP** | `node dist/src/index.js` | 6 个聚合工具 | 希望按职责展示工具列表的 MCP 客户端 |

> **关于 MCP 额外负担的提示**：增加 MCP 并非零成本——在不支持延迟加载的宿主中，工具定义会在所有对话（包括非音乐任务）中常驻上下文（完整 MCP 约 1,191 Token、精简 MCP 约 314 Token），同时拉长工具列表、分散路由注意力并多占一个常驻子进程。支持终端的 Agent **只装 Skill + Agent CLI 即可，不建议顺手重复挂载 MCP**；无终端客户端优先使用精简 MCP（`--lite`）。完整选型分析、Skill 安装与 MCP JSON 配置模板见 [使用说明与接入指南](docs/usage-guide_CN.md)。

### 典型精修闭环（Agent CLI）

```powershell
# 1. 按需投影字段并签发写凭证（先在 VOCALOID6 按 Ctrl+S）
vocaloid6-agent-bridge query track_notes --project song.vpr --set trackIndex=0 --set barStart=1 --set barEnd=8 --set 'noteFields=["noteIndex","pos","duration","lyric","aiExp.vibratoFollowingDepth"]' --write

# 2. 单凭证原子批量写入（支持 dryRun 预览、where 条件过滤与 expectedChangedFields 核对零误伤）
vocaloid6-agent-bridge command batch --project song.vpr --context <contextId> --args-file ops.json --summary

# 3. 静态体检与窗口标题感知热重载指引（在 VOCALOID6 按 File → Revert 1 秒试听）
vocaloid6-agent-bridge review preflight --project song.vpr --summary
vocaloid6-agent-bridge editor open_or_reload --project song.vpr
```

面向人类的日常快捷命令（均支持 `--json`）：

```powershell
vocaloid6-agent-bridge doctor [--clean-locks]     # 环境、声库、残留死锁与 MCP 宿主配置自检
vocaloid6-agent-bridge inspect song.vpr           # 查看 .vpr 工程或 .svp/.mid 曲谱摘要
vocaloid6-agent-bridge preflight song.vpr         # 静态体检（--min-pitch / --max-pitch / --strict）
vocaloid6-agent-bridge open song.vpr              # 窗口感知唤起 V6 或提示 File → Revert / Open
```

> Windows PowerShell 5.1 调用外部程序会吞掉内联 JSON 的双引号，复杂参数请使用 `--args-file`、`--args -`（stdin）或 `--set key=value`。

## 核心能力

- **无损 `.vpr` 6.5.1 底座与音频轨管理**：完整支持经典轨（`type: 0`）、音频轨（`type: 1`，16/24/32-bit PCM & 32-bit Float WAV 防削波转码导入、重采样、混音与孤立资产清理）与 VOCALOID:AI 轨（`type: 2`）；100% 透传未知字段与内嵌音频，音频条目默认 `STORE` 零重压缩打包。
- **并发护栏、分层快照与 `batch` 原子事务**：`writeIntent` 流式 SHA-256 乐观锁 + 用户级集中 PID 互斥锁（确认死进程自动安全回收）；大音频工程自动启用轻量 `json_delta` 快照 + 内容寻址 `blobs/` 去重；单 `contextId` 最多 50 步 `batch` 原子事务，随时一键 `rollback`。
- **服务端上下文减负三件套**：CLI 与纯 MCP 双向受益——`track_notes` 支持 `noteFields`（含点分 `aiExp.<key>`）按需投影；`tune_ai_expression` 支持 `where` 条件筛选 + `dryRun` 内存预览；所有写入返回 `diff.fieldChanges` / `byPart` / `nonTargetFieldChanges`，无需写后全量回读核对。
- **双通道声库索引、多 Part 结构与跨引擎流转**：自动结合 Windows 注册表与模板 `.vpr` 目录扫描采集声库、Style 预设字典（`stylePresetID` / `midiEffects`）及舒适音域；提供轨道/Part 增删拆分、移调、区间局部曲线变换与低约束 `set_lyrics`；原生支持 Synthesizer V (`.svp`) 与标准 MIDI (`.mid`) 双向曲谱流转。
- **静态预检、BS.1770 干声质检与窗口感知重载**：`preflight` 检出空音素、重叠、分声库音域越界、未转汉字/英文多音节词与日语发音软提示；`wav_basic` 对热文件夹干声输出 BS.1770 LUFS/LRA、削波、静音与声道平衡；`open_or_reload` 通过窗口标题精准区分 `File → Revert` 与 `File → Open`。

## 工作原理

VOCALOID6 未开放官方实时脚本 API。本项目不采用注入 DLL、解密声库或脆弱 UI 盲点，而是围绕**无损 `.vpr` 协同 + `File → Revert` 热重载 + 热文件夹回流**建立稳定闭环：

```
Agent (CLI / MCP stdio)
  ──► vocaloid6-agent-bridge (TypeScript)
        ├─ 乐观锁 + PID 锁 + 分层快照 + 原子写盘 ──► 工作副本 .vpr
        └─ 热文件夹监听 + BS.1770 客观质检     ◄─── 手动导出干声 .wav
                                                      ▲
  工作副本 .vpr ── 打开 / File → Revert 1 秒热重载 ──► VOCALOID6 Editor
```

1. **改前同步**：在 VOCALOID6 按 `Ctrl+S` 保存，`query(..., writeIntent)` 读取切片并绑定磁盘 SHA-256 `contextId`。
2. **原子落盘**：`command` 校验指纹与门禁、归档本地快照并通过临时文件原子替换 `.vpr`。
3. **1 秒试听**：V6 加载后不锁定磁盘文件，在 V6 中触发 `File → Revert`（推荐在 `Preferences → Shortcuts` 为 `FileRevertCommand` 绑定快捷键）即可热重载。
4. **客观反馈**：手动导出干声至状态目录下的 `watch/`，`review(wav_basic)` 自动关联 `.vpr` 哈希并输出响度/削波/静音诊断。

## 工具面

默认状态目录位于用户级目录（Windows 为 `%LOCALAPPDATA%\vocaloid6-agent-bridge`，其他平台为 `~/.v6-bridge`，可用 `V6MCP_STATE_DIR` 覆盖），跨工程共享凭证、锁、声库缓存与快照且不污染歌曲目录。

| 工具 | 职责与主要动作 |
| --- | --- |
| `v6_status` | 探测 VOCALOID6 进程与窗口标题、已索引声库与舒适音域、Style 字典、当前绑定工程与热文件夹状态 |
| `v6_describe` | 查看紧凑动作目录（`--list`），或按需查询单动作完整参数 Schema（`describe <action> [--brief]`） |
| `v6_query` | `project_overview`、`track_notes`（支持 `noteFields`/`dense`）、`query_curve`、`list_snapshots`、`inspect_score` |
| `v6_command` | `create_project`、`batch`、`add/edit/delete_notes`、`set_lyrics`、`set_voice/style/midi_effects/controllers`、`tune_ai_expression`（含 `where`/`dryRun`/`neutral`）、`transform_curve`、`transpose`、轨道/Part/音频轨管理、`import/export_score`（`.svp`/`.mid`）、`import_template_voicebanks`、`configure_voicebank`、`rollback` |
| `v6_review` | `preflight`（静态工程体检）、`wav_basic`（BS.1770 干声质检）、`watch_folder`（热文件夹绑定） |
| `v6_editor` | `bind_project`、`open_or_reload`（窗口标题感知指引 `Revert` / `Open`）、`revert_guide` |

- 默认返回**紧凑 JSON**（设 `V6MCP_PRETTY_JSON=1` 或 `--pretty` 可缩进）；CLI 支持 `--summary` 紧凑摘要与 `--out <new.json>` 安全导出到状态目录外的新文件。
- 混用模式（MCP 取 `contextId`、CLI 写盘）需在 MCP 进程设置 `V6MCP_PERSIST_CONTEXTS=1` 并共享 `V6MCP_STATE_DIR`。

## VOCALOID6 关键约束与已知限制

经本机 **VOCALOID6 `6.12.0.1`** 真机验证的核心约束（均已由 Bridge 门禁或预检自动守护）：

1. **轨道枚举**：`0` = 经典轨，`1` = 音频轨（受只读保护，不可写入人声音符），`2` = **VOCALOID:AI 轨**。
2. **禁止空 `phoneme`**：`phoneme` 为 `""` / `null` / 缺失时 V6 不报错但会**静默丢弃音符**；常规发声写 `"a"` + `isProtected: false` 触发原生 `G2PAManager_*`，显式改音素或英/中文延音 `"-"` 须设 `isProtected: true`。
3. **G2PA 输入边界**：日文汉字与中文汉字直接写入会退回 `'a'`，单音符英文多音节词会退回 `'u:'`——由 Agent 在写入前转为日文假名、英文单音节或中文拼音。
4. **回合制协同边界**：因 V6 无官方实时脚本 API，不支持读取编辑器选区、控制播放头、触发原生 `Ctrl+Z` 或自动替用户保存/渲染；操作期间请勿在编辑器同时保存（若发生内存/磁盘错位，可用 `rollback` 恢复）。
5. **仓库合规**：本仓库不含 VOCALOID6 二进制、声库数据、激活信息或受版权保护的音频。

## 开发与校验

```powershell
npm run check       # 依次运行 typecheck、build、vitest 全套测试、smoke-doctor 与 hygiene 校验
npm run typecheck   # TypeScript 严格类型检查
npm test            # Vitest 单元测试与 MCP stdio 端到端测试
```

## 文档导航

| 文档 | 内容 |
| --- | --- |
| [usage-guide_CN.md](docs/usage-guide_CN.md) | 接入模式选型、MCP 负担说明、Skill/MCP 配置模板与日常协作流程（[English](docs/usage-guide.md)） |
| [prompt-cookbook.md](docs/prompt-cookbook.md) | 开箱即用的提示词示例（起稿、歌词切拍、AI 调教、质检与跨引擎流转） |
| [ideas-and-deferred.md](docs/ideas-and-deferred.md) | 设计边界、移出代码的堆料/规则模块原因，以及后续演进构想 |
| [SKILL.md](skills/vocaloid6-agent-bridge/SKILL.md) | Agent CLI 快速操作规范与[工作流参考](skills/vocaloid6-agent-bridge/references/workflows.md) |
| [vpr-6.5.1-schema.md](docs/vpr-6.5.1-schema.md) | VPR 6.5.1 归档结构、轨道枚举、`phoneme` 红线与参数规范 |
| [milestone-v1.2.md](docs/milestone-v1.2.md) | v1.2 并发锁加固、Token 基线实测与服务端减负三件套 |
| [cross-engine-workflow.md](docs/cross-engine-workflow.md) | 与 `synthv-agent-bridge` 的 `.svp` / `.mid` 跨引擎协作指南 |
| [milestone-v1.0.0.md](docs/milestone-v1.0.0.md) | 早期版本实测复盘与演进背景 |
| [CHANGELOG.md](CHANGELOG.md) / [CONTRIBUTING.md](CONTRIBUTING.md) | 版本变更记录与开发贡献红线 |

## 致谢与 License

基于 **MIT** 协议开源（见 [LICENSE](LICENSE)），为独立清洁室 TypeScript 实现。架构与工作流参考自 [`LinNew233/vocaloid6-mcp`](https://github.com/LinNew233/vocaloid6-mcp)、[`SynthVCopilot/synthv-agent-bridge`](https://github.com/SynthVCopilot/synthv-agent-bridge) 与 [`N0zoM1z0/vocaloid-mcp`](https://github.com/N0zoM1z0/vocaloid-mcp)。

VOCALOID 与 VOCALOID6 为 Yamaha Corporation 的商标或注册商标，本项目与其无任何关联。
