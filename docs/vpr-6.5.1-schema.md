# VPR 6.5.1 格式规范与真机实测基线

> 基于 **VOCALOID6 Editor 6.12.0.1** 实测验证整理，作为 `vocaloid6-agent-bridge` 工程读写与校验的权威规格参考。

## 1. 归档结构（ZIP）

`.vpr` 本质上是标准 Deflate ZIP 压缩包：

- `Project/sequence.json`：主工程数据（UTF-8 JSON）
- `Project/Audio/`：音频轨附属素材目录及 WAV/音频资产（写回时必须 100% 原样保留所有非 `sequence.json` 条目）

## 2. 顶层结构

```json
{
  "version": { "major": 6, "minor": 5, "revision": 1 },
  "vender": "Yamaha Corporation",
  "title": "ProjectName",
  "masterTrack": {
    "samplingRate": 44100,
    "mainTuning": 440.0,
    "loop": { "isEnabled": false, "begin": 0, "end": 0 },
    "tempo": {
      "isFolded": false,
      "height": 0.0,
      "global": { "isEnabled": false, "value": 12000 },
      "ara": { "isEnabled": true },
      "events": [{ "pos": 0, "value": 12000 }]
    },
    "timeSig": {
      "isFolded": false,
      "events": [{ "bar": 0, "numer": 4, "denom": 4 }]
    },
    "volume": {
      "isFolded": false,
      "height": 0.0,
      "events": [{ "pos": 0, "value": 0 }]
    }
  },
  "voices": [
    { "compID": "BLPN54Z9CDYTPLCB", "name": "AI_NurseRobot_TypeT" }
  ],
  "tracks": []
}
```

- **时间分辨率**：每四分音符 `480` ticks；4/4 拍一小节 = `1920` ticks。
- **Tempo 数值**：`BPM * 100`（如 `120.00 BPM` → `12000`）。

## 3. 轨道类型枚举（实测确认）

| `track.type` | 含义 | 声库结构 | 编辑策略 |
| :---: | --- | --- | --- |
| `0` | 经典 VOCALOID 轨 | `part.voice = { compID, langID }` | 读写支持 |
| `1` | Audio 音频轨 | 无声库（`part.wav` / `part.region`） | 默认只读保护，原样透传 |
| `2` | **VOCALOID:AI 轨** | `part.aiVoice = { compID, langIDs: [{ langID }] }` | 一等公民读写支持 |

## 4. G2PA 自动音素与 `phoneme` 铁律（红线）

1. **红线**：`note.phoneme` **严禁**为 `""`（空串）、`null` 或省略该键。VOCALOID6 打开时不会弹窗报错，但会**静默丢弃**所有缺失有效 `phoneme` 的音符。
2. **自动触发官方 G2PA**：写入任意非空占位字符串（推荐 `"a"`）并设 `isProtected: false`，VOCALOID6 加载时会自动调用官方多语种 `G2PAManager_*` 重算标准 X-SAMPA 音素。
3. **显式锁定**：需手工指定音素时，填入目标 X-SAMPA 字符串并设 `isProtected: true`。
4. **输入边界**：
   - 日文汉字（如 `桜`）会退化为 `'a'` → 写入前必须转为平/片假名；
   - 英文单音符多音节词（如 `hello`）会退化为 `'u:'` → 写入前必须按音节拆词（如 `hel` + `lo`）；
   - **英文延音符 `"-"`（`langID=1`）**：若设为 `isProtected: false` 会被英文 G2PA 退化为 `'u:'`，必须显式锁定 `phoneme: "-"` 且 `isProtected: true`；
   - 中文汉字（如 `你`）会退化为 `'a'` → 写入前必须转为标准拼音。

## 5. 多语种 `langID` 映射

| `langID` | 语种 |
| :---: | --- |
| `0` | 日语（Japanese） |
| `1` | 英语（English） |
| `4` | 中文（Chinese） |

- **AI 轨（`type: 2`）**：Part 级通过 `part.aiVoice.langIDs` 声明可用语种数组，Note 级通过 `note.langID` 逐音符切换，支持同 Part 混唱。
- **经典轨（`type: 0`）**：仅 Part 级 `part.voice.langID` 单语种。

## 6. AI 轨核心表现力字段

### 6.1 Note 级 `aiExp`（12 项，范围 `0.0–1.0`，默认 `0.5`）
- `pitchFine`, `pitchDriftStart`, `pitchDriftEnd`
- `pitchScalingCenter`, `pitchScalingOrigin`
- `pitchTransitionStart`, `pitchTransitionEnd`
- `amplitudeWhole`, `amplitudeStart`, `amplitudeEnd`
- `vibratoLeadingDepth`, `vibratoFollowingDepth`

另有 Note 级 `isAiVibratoEnabled: boolean`。

### 6.2 Part 级 `midiEffects`
- `SingingSkill`：`Skill` (0–10), `Amount` (0–10), `Name` (预设 GUID)
- `VoiceColor`：`Exciter`, `Growl`, `Breathiness`, `Air`, `Mouth`, `Character`, `S5Expression` (默认 50), `S5Air`, `S5Character`（及可选 `VoiceBID` / `VoiceBlend`）
- `RobotVoice`：`Mode` (0–2)
- `Breath`：`Mode` (0–2), `Type` (0–1), `Exhalation` (0–5)
- `Take`：`Lane630` (整数)

## 7. 文件锁与热重载机制

- VOCALOID6 加载完 `.vpr` 后**不持有文件锁**，外部可安全执行临时文件 + 原子替换。
- VOCALOID6 为单实例进程：已运行时再次执行 `VOCALOID6.exe <path>` 会静默退出，不会重载工程。
- 在编辑器内执行 **`File → Revert`**（可自定义绑定 `FileRevertCommand` 快捷键）即可直接从磁盘热重载外部修改后的 `.vpr`。
