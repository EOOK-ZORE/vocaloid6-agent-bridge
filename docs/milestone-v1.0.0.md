# vocaloid6-agent-bridge 阶段性进展总结与后续完善路线（v1.0.0）

> **归档说明**：本文为 `v1.0.0` 历史里程碑记录。自 `v1.2` 起项目已精简移除作曲、和声、词曲规则、冷门 XML 与实验性 TS 对齐模块，现行能力边界请以 [README_CN.md](../README_CN.md) 与 [ideas-and-deferred.md](ideas-and-deferred.md) 为准。

> **更新日期**：2026-12-27  
> **当前版本**：`v1.0.0`（Phase 0–4 全部交付并验收）  
> **实测宿主基线**：VOCALOID6 Editor `6.12.0.1`（`.vpr` 协议版本 `6.5.1`）  
> **核心分支**：`feat/phase0-4-v1.0.0` → 合并发布至 `main`

---

## 1. 阶段性总体进展

截至 `v1.0.0`，[项目方案策划书](project-plan.md) 中规划的 **Phase 0 至 Phase 4 全部目标已按计划交付**，形成了面向 VOCALOID6（`.vpr` / VOCALOID:AI）的完整本地 `stdio` MCP 闭环：

| 阶段 | 核心交付内容 | 状态 | 对应提交 |
| :--- | :--- | :---: | :---: |
| **Phase 0** | TypeScript + Vitest 仓库基建、VPR 6.5.1 规格文档、脱敏基准 `.vpr` 夹具 | 已完成 | `fb89cb4` |
| **Phase 1 (MVP)** | 无损 `.vpr` 双向读写、`phoneme` 写入红线门禁、SHA-256 乐观锁与本地快照回滚、双通道声库发现、日语预处理、纯 TS 轻量作曲、状态感知编辑器唤起 | 已完成 | `7b2a227` |
| **Phase 2** | 12 项 `aiExp` 与 Part 级 `midiEffects` 精调、区间局部曲线变换、日语精细拍数与英语多音节拆分、MIDI/MusicXML/VSQX 体检导入、自动和声 AI 轨 | 已完成 | `3e59ea2` |
| **Phase 3** | 中文拼音与日/英/中三语混唱、11 类静态工程预检、热文件夹 BS.1770 LUFS/LRA 客观质检与版本哈希绑定、外部作曲 Provider 扩展口 | 已完成 | `dcff87c` |
| **Phase 4** | 干声「乐谱—音频」YIN F0 音高与时值偏差深度对齐分析、MIDI 导出（与 `synthv-agent-bridge` 双向流转）、配套 Agent Skill 与完整双语文档 | 已完成 | `cc1a479` |

### 当前工程健康度指标

- **MCP 工具面**：收敛为 6 个聚合工具（`v6_status` / `v6_describe` / `v6_query` / `v6_command` / `v6_review` / `v6_editor`），覆盖 6 项查询动作、16 项写入/生成命令、4 项质检操作与 3 项宿主辅助操作。
- **自动化回归测试**：7 个测试套件、**25 个单元测试与 MCP `stdio` 真子进程端到端用例**全部通过（`npm run typecheck`、`npm run build`、`npm test` 均零错误通过）。
- **真机实测验证**：已在本地 VOCALOID6 `6.12.0.1` 完成无损往返、三语混唱、`File → Revert` 热重载、以及完整翻唱工程构建验证。

---

## 2. 已完成核心能力清单

### 2.1 `.vpr` 无损读写与安全护栏（`src/vpr/`、`src/guard/`）
- 原生支持 `type: 0`（经典轨）、`type: 1`（音频轨，默认只读保护）、`type: 2`（VOCALOID:AI 轨），100% 透传未知 JSON 字段与 `Project/Audio/` 附属素材。
- 写盘前强制执行 `phoneme` 非空门禁（阻断 `""` / `null` / 省略键导致的 V6 静默丢音符问题），默认采用 `"a"` + `isProtected: false` 触发官方五语种 `G2PAManager_*`。
- 读写分离（`readOnly` / `writeIntent`）：写入已有工程前校验磁盘 SHA-256 指纹（`contextId`），写前自动归档本地快照，支持临时文件回读校验 + 原子替换 + 一键 `rollback`。

### 2.2 双通道声库索引与三语词曲对齐（`src/voicebanks/`、`src/lyrics/`）
- 自动查询 Windows 注册表（`HKLM\SOFTWARE\VOCALOID6\Voice\Components`）识别扩展 V6 AI 声库，辅以 `import_template_voicebanks` 从模板 `.vpr` 采集内置 `.vtb2` 声库（如 HARUKA / AKITO / SARAH / ALLEN）。
- 完整支持日文（假名/拗音/促音/长音 + `readings` 汉字映射）、英文（多音节拆词 + 延音 `"-"` 显式锁定防退化为 `'u:'`）、中文（`pinyin-pro` + 多音字覆盖）及同 Part `[ja]/[en]/[zh]` 三语混唱。

