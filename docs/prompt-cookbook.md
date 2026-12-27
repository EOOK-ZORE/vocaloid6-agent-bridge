# 提示词示例集（Prompt Cookbook）

以下示例可直接发送给已挂载 `vocaloid6-agent-bridge` 的 MCP Host（Claude Code / Codex / Antigravity / Cursor）。

## 1. 环境体检与声库查看
> 帮我检查一下本机 VOCALOID6 环境和可用 AI 声库。

（Agent 将自动调用 `v6_status`，列出 V6 版本、运行状态、注册表声库及热文件夹状态。）

## 2. 日文抒情歌快速起稿
> 用 `NurseRobot` 声库帮我起一首 Am 调、110 BPM 的温柔抒情草稿，输出到 `D:\music\sakura_draft.vpr`。歌词是「桜さく夜空へしゃららー」（桜读さくら，夜空读よぞら），生成后做一次静态预检并帮我打开 VOCALOID6。

## 3. 英文多音节歌词精修
> 我已经在 VOCALOID6 按 `Ctrl+S` 保存了 `D:\music\demo.vpr`。请帮我把第 1 轨副歌（第 5–8 小节）改成英文歌词 `"hello beautiful world forever"`，注意按音节拆分避免 G2PA 退化，多出的尾音用花腔延音连接。

## 4. 中文与日/英/中三语混唱
> 帮我新建一个三语混唱测试工程 `D:\music\trilingual.vpr`，使用 `asa` 声库，歌词为：`[ja]桜さく [en]forever sky [zh]绿月音乐重逢-`（其中「桜」读「さくら」，「重逢」读「chong feng」），并确保 Part 声明了全部三种语言。

## 5. 半成品 AI 表现力润色 + 局部 S5Air 渐强 + 加和声轨
> 我刚保存了 `D:\music\work.vpr`。请帮我做三件事：
> 1. 对第 1 轨第 9–16 小节应用 `dramatic_chorus` AI 表现力预设，只给长音加尾颤；
> 2. 在第 9–12 小节给 `s5Air` 画一条从 10 到 38 的 `ease_in_out` 渐强曲线（不要动其他小节）；
> 3. 基于第 1 轨生成一条 D 大调高三度的 AI 和声轨，用 `asa` 声库演唱。

## 6. 手动导出干声后的两阶段深度质检
> 我已经从 VOCALOID6 把主唱纯干声 WAV 导出到热文件夹了。请先做一次轻量响度/削波/声道平衡质检，再对第 1 轨跑一次「乐谱—音频」深度对齐分析，只列出跑调超过 25 cent、抢拍/拖拍超过 60 ms 或漏唱的音符，告诉我具体在第几小节怎么改。

## 7. 曲谱导入与跨 SynthV 流转
> 先帮我体检一下 `D:\scores\melody.musicxml` 里有几条轨、有没有和弦重叠，确认后再把主旋律安全单声部导入到 `D:\music\work.vpr` 作为新 AI 轨（不要改我原来的 BPM）。另外把第 1 轨导出成带歌词的 `.mid` 方便我导入 Synthesizer V。

## 8. 不满意一键回滚
> 刚才那轮修改听起来不如上一版自然，帮我查一下本地快照并回滚到改之前的版本。
