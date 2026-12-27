# VOCALOID6 工作流与调教细节

下文使用完整 MCP 的动作名。CLI 中将 v6_query、v6_command 等改为 query、command，动作名紧跟子命令，参数通过 --set 或 --args-file 传入。CLI 每次显式提供 --project。

## 1. 铁律与协作礼仪（必须严格遵守）

1. **改前 `Ctrl+S`、改后窗口感知 `Revert` / `Open`**：
   - 修改已有 `.vpr` 前，先确认用户已在 VOCALOID6 按 `Ctrl+S` 保存最新进度；
   - 必须先调用 `v6_query(..., contextMode="writeIntent")` 获取绑定磁盘 SHA-256 的 `contextId`；
   - 写入成功后，调用 `v6_editor(operation="open_or_reload")` 结合 Windows 窗口标题感知判断：若 V6 已打开目标工程，提示执行 **`File → Revert`**（推荐绑定 `FileRevertCommand` 快捷键）1 秒热重载试听；若 V6 打开的是其他工程或空白工程，明确提示执行 **`File → Open`** 打开目标工程（避免误重载旧工程）。
   - 环境排查或脚本化体检可直接使用面向人类的快捷 CLI：`doctor`（含 MCP 宿主挂载配置与锁巡检，支持 `--clean-locks`）、`inspect <file>`、`preflight <file.vpr>`、`open <file.vpr>`。
2. **禁止空 `phoneme`（零静默丢音符红线）**：
   - `note.phoneme` 严禁为空串 `""`、`null` 或省略；
   - 常规发声一律写非空占位 `"a"` 且 `isProtected: false`，交给 V6 原生 `G2PAManager_*` 重算精准 X-SAMPA；
   - 特殊改读音或**英文/中文延音符 `"-"`** 必须显式锁定 `isProtected: true`（延音符写 `phoneme: "-"` 防英文 G2PA 退化为 `'u:'`）。
3. **音频轨安全边界与 AI 轨克制调教原则**：
   - `type: 0` = 经典轨、`type: 1` = 音频轨（禁止写入人声音符/声库参数；支持 `add_audio_track` / `remove_audio_track` / `set_track_mix` 安全导入伴奏与调音）、`type: 2` = VOCALOID:AI 轨；
   - 对 AI 轨优先使用低介入度的 `set_style`、`tune_ai_expression`（支持 `partIndex="all"` 跨多段）、`VoiceColor(S5*)`、`Breath`、`Take`，避免硬灌高密度手工弯音破坏神经网络自然发声。
4. **单次修改前必读切片、大工程必用有界查询与服务端裁剪**：
   - 使用 `v6_query(action="track_notes", barStart=..., barEnd=..., noteFields=["noteIndex","pos","duration","lyric","aiExp.vibratoFollowingDepth"])` 或 `dense=true` 分段按字段读取，防止撑爆上下文；
   - 按规则批量调教 AI 表现力时优先使用 `tune_ai_expression` 的 `where` 条件过滤 + `dryRun: true` 预览命中与 `diff.fieldChanges`，确认后去掉 `dryRun` 直接落盘，并可配合 `expectedChangedFields` 在服务端核对零误伤；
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

### B. 接手半成品精修（微创 + `batch` 复合事务 + 区间曲线 + 和声）
1. `v6_query(action="project_overview", contextMode="writeIntent")` 或 `track_notes` 读取目标小节并获取 `contextId`；
2. 单步精修可调用 `edit_notes` / `set_lyrics` / `tune_ai_expression` / `transform_curve`（`ramp` / `offset` / `smooth` / `clear` 严守区间边界）/ `generate_harmony`；**连续多项调整或大伴奏工程强烈推荐使用 `v6_command(action="batch", args={ operations: [...] })`**，单次 `contextId` 原子完成全部修改（含大音频工程自动启用轻量 `json_delta` 分层快照与 `STORE` 零重压缩）；
3. 每次写入自动保留本地快照；若听感不满意，随时用 `v6_command(action="rollback")` 一键恢复；
4. 需要扩充原厂 Style 字典或定制声库舒适音域时，运行 `v6_command(action="import_template_voicebanks")`（支持单 `.vpr` 或整个工程目录）和 `v6_command(action="configure_voicebank")`，随后通过 `v6_review(operation="preflight")` 检出分声库音域越界及日语助词（`は`/`へ`）/オ段长音尾母音（`しょう`/`ような` 的 `う`）软提示。

### C. 导出干声客观质检闭环
1. 用户在 VOCALOID6 中手动导出**纯干声 WAV**（单轨无伴奏）至热文件夹 `.v6-bridge/watch`；
2. `v6_review(operation="wav_basic")` 获取 BS.1770 综合响度（LUFS / LRA）、有效时长、静音占比、峰值削波与声道平衡，并自动关联 `.vpr` 版本哈希；
3. `v6_review(operation="score_audio_align", args={ trackIndex: 0, onlyIssues: true })` 获取逐音符 / 逐乐句 **F0 音高偏差（cent + IQR 置信区间）** 与 **起止时值偏差（ms）**，精准定位跑调（`sharp`/`flat`）、抢拍/拖拍（`rushed`/`dragged`）与漏唱（`missing`）后针对性返修。
