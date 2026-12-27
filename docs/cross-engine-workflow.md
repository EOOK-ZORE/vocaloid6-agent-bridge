# 跨引擎协同工作流：VOCALOID6 × Synthesizer V Studio 2 Pro

本文档介绍如何在同一创作项目中顺畅结合 **`vocaloid6-agent-bridge`**（VOCALOID6）与 **`synthv-agent-bridge`**（Synthesizer V Studio 2 Pro），发挥两套宿主与 AI 声库各自的优势。

## 1. 优势分工

| 阶段 / 需求 | 推荐宿主 & Bridge | 核心优势 |
| --- | --- | --- |
| 实时选区精修、边放边调、原生 Undo 试验旋律 | **SynthV Studio 2 Pro** (`synthv-agent-bridge`) | 官方持久化 Lua API，支持读取鼠标选区、控制视口与实时播放 |
| 调用 VOCALOID6 独占 AI 声库（如 `asa`、`AI_NurseRobot_TypeT`、内置 AI 声库）、结构化快速起稿、干声客观质检 | **VOCALOID6 Editor** (`vocaloid6-agent-bridge`) | 直接读写 `.vpr` 6.5.1 AI 轨、自动声库发现、三语混唱、BS.1770 与 F0/时值深度质检 |

## 2. 方向 A：SynthV → VOCALOID6（精修旋律转 V6 独占声库演唱）

1. 在 Synthesizer V 中打磨完旋律与基础歌词后，通过菜单导出标准曲谱（`.mid` 或 `.musicxml`）。
2. 在本桥接服务中先只读体检曲谱：
   ```json
   // v6_query
   {
     "action": "inspect_score",
     "args": { "scorePath": "D:/songs/chorus_from_sv.mid" }
   }
   ```
3. 确认推荐轨道、音域与复音状态后安全导入为 VOCALOID:AI 轨：
   ```json
   // v6_command
   {
     "action": "import_score",
     "args": {
       "scorePath": "D:/songs/chorus_from_sv.mid",
       "projectPath": "D:/songs/chorus_v6.vpr",
       "voice": "NurseRobot",
       "monophonicStrategy": "highest",
       "defaultLangID": 0
     }
   }
   ```
4. 视语种调用 `v6_command(set_lyrics)` 做日文假名 / 英文多音节 / 中文拼音适配，再用 `tune_ai_expression` 与 `generate_harmony` 完成 V6 AI 专属润色。

## 3. 方向 B：VOCALOID6 → SynthV（V6 起稿/和声转入 SynthV 对比或合唱）

1. 在本桥接服务中将 `.vpr` 人声轨导出为含 Tempo、拍号与 UTF-8 歌词的标准 SMF Format 1 MIDI：
   ```json
   // v6_command
   {
     "action": "export_score",
     "args": {
       "projectPath": "D:/songs/draft_v6.vpr",
       "outPath": "D:/songs/draft_for_sv.mid",
       "includeLyrics": true
     }
   }
   ```
2. 在 Synthesizer V Studio 2 Pro 中导入 `draft_for_sv.mid`，即可交由 `synthv-agent-bridge` 继续进行实时精修、AI Retake 或与 V6 干声混音合唱。

## 4. 跨引擎流转注意事项

- **曲速安全**：向已有 `.vpr` 追加导入外部曲谱时，`import_score` 默认 `applyTempo: false`，绝不静默篡改目标工程原曲速。
- **歌词与音素边界**：SynthV 与 VOCALOID6 的 X-SAMPA 音素体系存在差异，跨引擎流转时默认使用 `preserveExplicitPhonemes: false`，由目标引擎原生 G2PA 重新计算标准发音最稳妥。
- **和声双引擎混唱**：常见玩法是由 SynthV 唱主唱，再用本项目 `generate_harmony` 为 V6 独占声库生成低三度/高三度 AI 和声轨，各自导出干声后进入 DAW 混音。
