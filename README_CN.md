# vocaloid6-agent-bridge

[English](README.md) | [简体中文](README_CN.md)

面向 **VOCALOID6**（`.vpr` / VOCALOID:AI）的本地 [Model Context Protocol (MCP)](https://modelcontextprotocol.io/) 服务器。通过无损读写原生 `.vpr` 工程、乐观锁防覆写保护与 `File → Revert` 热重载工作流，让任意 `stdio` MCP 客户端能够安全地参与 VOCALOID6 起稿、微创精修与导出干声质检——用于补足 VOCALOID6 缺乏官方实时脚本 API、社区缺少工程化 AI 轨 MCP 支持的缺口。

[![CI](https://github.com/EOOK-ZORE/vocaloid6-agent-bridge/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/EOOK-ZORE/vocaloid6-agent-bridge/actions/workflows/ci.yml) ![status](https://img.shields.io/badge/status-v1.1.0%20Release-brightgreen) ![platform](https://img.shields.io/badge/platform-Windows-green) ![runtime](https://img.shields.io/badge/Node.js-20.10%2B-blue) ![vpr](https://img.shields.io/badge/VPR-6.5.1%20verified-orange) ![license](https://img.shields.io/badge/license-MIT-blue)

> **当前状态**：**精简聚焦底座（v1.2 开发中）**——已通过自动化测试套件与 **VOCALOID6 `6.12.0.1`** 真机全链路实测，聚焦无损 `.vpr` 往返、乐观锁与分层快照、`batch` 原子事务、服务端 `noteFields`/`where`/`diff` 减负、双通道声库/Style 索引、音频轨与多 Part 结构管理、`.svp`/`.mid` 跨引擎流转、静态预检与 BS.1770 干声质检、窗口标题感知重载及 Agent CLI。作曲、和声、词曲拆分、冷门谱面与深度音频对齐等由 Agent 更擅长或待深挖的能力已移出代码，思路统一沉淀在 [设计边界与想法文档](docs/ideas-and-deferred.md)。

## 核心功能

- **`.vpr` 无损双向读写与音频轨管理**：原生建模 `type: 0`（经典轨）、`type: 1`（音频轨，支持 16/24/32-bit PCM 与 32-bit Float WAV 防削波转码导入、重采样、轨混音及孤立音频清理）与 `type: 2`（VOCALOID:AI 轨），100% 透传未知 JSON 字段与 `Project/Audio/` 附属素材
- **安全编辑、分层快照与 `batch` 原子事务**：读写分离（`readOnly` / `writeIntent`）+ 流式 SHA-256 乐观锁（`contextId`）+ 集中式 PID 互斥锁，大音频工程自动启用轻量 `json_delta` 分层快照与内容寻址 `blobs/` 去重，支持单 `contextId` 最多 50 步 `batch` 原子事务、`dryRun` 预览、`expectedChangedFields` 核对与一键回滚
- **双通道声库与 Style 预设索引**：自动读取 Windows 注册表识别本机扩展 V6 AI 声库，辅以单文件或递归目录扫描模板 `.vpr` 采集内置加密 `.vtb2` 声库、Style 预设字典（`stylePresetID` / `midiEffects`）及分声库舒适音域
- **V6 AI 表现力、结构命令与曲线精调**：支持 12 项 Note 级 `aiExp`（含 `where` 条件筛选、`dryRun` 预览与 `neutral` 归零）、`isAiVibratoEnabled`、Part 级 `VoiceColor(S5*)`、`Take`、`Breath`、`SingingSkill`、多 Part 结构管理命令（`add_track` / `create_part` / `split_part` / `set_style` / `transpose`）及区间局部自动化曲线操作
- **低约束多语种歌词写入与跨引擎流转**：`set_lyrics` 直接接受 Agent 切分好的逐音符歌词/音素/语种数组（`0`=日、`1`=英、`4`=中），Bridge 仅守住非空 `phoneme` 门禁、非日语 `"-"` 延音锁定与 AI 轨 `langIDs` 同步；支持 Synthesizer V 原生 `.svp` 与标准 MIDI (`.mid`) 体检、单声部导入与导出
- **客观体检与窗口感知 CLI**：内置静态工程预检（`preflight`）与热文件夹干声 BS.1770 LUFS/LRA/削波/静音客观质检（`wav_basic` / `watch_folder`），并配套 `doctor` / `inspect` / `preflight` / `open` 轻量 CLI 与窗口标题感知 `File → Revert` 指引

### 聚合工具面

参考 [`synthv-agent-bridge`](https://github.com/SynthVCopilot/synthv-agent-bridge) 的聚合工具与按需自描述模式，收敛为 6 个核心 MCP 工具以控制上下文开销：

| 工具 | 职责 |
| --- | --- |
| `v6_status` | 检测本机 VOCALOID6 环境、进程状态、已注册声库、当前工作副本与热文件夹状态 |
| `v6_describe` | 返回能力目录，或按需返回单个 `action` 的详细入参 Schema 与取值约束 |
| `v6_query` | 有界读取（支持按轨道/小节切片、字段投影与紧凑视图）；`writeIntent` 模式签发 `contextId` |
| `v6_command` | 受乐观锁保护的原子写入（起稿、编辑音符/歌词/AI 参数/曲线、曲谱导入、快照回滚） |
| `v6_review` | 只读静态工程预检（空音素拦截、重叠、音域、未转汉字提示）与热文件夹 WAV 客观质检 |
| `v6_editor` | 状态感知唤起 VOCALOID6 打开工作副本，或引导已运行实例执行 `File → Revert` 热重载 |

### 三种接入模式（按客户端能力选）

三种模式共用同一套分发层（`src/tools/dispatch.ts`），乐观锁、phoneme 门禁与快照完全一致：

| 模式 | 启动方式 | 常驻上下文 | 适合 |
| --- | --- | --- | --- |
| **Agent CLI**（推荐） | `node dist/src/index.js query/command/...` | 0（按需读 SKILL.md） | Antigravity、Claude Code、Codex、Cursor 等能执行命令的 Agent |
| **精简 MCP** | `node dist/src/index.js --lite` 或 `V6MCP_TOOL_PROFILE=lite` | 1 个 `v6` 工具（约为完整模式的 30%） | Claude Desktop 等只能走 MCP 的聊天客户端 |
| **完整 MCP** | `node dist/src/index.js` | 6 个聚合工具 | 需要工具列表里按职责区分工具的客户端 |

- 两种 MCP 模式与 CLI 默认返回**紧凑 JSON**（比缩进格式省约 30% 字符）；需要美化时设 `V6MCP_PRETTY_JSON=1` 或 CLI 加 `--pretty`。
- 默认状态目录位于稳定的用户级目录（Windows 为 `%LOCALAPPDATA%\vocaloid6-agent-bridge`，其他平台为 `~/.v6-bridge`，可用 `V6MCP_STATE_DIR` 覆盖），在任意歌曲工程目录下执行全局命令 `vocaloid6-agent-bridge` 均可共享凭证、声库缓存与快照，且不污染音乐工程文件夹。
- CLI 每次调用是独立进程，`writeIntent` 指纹落盘到 `stateDir/contexts.json`（默认 12 小时有效，`V6MCP_CONTEXT_TTL_MINUTES` 可调）；写前使用流式 SHA-256 核对磁盘 `.vpr`，并在原子替换前二次复核，防覆写保护不变。
- 如需混用（MCP 取指纹、CLI 写入），给 MCP 进程设 `V6MCP_PERSIST_CONTEXTS=1` 并保证两边 `V6MCP_STATE_DIR` 一致。
- 服务端直接支持 **`noteFields` 音符内部字段投影**、`tune_ai_expression` **`where` 条件批量调教 + `dryRun` 命中预览**，以及写前后 **`diff.fieldChanges` / `byPart` / `nonTargetFieldChanges` 差异核对**，纯 MCP 与 CLI 均可避免反复全量传输音符。

## 工作原理

与 Synthesizer V Studio 2 Pro 不同，VOCALOID6 未向外部开放官方实时脚本 API。本项目不采用注入 DLL、解密声库或脆弱 UI 盲点导出路线，而是基于**无损 `.vpr` 文件协同 + 官方 `File → Revert` 热重载 + 手动导出热文件夹回流**构建稳定闭环：

```
MCP Host (Claude Code / Codex / Antigravity)
  ──MCP stdio──► vocaloid6-agent-bridge (TypeScript)
                   ├─ 乐观锁校验 + 本地快照 + 原子写盘 ──► 工作副本 .vpr
                   └─ 热文件夹监听 + 客观音频质检 ◄──── 手动导出干声 .wav
                                                          ▲
  工作副本 .vpr ──打开 / File→Revert 热重载──► VOCALOID6 Editor
```

1. **改前同步**：用户在 VOCALOID6 中按 `Ctrl+S` 保存，MCP 通过 `v6_query(writeIntent)` 读取目标小节并绑定当前文件 SHA-256 指纹
2. **安全写入**：`v6_command` 校验指纹未过期、拦截非法字段后，归档本地快照并通过临时文件原子替换 `.vpr`
3. **快速试听**：由于 V6 加载后不锁定磁盘文件，用户直接在 V6 中触发 `File → Revert`（可自定义绑定 `FileRevertCommand` 快捷键）即可 1 秒从磁盘热重载，无需重启编辑器
4. **质检闭环**：用户手动导出干声至约定热文件夹，MCP 自动绑定对应 `.vpr` 版本并输出客观诊断报告

## 使用要求

- Windows + 本地正版 **VOCALOID6 Editor**
- **Node.js 20.10+**（原生 Windows 运行，不依赖 WSL2 或 Python/PyTorch）
- 任意支持本地 `stdio` MCP 的客户端（Claude Code、Codex、Antigravity、Cursor 等）
- 已实测宿主基线：**VOCALOID6 Editor `6.12.0.1`**（`.vpr` 协议版本 `6.5.1`）

## 踩坑记录

已在本地 VOCALOID6 `6.12.0.1` 上实测验证的关键约束，后续开发须严格遵守：

1. **轨道 `type` 枚举值**：`0` = 经典 VOCALOID 轨，`1` = Audio 音频轨，`2` = **VOCALOID:AI 轨**（不可误写为 `1`）
2. **`phoneme` 严禁为空串 `""`、`null` 或省略键**：V6 打开时不弹窗报错，但会**静默丢弃所有缺失有效 `phoneme` 的音符**
3. **官方 G2PA 自动触发铁律**：只要写入任意非空占位字符串（如 `"a"`）并设 `isProtected: false`，V6 加载时会自动调用内置五语种 `G2PAManager_*` 重算标准 X-SAMPA 音素；需手工锁定音素时再设 `isProtected: true`
4. **G2PA 输入边界**：日文汉字（如 `桜`）与中文汉字（如 `你`）均会退回默认音素 `'a'`；单音符填入英文多音节词（如 `hello`）会退回 `'u:'`。写入前必须完成**日文转假名、英文拆音节、中文转拼音**
5. **多语种混唱层级**：AI 轨在 Part 级用 `part.aiVoice.langIDs` 声明启用语种（`0`=日、`1`=英、`4`=中），具体语种挂在 **Note 级 `langID`**，同一 Part 内可逐音符自由混唱；经典轨仅支持 Part 级单语种 `part.voice.langID`
6. **无文件锁与单实例行为**：V6 完全加载工程后立即释放文件句柄，支持外部原子替换并通过 `File → Revert` 直接热重载；但 V6 为单实例应用，已运行时再次执行 `VOCALOID6.exe <path>` 会静默退出、不会切换或刷新当前工程，且冷启动可能弹出更新提醒框阻塞加载

## 开发路线

| 阶段 | 核心目标 | 状态 |
| --- | --- | --- |
| **Phase 0** | 独立 TS 仓库基建、依赖配置、VPR 6.5.1 规格文档与脱敏基准夹具 | 已完成 |
| **Phase 1 (MVP)** | `.vpr` 无损双向读写、6 个聚合工具、乐观锁与快照回滚、双通道声库索引、日文基础入轨与轻量自动作曲 | 已完成 (v0.1.0) |
| **Phase 2** | 完整 V6 AI 参数（`aiExp` / `VoiceColor(S5*)` / `Take` / `Breath`）与局部曲线、日文精细对齐、英语拓展、曲谱导入与和声轨 | 已完成 (v0.2.0，真机三场景已验收) |
| **Phase 3** | 静态工程预检、热文件夹轻量音频质检（时长/静音/削波/LUFS）、中文与三语混唱、外部作曲模型扩展口 | 已完成 (v0.3.0，真机三语混唱已验收) |
| **Phase 4** | 「乐谱—音频」深度分析（F0 音高偏差 + 时值偏差）、配套 Agent Skill、与 `synthv-agent-bridge` 跨引擎协作工作流 | 已完成 (v1.0.0) |
| **v1.1 (P0–P2)** | 音频轨导入防削波与轨混音、原生 `.svp` 导入、多 Part 结构命令与移调、大工程分层快照与 `batch` 事务、Style 字典与舒适音域采集、窗口标题感知 `v6_editor` 与轻量 CLI | 已完成 (v1.1.0) |

### 快速启动与脚本

```powershell
npm install
npm run check       # 一键运行类型检查、编译、全套测试与卫生校验
npm run typecheck   # TypeScript 严格类型检查
npm run build       # 编译至 dist/
npm test            # 运行 Vitest 单元测试与 MCP stdio 端到端回归测试
npm run doctor      # 自检本机 VOCALOID6、声库与 MCP 客户端挂载配置
npm start           # 启动 MCP stdio 服务
```

快捷命令（面向人类排查与日常操作，均支持 `--json`；执行 `npm run build && npm link` 后可在任意目录直接运行 `vocaloid6-agent-bridge`）：

```powershell
vocaloid6-agent-bridge doctor [--clean-locks]     # 环境、声库、锁状态与 MCP 客户端配置自检
vocaloid6-agent-bridge inspect song.vpr           # 快速查看 .vpr 工程或 .svp/.mid 曲谱摘要
vocaloid6-agent-bridge preflight song.vpr         # 静态工程体检（支持 --min-pitch / --max-pitch / --strict）
vocaloid6-agent-bridge open song.vpr              # 状态与窗口标题感知唤起 VOCALOID6 或输出 Revert/Open 指引
```

Agent CLI（面向 Agent 的统一六动词 JSON 接口，与 MCP 共享同一套守卫，退出码 0/1）：

```powershell
# 1. 按字段投影读取切片并签发写指纹（或用 --out 将全量结果写到新文件、终端仅打印紧凑摘要）
vocaloid6-agent-bridge query track_notes --project song.vpr --set trackIndex=0 --set 'noteFields=["noteIndex","pos","duration","lyric","aiExp.vibratoFollowingDepth"]' --write
# 2. 一次性原子批处理写入（支持 where 条件筛选、dryRun 预览与 expectedChangedFields 非目标改动核对）
vocaloid6-agent-bridge command batch --project song.vpr --context <contextId> --args-file ops.json --summary
# 3. 体检与热重载指引
vocaloid6-agent-bridge review preflight --project song.vpr --summary
vocaloid6-agent-bridge editor open_or_reload --project song.vpr
```

用 `describe --list` 查看动作名，`describe edit_notes --brief` 查看参数名，省略标志可获取详细说明。`--summary` 返回紧凑摘要，保留写入凭证、`diff` 字段统计、体检计数与警告。`--out` 仅新建状态目录外的 `.json` 文件，已有文件会在操作前被拒绝且命令失败不留空目录。若操作成功但保存结果失败，标准输出会包含完整结果和警告，请勿重复写入。

同一工程的写操作互斥，锁文件集中存放在 `stateDir/locks/`（不污染用户工程目录）并记录持有进程 PID/动作元数据。绝不按超时强抢活锁；仅在确认本机持有 PID 已退出时自动两步安全回收，也可通过 `vocaloid6-agent-bridge doctor --clean-locks` 巡检并清理残留死锁。外部编辑器不遵守此锁，操作期间请勿同时保存。

> Windows PowerShell 5.1 调用外部程序时会吞掉内联 JSON 的双引号，参数请用 `--args-file` / `--args -`（stdin）/ `--set key=value`。

## 已知限制

- 受限于 VOCALOID6 无官方实时脚本 API，交互模式为「保存 → 改盘 → `Revert` 热重载」的回合制协同，不支持读取编辑器实时选区、控制视口或调用软件原生 `Ctrl+Z`
- 工程保存与干声导出由用户在 VOCALOID6 内主动确认，本工具不做脆弱的桌面 UI 盲点渲染
- 若用户在 V6 中修改工程后忘记保存，或 MCP 写入后忘记 `Revert` 就直接覆盖保存，可能造成内存与磁盘状态错位（可通过工作副本与本地快照栈兜底恢复）
- 仓库不包含 VOCALOID6 二进制文件、声库数据、激活信息或受版权保护的成品音频

## 目录结构

```
vocaloid6-agent-bridge/
├── .github/                  CI 多平台矩阵工作流、Issue/PR 模板与 Dependabot 配置
├── docs/
│   ├── cross-engine-workflow.md  与 synthv-agent-bridge 跨引擎双向协作指南
│   ├── ideas-and-deferred.md     设计边界、移出模块原因与后续构想沉淀
│   ├── milestone-v1.0.0.md   v1.0.0 阶段总结、真实场景复盘与 v1.1 交付状态
│   ├── project-plan.md       项目方案策划书（含 V6.12.0.1 / VPR 6.5.1 实测基线）
│   ├── prompt-cookbook.md    起稿、精修、三语混唱与深度质检提示词示例集
│   └── vpr-6.5.1-schema.md   VPR 6.5.1 格式规范与写入铁律参考
├── scripts/
│   └── ci-check.mjs          仓库卫生红线与 CLI --doctor 冒烟校验脚本
├── skills/
│   └── vocaloid6-agent-bridge/SKILL.md  Agent CLI 快速指南
├── src/
│   ├── index.ts              CLI / MCP stdio 入口
│   ├── cli.ts                MCP 宿主挂载自检与 doctor / preflight / inspect / open 轻量 CLI
│   ├── server.ts             注册 6 个聚合 MCP 工具
│   ├── runtime.ts            运行时容器、活动工程绑定与统一错误封包
│   ├── config.ts             环境变量、ZIP 压缩策略与本地状态目录配置
│   ├── version.ts            单一来源包版本读取模块
│   ├── types/                VPR 6.5.1 宽容透传类型与协议类型
│   ├── vpr/                  无损 ZIP 归档、音频轨导入混音、多 Part 结构管理、phoneme 门禁与 Diff
│   ├── guard/                SHA-256 乐观锁上下文与分层快照/CAS 音频回滚栈
│   ├── voicebanks/           双通道声库索引（Windows 注册表 + 模板/Style/舒适音域缓存）
│   ├── tuning/               VOCALOID:AI 12 项 aiExp、where 过滤、midiEffects 与区间局部曲线变换
│   ├── score/                原生 .svp 与标准 MIDI (.mid) 导入及 SMF MIDI 导出
│   ├── review/               静态工程预检与热文件夹 BS.1770 干声客观质检
│   ├── editor/               窗口标题感知 VOCALOID6 唤起与 File → Revert/Open 指引
│   └── tools/                v6_status / v6_describe / v6_query / v6_command / v6_review / v6_editor
├── tests/                    Vitest 单元测试、MCP stdio 端到端测试与脱敏 .vpr 夹具
├── CHANGELOG.md              版本变更记录
├── CONTRIBUTING.md           本地开发校验与 VPR 6.5.1 工程红线
├── package.json              Node.js 20+ ESM 工程配置
├── tsconfig.json             TypeScript 严格编译配置
├── vitest.config.ts          Vitest 测试配置
└── LICENSE                   MIT License
```

## 文档

| 文档 | 内容 |
| --- | --- |
| [ideas-and-deferred.md](docs/ideas-and-deferred.md) | 设计边界说明，以及作曲/和声/词曲拆分/深度音频对齐等移出代码的想法沉淀 |
| [milestone-v1.2.md](docs/milestone-v1.2.md) | v1.2 开发进度、真实工程 Token 对照和后续验收计划 |
| [milestone-v1.0.0.md](docs/milestone-v1.0.0.md) | v1.0.0 阶段性进展总结、真实业务演练复盘与 v1.1+ 后续待完善路线图 |
| [project-plan.md](docs/project-plan.md) | 完整项目背景、需求边界、架构设计、八大模块规划、分阶段验收标准与 V6 真机实测结论 |
| [vpr-6.5.1-schema.md](docs/vpr-6.5.1-schema.md) | VPR 6.5.1 归档结构、轨道枚举、`phoneme` 红线、`aiExp` 与 `midiEffects` 规范 |
| [cross-engine-workflow.md](docs/cross-engine-workflow.md) | 与 `synthv-agent-bridge` 的双向曲谱流转与跨引擎协同指南 |
| [prompt-cookbook.md](docs/prompt-cookbook.md) | 起稿、精修、三语混唱、和声与干声深度质检提示词示例集 |
| [SKILL.md](skills/vocaloid6-agent-bridge/SKILL.md) | Agent CLI 快速指南，快捷键和调教详见[工作流](skills/vocaloid6-agent-bridge/references/workflows.md) |
| [CHANGELOG.md](CHANGELOG.md) | 版本变更记录与后续迭代规划 |
| [CONTRIBUTING.md](CONTRIBUTING.md) | 本地开发校验、VPR 6.5.1 开发红线与贡献指南 |

## 致谢与 License

本项目采用 **MIT** 协议发布（见 [LICENSE](LICENSE)），为独立清洁室 TypeScript 实现。设计与工程方向受到以下开源项目的启发，特此致谢：

- [`LinNew233/vocaloid6-mcp`](https://github.com/LinNew233/vocaloid6-mcp) — VOCALOID6 MCP 工作流的早期社区探索
- [`SynthVCopilot/synthv-agent-bridge`](https://github.com/SynthVCopilot/synthv-agent-bridge) — 聚合工具面、`writeIntent` 乐观锁与职责边界设计的工程标杆
- [`N0zoM1z0/vocaloid-mcp`](https://github.com/N0zoM1z0/vocaloid-mcp)（MIT）— 日语拍数对齐、工程预检与客观音频质检闭环参考

VOCALOID 与 VOCALOID6 为 Yamaha Corporation 的商标或注册商标。本项目为独立开源项目，与 Yamaha Corporation 无关。
