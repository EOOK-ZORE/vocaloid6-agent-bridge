# vocaloid6-agent-bridge 阶段性进展总结与后续完善路线（v1.0.0）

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

### P0（高优先：打通完整翻唱与多段制作闭环）

| 编号 | 待完善事项 | 现状痛点 | 计划方案与验收口径 |
| :---: | :--- | :--- | :--- |
| **P0-1** | **音频轨导入与轨混音管理** | `type: 1` Audio 轨目前完全只读，无法通过 MCP 添加伴奏或参考干声轨；UVR 分离出的 32-bit float WAV 峰值常超 `0 dBFS`（实测达 `+2.6 dBFS`），直接截断转 16-bit 会爆音 | 新增 `add_audio_track`、`remove_audio_track`、`set_track_mix`（`volume` / `panpot` / `isMuted` / `isSoloMode`）；自动将 32-bit float/24-bit WAV 转为 V6 原生 16-bit 44.1 kHz PCM，内置全曲峰值防削波缩放与毫秒级 `region.end` 计算 |
| **P0-2** | **`.svp` 原生曲谱导入与 `import_score` 细节补强** | 仅支持 `.mid/.musicxml/.vsqx`；经 MIDI 跨引擎流转会丢失 SynthV 段落分组、自定义音素（如助词 `は → w a`、长音 `う → o`）及伴奏偏移；且 `import_score` 未自动区分日语 `"-"` 与促音 `"っ"` | 在 `src/score/` 新增零依赖 `svp.ts` 解析器，保留段落分组为多个命名 Part、映射常见自定义音素；同时修正 `import_score` 对 `"-"` (`phoneme: "-"`) 与 `"っ"` (`phoneme: "Sil"`) 的默认规则 |
| **P0-3** | **轨道 / Part / Style / 移调结构级命令** | 缺少 `create_part`、`rename_part`、`split_part`、`set_style`、`transpose`；`tune_ai_expression`、`generate_harmony`、`score_audio_align` 等仅作用于单个 `partIndex`，面对 7 段工程易遗漏或需反复调用 | 补齐 Part/Track 结构管理与一键移调（`transpose`）；支持 `partIndex: "all"` 或按全局小节跨 Part 路由；支持按声库 Style 名称/GUID 切换 `styleName` 与 `stylePresetID` |

### P1（中优先：大工程性能、多步协作效率与调教精度）

| 编号 | 待完善事项 | 现状痛点 | 计划方案与验收口径 |
| :---: | :--- | :--- | :--- |
| **P1-1** | **大音频工程分层快照、ZIP 策略与 `batch` 事务** | 带双轨伴奏的 `.vpr` 可达 70+ MB；当前每次微调都会全量复制 `.vpr` 做快照并用 `DEFLATE level 6` 重压缩音频，连续微调 10 次产生 700+ MB 冗余快照且耗时偏长 | 未改动 `Project/Audio/*` 时采用轻量 JSON 快照 + 音频哈希索引；ZIP 打包对音频条目改用 `STORE` 或 `DEFLATE level 1`；新增 `batch` 复合命令，单 `contextId` 原子执行多项变更 |
| **P1-2** | **模板采集扩展至 Style 预设字典** | 扩展声库原厂 Style（如 `NurseRobot_TT Default / Cute / Whisper / Robot`）的 `stylePresetID` 无法从 Windows 注册表获取 | 扩展 `import_template_voicebanks`，支持扫描单个 `.vpr` 或工程目录，同时采集并缓存声库 `compID` 与 `styleName / stylePresetID / midiEffects` 映射表 |
| **P1-3** | **日语歌唱发音提示与分声库音域预检** | `preflight` 音域阈值为全局固定 `[C3, C6]`；对日语歌唱高频助词（`は`/`へ`）与长音尾母音（`しょう`/`ような` 的 `う`）缺少软提示 | 增加 `info` 级日语助词/长音排查建议，并在声库缓存中支持按声库配置建议舒适音域 |

### P2（体验润色：宿主感知与工程化接入）

| 编号 | 待完善事项 | 现状痛点 | 计划方案与验收口径 |
| :---: | :--- | :--- | :--- |
| **P2-1** | **`v6_editor` 窗口标题感知** | 仅检测 `VOCALOID6.exe` 进程存活，若 V6 当前打开的是另一工程，直接提示 `File → Revert` 会造成误导 | 在 Windows 下补充读取 `VOCALOID6.exe` 的 `MainWindowTitle`，区分“已打开目标工程（指引 `Revert`）”与“打开了其他工程（指引 `File → Open`）” |
| **P2-2** | **MCP 挂载自检与轻量 CLI 子命令** | 用户配置新环境时容易忘记在 MCP 客户端配置文件中注册服务，且目前 CLI 仅内置 `--doctor` | 增强 `--doctor` 输出配置校验提示，并逐步提供 `preflight` / `inspect` / `open` 等轻量 CLI 子命令 |

---

## 5. 推荐的 `v1.1` 迭代顺序

1. **阶段 A（性能与底座）**：`P1-1` 分层快照 + ZIP 音频压缩优化 + `batch` 事务命令（先解决大工程编辑的流畅度与磁盘占用）。
2. **阶段 B（完整制曲闭环）**：`P0-1` 音频轨导入/防削波转码/混音 + `P0-3` 多 Part 批量路由、Style 切换与一键移调。
3. **阶段 C（跨引擎深度协同）**：`P0-2` `.svp` 原生导入 + `P1-2` 声库与 Style 预设自动采集 + `P2-1` 窗口标题感知。
