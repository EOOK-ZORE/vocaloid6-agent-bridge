import { AI_EXP_KEYS, KNOWN_CONTROLLERS } from "../vpr/constants.js";
import { BridgeError, type ToolResult } from "../types/protocol.js";
import { okResult } from "../runtime.js";

export interface ActionSchemaDoc {
  tool: "v6_query" | "v6_command" | "v6_review" | "v6_editor" | "v6_status";
  action: string;
  requiresWriteContext: boolean;
  summary: string;
  args: Record<string, string>;
  notes?: string[];
}

const ACTION_DOCS: Record<string, ActionSchemaDoc> = {
  // v6_query actions
  project_overview: {
    tool: "v6_query",
    action: "project_overview",
    requiresWriteContext: false,
    summary: "读取 .vpr 工程基础信息、BPM、拍号、声库声明与轨道摘要。",
    args: {
      projectPath: "string? — 目标 .vpr 路径（省略则使用已绑定工程）",
    },
  },
  track_notes: {
    tool: "v6_query",
    action: "track_notes",
    requiresWriteContext: false,
    summary: "有界切片读取轨道/Part/小节范围内的音符与可选 AI 参数/曲线。",
    args: {
      projectPath: "string? — 目标 .vpr 路径",
      trackIndex: "integer — 0-based 轨道索引",
      partIndex: "integer? — 0-based Part 索引（省略返回该轨全部 Part）",
      barStart: "integer? — 起始小节号（1-based，默认 1）",
      barEnd: "integer? — 结束小节号（1-based，包含）",
      includeAiExp: "boolean? — 是否包含 12 项 aiExp",
      includeMidiEffects: "boolean? — 是否包含 Part 级 midiEffects",
      includeControllers: "boolean? — 是否包含区间内自动化曲线事件",
      dense: "boolean? — 紧凑数组视图以节省上下文",
      maxNotes: "integer? — 单次返回最大音符数（默认 256）",
    },
  },
  list_snapshots: {
    tool: "v6_query",
    action: "list_snapshots",
    requiresWriteContext: false,
    summary: "列出指定工程的本地 Undo 快照历史记录。",
    args: {
      projectPath: "string? — 目标 .vpr 路径",
      limit: "integer? — 返回条数上限（默认 20）",
    },
  },
  prepare_lyrics: {
    tool: "v6_query",
    action: "prepare_lyrics",
    requiresWriteContext: false,
    summary: "预检日文/英文/中文/三语混唱歌词切拍（日文 mora/拗音/促音；英文多音节拆分；中文多音字拼音；[ja]/[en]/[zh] 混唱标签）。",
    args: {
      text: "string — 原始歌词文本（混唱支持 [ja]... [en]... [zh]... 标签或自动脚本切分）",
      lang: "'ja' | 'en' | 'zh' | 'mixed' | 'auto'? — 语种模式（默认 auto）",
      readings: "Record<string, string>? — 日文汉字读音映射表，例如 {\"桜\":\"さくら\"}",
      customSyllables: "Record<string, string[]>? — 英文自定义多音节切分覆盖表",
      customPinyin: "Record<string, string>? — 中文多音字/词组拼音覆盖表，例如 {\"重逢\":\"chong feng\"}",
      explicitPhonemes: "Record<string, string>? — 按音节文本覆盖显式 X-SAMPA（自动锁定 isProtected=true）",
      phonemeOverridesByIndex: "Record<number, string>? — 按 0-based 拍索引覆盖显式 X-SAMPA",
      sokuonPolicy: "'keep' | 'sil_note' | 'skip'? — 日文促音 っ/ッ 策略",
      lockNPhoneme: "boolean? — 是否将日文拨音 ん/ン 显式锁定为 N\\",
    },
  },
  query_curve: {
    tool: "v6_query",
    action: "query_curve",
    requiresWriteContext: false,
    summary: "读取指定轨道/Part 自动化曲线在区间内的统计摘要（min/max/mean）、原始点与等距采样。",
    args: {
      projectPath: "string? — 目标 .vpr 路径",
      trackIndex: "integer — 0-based 轨道索引",
      partIndex: "integer? — 0-based Part 索引（默认 0）",
      controllerName: `string — 曲线名（如 ${KNOWN_CONTROLLERS.slice(0, 6).join(", ")} 等）`,
      barStart: "integer? — 起始小节（1-based）",
      barEnd: "integer? — 结束小节（1-based，包含）",
      rangeStartTick: "integer? — 相对 Part 起始 tick（优先于 barStart）",
      rangeEndTick: "integer? — 相对 Part 结束 tick（优先于 barEnd）",
      sampleStepTicks: "integer? — 等距采样步长（如 120 / 240）",
      includeRawEvents: "boolean? — 是否返回原始事件点（默认 true）",
    },
  },
  inspect_score: {
    tool: "v6_query",
    action: "inspect_score",
    requiresWriteContext: false,
    summary: "只读体检本地 MIDI (.mid) / MusicXML (.musicxml/.xml/.mxl) / VSQX (.vsqx) 曲谱，预览轨道、复音重叠、音域与歌词。",
    args: {
      scorePath: "string — 本地曲谱文件路径",
    },
  },

  // v6_command actions
  create_project: {
    tool: "v6_command",
    action: "create_project",
    requiresWriteContext: false,
    summary: "新建符合 VPR 6.5.1 规范的空白工程（默认含 1 条 type=2 VOCALOID:AI 轨）。",
    args: {
      projectPath: "string — 输出 .vpr 文件路径",
      title: "string? — 工程标题（默认取文件名）",
      bpm: "number? — 曲速 BPM（默认 120）",
      voice: "string? — 声库名或 16 位 compID（缺省自动选第一个可用本机 AI 声库）",
      trackType: "0 | 2? — 轨道类型（默认 2 = AI 轨）",
      trackName: "string? — 轨道名称",
      overwrite: "boolean? — 若目标文件已存在是否允许覆盖（默认 false）",
    },
  },
  compose_draft: {
    tool: "v6_command",
    action: "compose_draft",
    requiresWriteContext: false,
    summary: "生成可发声的 AI 轨 .vpr 初稿（内置纯 TS 作曲引擎 + 可选外部 HTTP 作曲 Provider 如 MIDI-GPT，支持日/英/中/三语混唱）。",
    args: {
      projectPath: "string — 输出 .vpr 文件路径",
      lyrics: "string — 歌词文本（支持日文假名/英文/中文汉字/三语混唱）",
      lang: "'ja' | 'en' | 'zh' | 'mixed' | 'auto'? — 语种模式",
      readings: "Record<string, string>? — 日文汉字转假名映射表",
      customSyllables: "Record<string, string[]>? — 英文自定义音节拆分表",
      customPinyin: "Record<string, string>? — 中文多音字/词组拼音覆盖表",
      key: "string? — 调性（如 C / Dm / Eb / F#m，默认 C）",
      scale: "'major' | 'minor' | 'pentatonic' | 'minor_penta'? — 音阶",
      tempo: "number? — BPM（默认 120）",
      structure: "'simple' | 'pop' | 'ballad'? — 歌曲结构模板（默认 pop）",
      emotion: "string? — happy/sad/gentle/passionate/rock/calm/default 或中文别名",
      voice: "string? — 声库名或 16 位 compID",
      engine: "'auto' | 'builtin' | 'external'? — 作曲引擎选择（auto 在配置了外部 URL 时优先外部）",
      providerUrl: "string? — 可选：覆盖环境变量 V6MCP_EXTERNAL_COMPOSER_URL 的外部作曲服务地址",
      fallbackToBuiltin: "boolean? — 外部作曲服务失败时是否自动降级内置引擎（默认 true）",
      seed: "integer? — 随机种子（默认 42）",
      overwrite: "boolean? — 若目标文件已存在是否覆盖（默认 false）",
    },
  },
  add_notes: {
    tool: "v6_command",
    action: "add_notes",
    requiresWriteContext: true,
    summary: "向指定轨道/Part 追加音符（自动执行非空 phoneme 门禁与时间排序）。",
    args: {
      projectPath: "string? — 目标 .vpr 路径",
      trackIndex: "integer — 目标人声轨索引（禁止 audio 轨）",
      partIndex: "integer? — 目标 Part 索引（默认 0）",
      notes: "Array<{ pos, duration, number, lyric, phoneme?, isProtected?, langID?, velocity?, isAiVibratoEnabled?, aiExp? }>",
    },
  },
  edit_notes: {
    tool: "v6_command",
    action: "edit_notes",
    requiresWriteContext: true,
    summary: "按 noteIndex 局部微创修改音符属性（音高、起止、歌词、音素、langID、12 项 aiExp 等）。",
    args: {
      projectPath: "string? — 目标 .vpr 路径",
      trackIndex: "integer — 目标轨道索引",
      partIndex: "integer? — 目标 Part 索引（默认 0）",
      edits: "Array<{ noteIndex, pos?, duration?, number?, velocity?, lyric?, phoneme?, isProtected?, langID?, isAiVibratoEnabled?, aiExp? }>",
    },
    notes: [
      `aiExp 支持的 12 项（0.0–1.0，默认 0.5）：${AI_EXP_KEYS.join(", ")}`,
      "严禁将 phoneme 设为 '' 或 null；需触发官方 G2PA 请设 phoneme='a' 且 isProtected=false。",
    ],
  },
  delete_notes: {
    tool: "v6_command",
    action: "delete_notes",
    requiresWriteContext: true,
    summary: "按 noteIndex 列表或小节区间删除音符。",
    args: {
      projectPath: "string? — 目标 .vpr 路径",
      trackIndex: "integer — 目标轨道索引",
      partIndex: "integer? — 目标 Part 索引（默认 0）",
      noteIndices: "integer[]? — 要删除的 noteIndex 数组",
      barStart: "integer? — 按小节删除时的起始小节（1-based）",
      barEnd: "integer? — 按小节删除时的结束小节（1-based，包含）",
    },
  },
  set_lyrics: {
    tool: "v6_command",
    action: "set_lyrics",
    requiresWriteContext: true,
    summary: "按日文假名或英文音节拆分批量填入音符歌词（自动非空占位触发 G2PA，支持花腔 '-' 延音）。",
    args: {
      projectPath: "string? — 目标 .vpr 路径",
      trackIndex: "integer — 目标轨道索引",
      partIndex: "integer? — 目标 Part 索引（默认 0）",
      text: "string — 歌词文本",
      lang: "'ja' | 'en' | 'auto'? — 语种模式（默认 auto）",
      readings: "Record<string, string>? — 日文汉字转假名表",
      customSyllables: "Record<string, string[]>? — 英文多音节自定义拆分表",
      startNoteIndex: "integer? — 起始音符索引（默认 0）",
      explicitPhonemes: "Record<string, string>? — 显式音素覆盖表",
      phonemeOverridesByIndex: "Record<number, string>? — 按拍索引显式音素覆盖表",
      melismaMode: "'none' | 'extend_tail'? — 当音符多于拍数时是否在尾音自动补 '-' 延音",
    },
  },
  tune_ai_expression: {
    tool: "v6_command",
    action: "tune_ai_expression",
    requiresWriteContext: true,
    summary: "按小节区间或音符索引批量精调 VOCALOID:AI 表现力（预设 / 12 项 aiExp 绝对值与相对偏移 / 长音尾颤 / VoiceColor & Breath）。",
    args: {
      projectPath: "string? — 目标 .vpr 路径",
      trackIndex: "integer — 目标 AI 轨索引（必须 type=2）",
      partIndex: "integer? — 目标 Part 索引（默认 0）",
      barStart: "integer? — 起始小节（1-based）",
      barEnd: "integer? — 结束小节（1-based，包含）",
      noteIndices: "integer[]? — 可选：显式指定音符索引列表",
      preset: "'neutral' | 'natural_ballad' | 'bright_pop' | 'breathy_intimate' | 'dramatic_chorus'? — 克制型 AI 表现力预设",
      aiExpSet: "Partial<VprAiExp>? — 绝对赋值（自动钳位 0.0–1.0）",
      aiExpDelta: "Partial<VprAiExp>? — 相对增量（自动钳位 0.0–1.0）",
      isAiVibratoEnabled: "boolean? — 批量开关 AI 颤音",
      longNoteVibratoFollowingDepth: "number? — 仅对长音施加尾颤深度（0.0–1.0）",
      longNoteMinDurationTicks: "integer? — 长音判定阈值 tick（默认 720）",
      applyPartEffectsFromPreset: "boolean? — 是否同步应用预设中的 VoiceColor/Breath（默认 true）",
    },
  },
  transform_curve: {
    tool: "v6_command",
    action: "transform_curve",
    requiresWriteContext: true,
    summary: "对 Part 级控制器曲线执行区间局部变换（replace / ramp 渐强渐弱 / offset 偏移缩放 / smooth 平滑简化 / clear 清空），绝不误伤区间外手调曲线。",
    args: {
      projectPath: "string? — 目标 .vpr 路径",
      trackIndex: "integer — 目标轨道索引",
      partIndex: "integer? — 目标 Part 索引（默认 0）",
      controllerName: `string — 曲线名（已知：${KNOWN_CONTROLLERS.join(", ")}）`,
      mode: "'replace' | 'ramp' | 'offset' | 'smooth' | 'clear'",
      barStart: "integer? — 区间起始小节（1-based）",
      barEnd: "integer? — 区间结束小节（1-based，包含）",
      rangeStartTick: "integer? — 相对 Part 起始 tick（优先于 barStart）",
      rangeEndTick: "integer? — 相对 Part 结束 tick（优先于 barEnd）",
      events: "Array<{ pos, value }>? — mode=replace 时的新点集",
      startValue: "number? — mode=ramp 起始值",
      endValue: "number? — mode=ramp 结束值",
      stepTicks: "integer? — mode=ramp 步长 tick（默认 120）",
      curveShape: "'linear' | 'ease_in_out' | 'exp'? — mode=ramp 曲线形状",
      delta: "number? — mode=offset 叠加增量",
      scale: "number? — mode=offset 缩放倍率",
      windowSize: "integer? — mode=smooth 移动平均窗口大小（默认 3）",
      simplifyTolerance: "number? — mode=smooth 共线简化容差",
    },
  },
  import_score: {
    tool: "v6_command",
    action: "import_score",
    requiresWriteContext: false,
    summary: "将本地 MIDI / MusicXML / VSQX 指定轨道经单声部清洗后安全导入为新 .vpr 或既有 .vpr 的新 AI 轨（导入既有工程时需 writeIntent contextId，默认不篡改原曲速）。",
    args: {
      scorePath: "string — 本地曲谱文件路径 (.mid/.midi/.musicxml/.xml/.mxl/.vsqx)",
      projectPath: "string — 目标 .vpr 文件路径",
      sourceTrackIndex: "integer? — 要导入的曲谱轨道索引（省略自动选首个非鼓轨）",
      createNew: "boolean? — true=新建 .vpr（无需 contextId）；false=追加到已有 .vpr（需 contextId，默认按文件是否存在自动判断）",
      overwrite: "boolean? — createNew=true 且目标已存在时是否覆盖（默认 false）",
      monophonicStrategy: "'highest' | 'lowest' | 'first'? — 复音和弦单声部化策略（默认 highest）",
      voice: "string? — 声库名或 16 位 compID",
      trackName: "string? — 新轨道名称",
      defaultLangID: "0 | 1 | 4? — 导入音符默认语种（默认 0=ja）",
      applyTempo: "boolean? — 追加到既有工程时是否同步覆盖原曲速（默认 false，绝不静默篡改）",
    },
  },
  export_score: {
    tool: "v6_command",
    action: "export_score",
    requiresWriteContext: false,
    summary: "将 .vpr 人声轨导出为标准 SMF Format 1 MIDI（含 Tempo、拍号、轨名与 UTF-8 歌词事件），用于与 synthv-agent-bridge / DAW 双向曲谱流转。",
    args: {
      projectPath: "string? — 源 .vpr 路径（省略则用已绑定工程）",
      outPath: "string — 目标 .mid 输出路径",
      trackIndices: "integer[]? — 可选：仅导出指定人声轨索引",
      includeLyrics: "boolean? — 是否写入 UTF-8 歌词事件（默认 true）",
    },
  },
  generate_harmony: {
    tool: "v6_command",
    action: "generate_harmony",
    requiresWriteContext: true,
    summary: "基于主唱轨自动生成自然调内和声 AI 轨（高/低三度、高/低六度、高/低八度），含音域折返保护与柔和融合调教。",
    args: {
      projectPath: "string? — 目标 .vpr 路径",
      sourceTrackIndex: "integer — 主唱轨道索引",
      sourcePartIndex: "integer? — 主唱 Part 索引（默认 0）",
      key: "string — 调性（如 C / Am / Eb / F#m）",
      scale: "'major' | 'minor'? — 音阶（缺省由调名自动推断）",
      interval: "'third_above' | 'third_below' | 'sixth_above' | 'sixth_below' | 'octave_above' | 'octave_below'",
      barStart: "integer? — 仅对指定小节起始生成和声（1-based）",
      barEnd: "integer? — 仅对指定小节结束生成和声（1-based，包含）",
      voice: "string? — 可选：为和声轨指定独立 AI 声库（缺省沿用主唱声库）",
      trackName: "string? — 和声轨名称",
      velocityScale: "number? — 力度缩放系数（默认 0.82）",
    },
  },
  set_voice: {
    tool: "v6_command",
    action: "set_voice",
    requiresWriteContext: true,
    summary: "切换轨道/Part 所用声库与启用语种列表（自动同步 sequence.voices 声明）。",
    args: {
      projectPath: "string? — 目标 .vpr 路径",
      trackIndex: "integer — 目标人声轨索引",
      partIndex: "integer? — 目标 Part 索引（省略则应用于该轨全部 Part）",
      voice: "string — 声库名或 16 位 compID",
      langIDs: "integer[]? — AI 轨启用语种集合（如 [0, 1, 4]）",
    },
  },
  set_midi_effects: {
    tool: "v6_command",
    action: "set_midi_effects",
    requiresWriteContext: true,
    summary: "修改 Part 级 midiEffects（VoiceColor S5* / Take Lane630 / Breath / SingingSkill / RobotVoice）。",
    args: {
      projectPath: "string? — 目标 .vpr 路径",
      trackIndex: "integer — 目标轨道索引",
      partIndex: "integer? — 目标 Part 索引（默认 0）",
      effects: "Array<{ id, isBypassed?, parameters?: Record<string, number | string> }>",
    },
  },
  set_controllers: {
    tool: "v6_command",
    action: "set_controllers",
    requiresWriteContext: true,
    summary: "对 Part 级控制器曲线执行区间局部写入（保留区间外原有手调点）。",
    args: {
      projectPath: "string? — 目标 .vpr 路径",
      trackIndex: "integer — 目标轨道索引",
      partIndex: "integer? — 目标 Part 索引（默认 0）",
      controllerName: `string — 曲线名（已知：${KNOWN_CONTROLLERS.join(", ")}）`,
      rangeStartTick: "integer? — 局部替换起始 tick（相对 Part）",
      rangeEndTick: "integer? — 局部替换结束 tick（相对 Part）",
      events: "Array<{ pos: number, value: number }> — 区间内写入的新事件点（空数组表示清空该区间）",
    },
  },
  import_template_voicebanks: {
    tool: "v6_command",
    action: "import_template_voicebanks",
    requiresWriteContext: false,
    summary: "从 VOCALOID6 创建的模板 .vpr 采集真实 compID / name / langIDs 并合并至本地声库缓存（用于补全内置 .vtb2 声库）。",
    args: {
      templateVprPath: "string — 模板 .vpr 文件路径",
    },
  },
  rollback: {
    tool: "v6_command",
    action: "rollback",
    requiresWriteContext: false,
    summary: "将目标 .vpr 原子回滚到指定或最近一次本地快照（回滚前自动备份当前版本）。",
    args: {
      projectPath: "string? — 目标 .vpr 路径",
      snapshotId: "string? — 目标快照 ID（省略则回滚到最近快照）",
    },
  },

  // v6_review actions
  preflight: {
    tool: "v6_review",
    action: "preflight",
    requiresWriteContext: false,
    summary: "只读静态工程预检：检测空 phoneme 红线、音符重叠、极短音符、音域越界、汉字/英文多音节 G2PA 退化与声库有效性。",
    args: {
      projectPath: "string? — 目标 .vpr 路径",
      minPitch: "integer? — 最低建议 MIDI 音高（默认 48 / C3）",
      maxPitch: "integer? — 最高建议 MIDI 音高（默认 84 / C6）",
      minNoteMs: "number? — 过短音符阈值毫秒（默认 50）",
    },
  },
  wav_basic: {
    tool: "v6_review",
    action: "wav_basic",
    requiresWriteContext: false,
    summary: "轻量版干声 WAV 客观质检（BS.1770 LUFS / LRA、有效时长、首尾与内部长静音、峰值/削波、立体声声道平衡）并自动关联对应 .vpr 版本哈希。",
    args: {
      wavPath: "string? — WAV 文件路径（省略则自动分析热文件夹中最新 WAV）",
      projectPath: "string? — 可选：显式关联的目标 .vpr 路径",
    },
  },
  watch_folder: {
    tool: "v6_review",
    action: "watch_folder",
    requiresWriteContext: false,
    summary: "扫描热文件夹中导出的干声 WAV，并自动将新 WAV 绑定到当前活跃 .vpr 的 SHA-256 版本。",
    args: {
      projectPath: "string? — 可选：显式关联的目标 .vpr 路径",
    },
  },
  score_audio_align: {
    tool: "v6_review",
    action: "score_audio_align",
    requiresWriteContext: false,
    summary: "深度“乐谱—音频”对齐质检：用 YIN F0 与包络逐音符/逐乐句计算音高偏差（cent + 置信区间）与起止时值偏差（ms），检出跑调、抢拍/拖拍与漏唱。",
    args: {
      projectPath: "string? — 基准 .vpr 工程路径",
      wavPath: "string? — 纯干声 WAV 路径（省略则自动取热文件夹最新 WAV）",
      trackIndex: "integer? — 基准人声轨索引（默认 0）",
      partIndex: "integer? — 基准 Part 索引（默认 0）",
      audioOffsetSec: "number? — 音频起音时间偏移补偿（秒，默认 0）",
      pitchToleranceCents: "number? — 跑调判定阈值音分（默认 25）",
      timingToleranceMs: "number? — 抢拍/拖拍判定阈值毫秒（默认 60）",
      searchWindowMs: "number? — 起止包络局部搜索窗口毫秒（默认 220）",
      onlyIssues: "boolean? — true=仅返回存在异常的音符以压缩上下文",
    },
  },
};

