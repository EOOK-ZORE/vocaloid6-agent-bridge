---
name: vocaloid6-agent-bridge
description: 通过 vocaloid6-agent-bridge MCP 服务器安全地起稿、微创精修、多语种对齐、和声编排并客观质检 VOCALOID6 (.vpr / VOCALOID:AI) 工程。
---

# VOCALOID6 Agent Bridge 协作与调教指南

本 Skill 用于指导 AI Agent 与创作者在 **VOCALOID6 Editor** 中形成低摩擦、绝不毁工程的回合制协作闭环。

## 1. 铁律与协作礼仪（必须严格遵守）

1. **改前 `Ctrl+S`、改后 `Revert`**：
   - 修改已有 `.vpr` 前，先确认用户已在 VOCALOID6 按 `Ctrl+S` 保存最新进度；
   - 必须先调用 `v6_query(..., contextMode="writeIntent")` 获取绑定磁盘 SHA-256 的 `contextId`；
   - 写入成功后，若 V6 已运行，**绝不**要求重启编辑器，而是提示用户在 V6 中执行 **`File → Revert`**（推荐绑定 `FileRevertCommand` 快捷键）1 秒热重载试听。
2. **禁止空 `phoneme`（零静默丢音符红线）**：
   - `note.phoneme` 严禁为空串 `""`、`null` 或省略；
   - 常规发声一律写非空占位 `"a"` 且 `isProtected: false`，交给 V6 原生 `G2PAManager_*` 重算精准 X-SAMPA；
   - 特殊改读音或**英文/中文延音符 `"-"`** 必须显式锁定 `isProtected: true`（延音符写 `phoneme: "-"` 防英文 G2PA 退化为 `'u:'`）。
3. **音频轨只读与 AI 轨克制调教原则**：
   - `type: 0` = 经典轨、`type: 1` = 音频轨（只读保护）、`type: 2` = VOCALOID:AI 轨；
   - 对 AI 轨优先使用低介入度的 `tune_ai_expression`（预设或小幅 `aiExp` 调整）、`VoiceColor(S5*)`、`Breath`、`Take`，避免硬灌高密度手工弯音破坏神经网络自然发声。
4. **单次修改前必读切片、大工程必用有界查询**：
   - 使用 `v6_query(action="track_notes", barStart=..., barEnd=..., dense=true)` 分段读取，防止撑爆上下文；
   - 不确定参数结构时调用 `v6_describe(action="<name>")` 按需查看精确 Schema。

## 2. VOCALOID6 快捷键推荐配置（1 秒热重载）

在 VOCALOID6 Editor 菜单依次打开：
1. `Preferences` → `Shortcuts`
2. 搜索命令 **`FileRevertCommand`**
3. 绑定一个顺手快捷键（推荐 `Ctrl+Shift+R`）
4. 后续每当 MCP 完成原子落盘，在 V6 按下快捷键 + 回车即可 1 秒从磁盘热重载并直接按空格试听！

## 3. 标准作业流程

### A. 从零起稿（日 / 英 / 中 / 三语混唱）
1. `v6_status` 确认可用声库（若需使用内置 `.vtb2` 声库，先引导用户保存一份空白模板 `.vpr` 并运行 `v6_command(import_template_voicebanks)`）；
2. `v6_query(action="prepare_lyrics")` 预检歌词（日文汉字用 `readings` 转假名，英文自动多音节拆分，中文自动转拼音并支持 `customPinyin` 多音字覆盖，三语混唱使用 `[ja]...[en]...[zh]...` 标签）；
3. `v6_command(action="compose_draft")` 生成 `.vpr` 初稿；
4. `v6_review(operation="preflight")` 静态体检通过后，调用 `v6_editor(operation="open_or_reload")` 唤起试听。

### B. 接手半成品精修（微创 + 区间曲线 + 和声）
1. `v6_query(action="project_overview", contextMode="writeIntent")` 或 `track_notes` 读取目标小节并获取 `contextId`；
2. 执行精修动作：`edit_notes` / `set_lyrics` / `tune_ai_expression` / `transform_curve`（`ramp` / `offset` / `smooth` / `clear` 严守区间边界）/ `generate_harmony`；
3. 每次写入自动保留本地快照；若听感不满意，随时用 `v6_command(action="rollback")` 一键恢复。

### C. 导出干声客观质检闭环
1. 用户在 VOCALOID6 中手动导出**纯干声 WAV**（单轨无伴奏）至热文件夹 `.v6-bridge/watch`；
2. `v6_review(operation="wav_basic")` 获取 BS.1770 综合响度（LUFS / LRA）、有效时长、静音占比、峰值削波与声道平衡，并自动关联 `.vpr` 版本哈希；
3. `v6_review(operation="score_audio_align", args={ trackIndex: 0, onlyIssues: true })` 获取逐音符 / 逐乐句 **F0 音高偏差（cent + IQR 置信区间）** 与 **起止时值偏差（ms）**，精准定位跑调（`sharp`/`flat`）、抢拍/拖拍（`rushed`/`dragged`）与漏唱（`missing`）后针对性返修。