### 2.3 VOCALOID:AI 表现力、曲线与和声编排（`src/tuning/`、`src/harmony/`、`src/compose/`）
- 支持 5 套克制型 AI 表现力预设、12 项 `aiExp` 绝对/相对调节、长音尾颤以及 Part 级 `VoiceColor(S5*)` / `Breath` / `Take` / `SingingSkill` / `RobotVoice`。
- 支持按小节或 tick 区间对控制器曲线执行 `replace` / `ramp` / `offset` / `smooth` / `clear`，严格不误伤区间外手调曲线。
- 支持基于调性与音阶自动生成自然调内和声 AI 轨（三度/六度/八度，含音域折返保护），以及纯 TS 轻量结构化起稿和可插拔外部 HTTP 作曲 Provider。

### 2.4 曲谱流转、静态预检与深度音频质检（`src/score/`、`src/review/`、`src/editor/`）
- 支持 MIDI / MusicXML / VSQX 体检预览、复音单声部清洗导入，以及带歌词和 Tempo 的标准 SMF Format 1 MIDI 导出（实现与 `synthv-agent-bridge` 双向流转）。
- 提供 11 类静态工程预检（`preflight`）、热文件夹 BS.1770 响度/静音/削波轻量质检（`wav_basic`）以及 YIN F0 音高偏差（cent + IQR 置信区间）与起止时值偏差（ms）深度对齐分析（`score_audio_align`）。
- 提供状态感知的 VOCALOID6 冷启动与 `File → Revert` 热重载指引，并配套 [SKILL.md](../skills/vocaloid6-agent-bridge/SKILL.md) 与 [prompt-cookbook.md](prompt-cookbook.md)。

---

## 3. 真实业务场景演练反馈

在将一首完整 Synthesizer V 翻唱工程（mol-74《フローイング》，`150 BPM`、553 个音符、7 个段落分组、含 32-bit float 伴奏与原唱参考干声）迁移构建为 VOCALOID6 AI 工程（`AI_NurseRobot_TypeT`）的真实业务实战中，验证了以下结论：

- **已验证稳定**：`vpr/builder`、`vpr/model`、`review/preflight`、`voicebanks/registry`、`editor/vocaloid6` 均稳定可用；生成的 3 轨 7 Part 工程通过全部 11 类静态预检（0 错误、0 警告），冷启动 VOCALOID6 加载正常。
- **暴露出的业务痛点**：完整翻唱/制作场景下，当前 `v1.0.0` 仍主要面向“单 Part 乐谱编辑与纯人声干声工程”，在**音频轨导入管理、含大体积伴奏工程的反复微调效率、多 Part 全局批量操作、以及 `.svp` 原生跨引擎导入**方面存在明显可提升空间。

---

## 4. 后续待完善事项与 v1.1+ 演进路线

结合真实业务演练暴露的痛点，整理后续迭代 Backlog（按优先级划分）：

### P0（高优先：打通完整翻唱与多段制作闭环 — ✅ 已交付并验收）

| 编号 | 事项 | 交付状态 | 实现摘要与验收结果 |
| :---: | :--- | :---: | :--- |
| **P0-1** | **音频轨导入与轨混音管理** | ✅ 已完成 | 新增 `src/vpr/audio-track.ts` 与 `add_audio_track` / `remove_audio_track` / `set_track_mix`；支持 16/24/32-bit PCM 与 32-bit IEEE Float WAV 自动重采样与全曲峰值防削波转 16-bit PCM、毫秒级 `region.end` 计算、删轨自动清理孤立 `Project/Audio/*.wav` 及 WAV 快速打包 (`DEFLATE level 1`) |
| **P0-2** | **`.svp` 原生曲谱导入与 `import_score` 细节补强** | ✅ 已完成 | 新增零依赖 `src/score/svp.ts` 原生解析 Synthesizer V `.svp`，`inspect_score` / `import_score` 支持保留段落分组为命名多 Part、安全映射常见自定义音素（如 `は → w a`、`う → o`）、可选同步防削波导入关联伴奏轨；统一补强全格式曲谱对延音 `"-"` 与日语促音 `"っ"` (`Sil`) 的默认规范 |
| **P0-3** | **轨道 / Part / Style / 移调结构级命令与多 Part 路由** | ✅ 已完成 | 新增 `src/vpr/structure.ts` 与 `add_track` / `delete_track` / `create_part` / `rename_part` / `split_part` / `delete_part` / `set_style` / `transpose`；升级 `tune_ai_expression`、`set_midi_effects`、`generate_harmony`、`score_audio_align` 支持 `partIndex: "all"` 或按小节跨多 Part 自动路由 |

### P1（中优先：大工程性能、多步协作效率与调教精度 — ✅ 已交付并验收）