export function handleDescribe(action?: string): ToolResult<Record<string, unknown>> {
  if (action && action.trim().length > 0) {
    const doc = ACTION_DOCS[action.trim()];
    if (!doc) {
      throw new BridgeError("INVALID_ARGS", `未知 action: ${action}`, {
        details: { availableActions: Object.keys(ACTION_DOCS) },
      });
    }
    return okResult({ schema: doc });
  }

  return okResult({
    bridge: "vocaloid6-agent-bridge",
    vprBaseline: "6.5.1 (VOCALOID6 6.12.0.1 verified)",
    workflowProtocol: [
      "1. 修改已有工程前，请确认用户在 VOCALOID6 中已按 Ctrl+S 保存。",
      "2. 调用 v6_query(contextMode='writeIntent') 读取目标切片并获取 contextId。",
      "3. 携带 contextId 调用 v6_command 执行原子修改（自动归档本地快照 + 写入门禁）。",
      "4. 改盘完成后引导用户在 VOCALOID6 中执行 File → Revert（快捷键 FileRevertCommand）1 秒热重载试听。",
    ],
    guardrails: {
      trackTypes: { 0: "classic", 1: "audio (readOnly)", 2: "ai (VOCALOID:AI)" },
      phonemeRule:
        "phoneme 严禁为 '' / null / 省略；非空占位 'a' + isProtected=false 触发官方 G2PA；显式覆写时设 isProtected=true。",
      langIDs: { 0: "ja", 1: "en", 4: "zh" },
    },
    tools: {
      v6_status: "探测本机 VOCALOID6 进程/版本、声库、活动工程、快照与热文件夹状态",
      v6_describe: "列出能力目录，或传 action 获取单动作完整入参 Schema",
      v6_query: [
        "project_overview",
        "track_notes",
        "query_curve",
        "list_snapshots",
        "prepare_lyrics",
        "inspect_score",
      ],
      v6_command: [
        "create_project",
        "compose_draft",
        "add_notes",
        "edit_notes",
        "delete_notes",
        "set_lyrics",
        "set_voice",
        "set_midi_effects",
        "set_controllers",
        "tune_ai_expression",
        "transform_curve",
        "import_score",
        "export_score",
        "generate_harmony",
        "import_template_voicebanks",
        "rollback",
      ],
      v6_review: ["preflight", "wav_basic", "watch_folder", "score_audio_align"],
      v6_editor: ["bind_project", "open_or_reload", "revert_guide"],
    },
  });
}
