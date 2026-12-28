# 设计边界、想法沉淀与延后项（Ideas & Deferred）

本文档记录 `vocaloid6-agent-bridge` 主动移出运行时代码的能力构想与延后方向。

## 核心边界原则

> **Agent 自己更擅长做决策的事，Bridge 不该写死规则去约束；Bridge 只守住“高可靠性工程读写、协议红线、客观物理体检与宿主联动”的底座。**

因此，所有偏创意、偏主观审美或偏语言学的逻辑均交还给上层 Agent 自由处理，Bridge 仅保留底层安全原语（`create_project`、`add_notes` / `edit_notes` / `set_lyrics`、`tune_ai_expression` + `where` + `dryRun`、`batch` 原子事务、`preflight`、`wav_basic`、`rollback` 等）。

---

## 1. 创意与编曲生成（交还给 Agent）

- **旋律起稿（原 `compose_draft` / `src/compose/`）**
  - **为何移除**：现代 LLM 结合音乐语境直接生成音符 JSON（`create_project` + `add_notes` / `batch`）比固定规则模板灵活得多；外部 HTTP 作曲服务（如独立部署的 MIDI-GPT）维护成本高且几乎无真实使用场景。
  - **后续想法**：若未来确需接入专业符号音乐模型，可将其做成**独立 MCP / CLI 工具**输出标准 `.mid`，再通过 `import_score` 无缝导入 `.vpr`，无需耦合在 Bridge 内部。
- **自动和声（原 `generate_harmony` / `src/harmony/`）**
  - **为何移除**：自然调内三度/六度/八度和声、音域折返、副歌叠唱织体完全是 Agent 根据和弦进行与声部走向可以自行计算的编曲决策，用 `add_track` + `add_notes`（或 `batch`）写入即可，不受固定音程规则限制。
- **主观 AI 表现力曲风预设（原 `natural_ballad` / `bright_pop` / `breathy_intimate` / `dramatic_chorus`）**
  - **为何移除**：写死一组 `aiExp` 与 `S5Air` 数值并不能适配不同声库与歌曲气质；Bridge 仅保留 `preset: "neutral"` 作为机械归零操作，具体调教由 Agent 按需直接传 `aiExpSet` / `aiExpDelta` + `where` 过滤器与 `set_midi_effects`。

## 2. 词曲拆分与注音规则（交还给 Agent）

- **自动切拍 / 汉字读音 / 英文音节拆分 / 中文转拼音（原 `prepare_lyrics` / `src/lyrics/` 与 `pinyin-pro` 依赖）**
  - **为何移除**：日文汉字转假名、中文多音字转拼音、英文多音节切分（含连读/弱读/花腔分配）是 LLM 的天然强项，而 VOCALOID6 本身内置五语种 `G2PAManager_*`。在服务端维护 500+ 行英文拆词字典与静态拼音规则，既难以覆盖真实演唱习惯，又容易与 Agent 的语感打架。
  - **现状**：`set_lyrics` 简化为直接接收 Agent 切分好的逐音符数组 `lyrics: Array<string | { lyric, phoneme?, isProtected?, langID? }>`；Bridge 只负责守住 V6 实测红线（非空 `phoneme` 门禁、非日语 `"-"` 延音自动锁 `isProtected=true`、AI 轨 `aiVoice.langIDs` 自动补齐）以及 `preflight` 静态风险提醒。

## 3. 低频冷门曲谱格式（延后 / 外置）

- **MusicXML（`.musicxml` / `.xml` / `.mxl`）与 VSQX（`.vsqx`）**
  - **为何移除**：实际跨引擎工作流高度集中在 **Synthesizer V (`.svp`)** 与 **DAW 通用 MIDI (`.mid`)**；VOCALOID6 Editor 自身也原生支持导入 VSQX / MIDI。移除后显著降低 XML 解析器与边界兼容性维护负担。
  - **后续想法**：若确有批量转换 MusicXML / VSQX 的需求，推荐用独立转换脚本先转为 `.mid` 再用 `import_score`。

## 4. 深度音频参考对齐（原 `score_audio_align` / 未来演进构想）

- **为何移除纯 TS 初版实现**：
  - 原 `src/review/score-audio-align.ts`（600+ 行）仅针对单轨纯干声做了逐音符 YIN F0 与局部包络搜索。在真实歌曲连唱场景中，前一个音符的尾音容易把下一个连唱音符的起音搜索卡死在窗口下界（约 `-50 ms` 误报），且**无法参照伴奏轨检测真实拍点相位**，实战信噪比不足。
- **若未来重启或作为独立音频分析工具，建议采用的三层方案（来自真实工程精修实战验证）**：
  1. **伴奏轨节拍相位检测（Beat Grid Phase）**：对伴奏 WAV 计算全频与低频（40–200 Hz）Spectral Flux，在工程 BPM 周期内做 1 ms 分辨率相位直方图，先精准测出伴奏相对 VPR 小节线的真实全局相位偏移（例如恒定 `+100 ms` / `+120 ticks`）与局部变速漂移。
  2. **逐乐句 F0 + 发声活动度滑动互相关（Phrase-level Lag Search）**：按休止间隔（如 `≥250 ms`）切分乐句，将乐谱预期 F0 曲线与参考原声真实 F0 + RMS 掩码在 `[-300 ms, +300 ms]` 内做联合打分，直接定位整句抢拍/慢拍（可瞬间暴露整段 `±120 ticks` 错拍与中途掉拍点）。
  3. **辅音高频能量与静音边界剖面（Consonant / Sokuon Profiling）**：结合高频比（`>2.5 kHz / 120–2000 Hz` 定位清擦音 `s`/`S`/`ts` 与塞音爆破）及短时 RMS 谷值（定位促音 `っ` 闭合静音时长），精准还原清辅音起音与促音发声/停顿比例。
  - **实现建议**：此类 DSP 更适合交给具备 Python (`numpy`/`scipy`) 或专用音频工具链的 Agent 按需执行，而不是硬塞进零原生依赖的 Node/TS MCP 服务器中。