| 编号 | 事项 | 交付状态 | 实现摘要与验收结果 |
| :---: | :--- | :---: | :--- |
| **P1-1** | **大音频工程分层快照、ZIP 策略与 `batch` 事务** | ✅ 已完成 | 升级 `src/guard/snapshot.ts` 为双模式分层快照：含音频资产达到阈值（默认 64 KiB）时自动生成轻量 `json_delta` 快照 + 音频 SHA-256 哈希索引与去重 `blobs/`（仅归档被删改音频并在快照淘汰时自动 GC），未改音频零拷贝；`src/vpr/archive.ts` 对音频条目默认改用 `STORE`（支持 `V6MCP_AUDIO_ZIP_COMPRESSION=DEFLATE_FAST` 切换 `DEFLATE level 1`）并消除写前双次打包；`src/tools/command.ts` 抽取共享内存调度器并新增 `batch` 复合命令，支持单 `contextId` 最多 50 步 All-or-Nothing 原子事务 |
| **P1-2** | **模板采集扩展至 Style 预设字典** | ✅ 已完成 | 扩展 `src/voicebanks/registry.ts` 与 `import_template_voicebanks`，支持扫描单个 `.vpr` 或递归扫描工程目录，同步采集并持久化缓存声库 `compID` 与 Part 级 `styleName / stylePresetID / midiEffects` 映射表；升级 `resolveStylePreset`、`set_style`（支持 `applyMidiEffects: true` 同步套用缓存效果）、`add_track`、`create_part`、`import_score` 与 `v6_status` 全链路共享已采集 Style 字典 |
| **P1-3** | **日语歌唱发音提示与分声库音域预检** | ✅ 已完成 | 升级 `src/review/preflight.ts` 新增 `info` 级 `ja_pronunciation_particle`（未锁定日语助词 `は`/`へ` 读音排查）与 `ja_pronunciation_long_vowel`（オ段假名紧接 `う` 如 `しょう`/`ような` 长音尾母音排查）；在声库缓存中支持按声库配置建议舒适音域（新增 `configure_voicebank` 命令支持 MIDI/音名写入缓存，并内置常见声库默认参考音域档案），`preflight` 自动按 Part 所属声库执行分声库音域越界校验并输出 `voicebankRangesUsed` |

### P2（体验润色：宿主感知与工程化接入 — ✅ 已交付并验收）

| 编号 | 事项 | 交付状态 | 实现摘要与验收结果 |
| :---: | :--- | :---: | :--- |
| **P2-1** | **`v6_editor` 窗口标题感知** | ✅ 已完成 | 升级 `src/editor/vocaloid6.ts` 与 `src/tools/editor.ts`：在 Windows 下通过 UTF-8 PowerShell 读取运行中 `VOCALOID6.exe` 的 `MainWindowTitle`，并针对 VOCALOID6 6.12.0.1 WPF 自绘标题栏（Win32 标题固定为 `"VOCALOID6 Editor"`）自动追加只读 UIAutomation 抓取顶栏 `TextBlock`（`"VOCALOID6 Editor - <project>"`），保留 `tasklist.exe` 兜底；精确区分 `target_open`（指引 `File → Revert`，检出 `*` 未保存提醒）、`other_project_open` / `untitled_open`（指引 `File → Open`）与 `unknown`，并同步暴露至 `v6_status` |
| **P2-2** | **MCP 挂载自检与轻量 CLI 子命令** | ✅ 已完成 | 新增 `src/cli.ts` 并重构 `src/index.ts`：增强 `doctor` / `--doctor` 自动扫描主流 MCP 宿主配置文件（Antigravity / Gemini CLI / Claude Desktop / Claude Code / Cursor / VS Code / Windsurf 及 `--config`）校验挂载状态与编译产物路径；提供 `preflight <file.vpr>`（含 `--strict` 退出码门禁）、`inspect <file.vpr|score>`（自动识别 `.vpr` 与 `.mid`/`.musicxml`/`.vsqx`/`.svp`）及 `open <file.vpr>`（复用窗口标题感知）轻量 CLI 子命令，均支持 `--json` 机器可读输出且保持默认无参启动 MCP `stdio` 服务 |

---

## 5. 推荐的 `v1.1` 迭代顺序

1. **阶段 A（性能与底座）**：`P1-1` 分层快照 + ZIP 音频压缩优化 + `batch` 事务命令（先解决大工程编辑的流畅度与磁盘占用）。
2. **阶段 B（完整制曲闭环）**：`P0-1` 音频轨导入/防削波转码/混音 + `P0-3` 多 Part 批量路由、Style 切换与一键移调。
3. **阶段 C（跨引擎深度协同）**：`P0-2` `.svp` 原生导入 + `P1-2` 声库与 Style 预设自动采集 + `P2-1` 窗口标题感知。
