# 提示词示例集（Prompt Cookbook）

以下示例可直接发送给已配置 `vocaloid6-agent-bridge`（Agent CLI 或 MCP）的 AI Agent（Claude Code / Codex / Antigravity / Cursor）。

## 1. 环境体检与声库查看
> 帮我检查一下本机 VOCALOID6 环境、可用 AI 声库、Style 字典和热文件夹状态。

（Agent 将调用 `status` / `doctor`，列出 V6 版本、运行窗口、声库舒适音域与热文件夹状态。）

## 2. 从零新建工程并由 Agent 自由谱曲入轨
> 用 `NurseRobot` 声库在 `D:\music\sakura_draft.vpr` 新建一个 Am 调、110 BPM 的工程，给我写一段 4 小节的温柔日文主歌旋律，歌词是「桜さく夜空へしゃららー」（请自行转假名和切拍），写完做一次静态预检并帮我打开 VOCALOID6。

（Agent 会先 `create_project`，再自主编排旋律和假名通过 `add_notes` 写入，最后跑 `preflight` 与 `open_or_reload`。）

## 3. 英文多音节歌词与三语混唱精修
> 我已经在 VOCALOID6 按 `Ctrl+S` 保存了 `D:\music\demo.vpr`。请把第 1 轨第 5–8 小节改成英文歌词 `"hello beautiful world forever"`，按音节拆分填入音符，多余尾音用延音 `"-"` 接住；另外确认三语混唱时 Part 声明了所需语言。

（Agent 自主完成音节拆分与注音，调用 `set_lyrics` 传入逐音符 `lyrics` 数组，Bridge 自动守住非空 `phoneme` 与英文 `"-"` 锁定红线。）

## 4. 条件筛选批量 AI 表现力精调 + 局部 S5Air 渐强
> 我刚保存了 `D:\music\work.vpr`。请用一次原子 `batch` 做三件事（先 `dryRun` 预览一下命中数和 diff）：
> 1. 对第 1 轨第 9–16 小节里时长 `>= 720 tick` 的长音调高 `vibratoFollowingDepth` 到 `0.68`，并把全段 `amplitudeStart` 设为 `0.58`；
> 2. 在第 9–12 小节给 `s5Air` 画一条从 10 到 38 的 `ease_in_out` 渐强曲线（不要动其他小节）；
> 3. 基于第 1 轨副歌新增一条高三度 AI 和声轨，用 `asa` 声库演唱。

## 5. 手动导出干声后的 BS.1770 客观质检
> 我已经从 VOCALOID6 把主唱纯干声 WAV 导出到热文件夹了。请做一次 `wav_basic` 质检，检查综合响度（LUFS / LRA）、静音占比、峰值削波和声道平衡。

## 6. 参考原声/伴奏精修节拍与音素排布（CLI + 本地脚本协同）
> 当前打开的工程人声有点抢拍/慢拍，请参考同目录下的原声干声和伴奏 WAV，定位偏差小节后用 `batch(edit_notes)` 安全校准音符起止并同步和声轨。

## 7. `.svp` / `.mid` 跨引擎流转
> 先帮我体检一下 `D:\scores\song.svp` 里有几条轨、哪些分段和关联音频轨，确认后把主唱安全单声部导入到 `D:\music\work.vpr` 作为新 AI 轨（不要改我原来的 BPM）。另外把第 1 轨导出成带歌词的 `.mid` 方便我导入 Synthesizer V。

## 8. 不满意一键回滚
> 刚才那轮修改听起来不如上一版自然，帮我查一下本地快照并回滚到改之前的版本。
