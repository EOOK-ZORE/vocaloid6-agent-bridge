# 跨引擎协同工作流：VOCALOID6 × Synthesizer V Studio 2 Pro

本文档介绍如何在同一创作项目中顺畅结合 **`vocaloid6-agent-bridge`**（VOCALOID6）与 **`synthv-agent-bridge`**（Synthesizer V Studio 2 Pro），发挥两套宿主与 AI 声库各自的优势。

## 1. 优势分工

| 阶段 / 需求 | 推荐宿主 & Bridge | 核心优势 |
| --- | --- | --- |
| 实时选区精修、边放边调、原生 Undo 试验旋律 | **SynthV Studio 2 Pro** (`synthv-agent-bridge`) | 官方持久化 Lua API，支持读取鼠标选区、控制视口与实时播放 |
| 调用 VOCALOID6 独占 AI 声库（如 `asa`、`AI_NurseRobot_TypeT`、内置 AI 声库）、`.vpr` 批量精修、BS.1770 干声客观质检 | **VOCALOID6 Editor** (`vocaloid6-agent-bridge`) | 无损读写 `.vpr` 6.5.1 AI 轨、自动声库/Style 发现、多语种写入门禁、原子 `batch` 事务与 BS.1770 响度/削波质检 |

## 2. 方向 A：SynthV → VOCALOID6（直接导入原生 `.svp` 或曲谱转 V6 独占声库演唱）

### 推荐方式：直接导入原生 `.svp`（保留分段、自定义发音与关联伴奏）
1. 先只读体检 `.svp` 工程，确认轨道、分段、自定义音素与关联音频轨：
   ```json
   // v6_query
   {
     "action": "inspect_score",
     "args": { "scorePath": "D:/songs/chorus_from_sv.svp" }
   }
   ```
2. 一键导入为 VOCALOID:AI 轨（保留各段落为命名 Part、自动迁移安全自定义音素并可选防削波导入关联伴奏轨）：
   ```json
   // v6_command
   {
     "action": "import_score",
     "args": {
       "scorePath": "D:/songs/chorus_from_sv.svp",
       "projectPath": "D:/songs/chorus_v6.vpr",
       "voice": "NurseRobot",
       "styleName": "NurseRobot_TT Default",
       "preserveGroups": true,
       "importAudioTracks": true,
       "defaultLangID": 0
     }
   }
   ```

### 备选方式：通过标准 MIDI (`.mid`) 导入
1. 在 Synthesizer V 中导出标准 MIDI（`.mid`），同样可先 `inspect_score` 再调用 `import_score`。
2. 视语种调用 `v6_command(set_lyrics)`、`set_style`、`transpose`、`tune_ai_expression`（支持 `partIndex: "all"` 与 `where` 过滤）与 `set_midi_effects` 完成 V6 AI 专属润色。

## 3. 方向 B：VOCALOID6 → SynthV（V6 人声轨转入 SynthV 对比或合唱）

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
- **和声双引擎混唱**：常见玩法是由 SynthV 唱主唱，再由 Agent 通过 `add_track` + `add_notes`（或 `batch`）为 V6 独占声库编排低三度/高三度 AI 和声轨，各自导出干声后进入 DAW 混音。
