import type { VprAiExp, VprMidiEffect, VprTimeSigEvent, VprVersion } from "../types/vpr.js";

/** VPR 每四分音符 tick 数 */
export const TICKS_PER_BEAT = 480;

/** 实测验证的 VPR 协议基线版本（VOCALOID6 6.12.0.1） */
export const VPR_DEFAULT_VERSION: Readonly<VprVersion> = {
  major: 6,
  minor: 5,
  revision: 1,
};

export const VPR_VENDER = "Yamaha Corporation";
export const VPR_SEQUENCE_ENTRY = "Project/sequence.json";
export const VPR_AUDIO_DIR_ENTRY = "Project/Audio/";

/** 轨道类型常量 */
export const TRACK_TYPE = {
  CLASSIC: 0,
  AUDIO: 1,
  AI: 2,
} as const;

export const TRACK_TYPE_LABELS: Record<number, string> = {
  0: "classic",
  1: "audio",
  2: "ai",
};

/** 语种 ID 常量 */
export const LANG_ID = {
  JAPANESE: 0,
  ENGLISH: 1,
  CHINESE: 4,
} as const;

export const LANG_ID_LABELS: Record<number, string> = {
  0: "ja",
  1: "en",
  4: "zh",
};

/** 安全触发 V6 原生 G2PA 的非空占位音素（严禁使用 "" / null / 省略） */
export const SAFE_G2PA_PLACEHOLDER_PHONEME = "a";

/** V6 AI 轨 Note 级 12 项 aiExp 默认值（范围 0.0–1.0，默认 0.5） */
export const AI_EXP_KEYS = [
  "pitchFine",
  "pitchDriftStart",
  "pitchDriftEnd",
  "pitchScalingCenter",
  "pitchScalingOrigin",
  "pitchTransitionStart",
  "pitchTransitionEnd",
  "amplitudeWhole",
  "amplitudeStart",
  "amplitudeEnd",
  "vibratoLeadingDepth",
  "vibratoFollowingDepth",
] as const;

export type AiExpKey = (typeof AI_EXP_KEYS)[number];

export function createDefaultAiExp(): VprAiExp {
  return {
    pitchFine: 0.5,
    pitchDriftStart: 0.5,
    pitchDriftEnd: 0.5,
    pitchScalingCenter: 0.5,
    pitchScalingOrigin: 0.5,
    pitchTransitionStart: 0.5,
    pitchTransitionEnd: 0.5,
    amplitudeWhole: 0.5,
    amplitudeStart: 0.5,
    amplitudeEnd: 0.5,
    vibratoLeadingDepth: 0.5,
    vibratoFollowingDepth: 0.5,
  };
}

/** V6 AI Part 默认 midiEffects（与本机 V6 6.12.0.1 实测保存格式一致） */
export function createDefaultAiMidiEffects(): VprMidiEffect[] {
  return [
    {
      id: "SingingSkill",
      isBypassed: false,
      isFolded: false,
      parameters: [
        { name: "Skill", value: 5 },
        { name: "Amount", value: 5 },
        { name: "Name", value: "75F04D2B-D8E4-44b8-939B-41CD101E08FD" },
      ],
    },
    {
      id: "VoiceColor",
      isBypassed: true,
      isFolded: false,
      parameters: [
        { name: "Exciter", value: 0 },
        { name: "Growl", value: 0 },
        { name: "Breathiness", value: 0 },
        { name: "Air", value: 0 },
        { name: "Mouth", value: 0 },
        { name: "Character", value: 0 },
        { name: "S5Expression", value: 50 },
        { name: "S5Air", value: 0 },
        { name: "S5Character", value: 0 },
      ],
    },
    {
      id: "RobotVoice",
      isBypassed: true,
      isFolded: false,
      parameters: [{ name: "Mode", value: 1 }],
    },
    {
      id: "Breath",
      isBypassed: true,
      isFolded: false,
      parameters: [
        { name: "Mode", value: 1 },
        { name: "Type", value: 0 },
        { name: "Exhalation", value: 5 },
      ],
    },
    {
      id: "Take",
      isBypassed: false,
      isFolded: false,
      parameters: [{ name: "Lane630", value: 0 }],
    },
  ];
}

/** 已知 V6 控制器名称集合（经典轨 11 项 + AI 轨已实测项） */
export const KNOWN_CONTROLLERS = [
  "dynamics",
  "brightness",
  "clearness",
  "pitchBend",
  "pitchBendSens",
  "portamento",
  "breathiness",
  "character",
  "air",
  "exciter",
  "growl",
  "s5Air",
  "s5Expression",
  "s5Character",
] as const;

/** 计算每小节 tick 数（根据拍号事件列表，默认 4/4 = 1920） */
export function getBarDurationTicks(numer: number, denom: number): number {
  const safeNumer = numer > 0 ? numer : 4;
  const safeDenom = denom > 0 ? denom : 4;
  return Math.round((TICKS_PER_BEAT * 4 * safeNumer) / safeDenom);
}

/** 将 1-based 小节号换算为绝对 tick（支持变速拍号） */
export function barToTick(bar1Based: number, timeSigs: VprTimeSigEvent[] = []): number {
  const targetBar0 = Math.max(0, Math.floor(bar1Based) - 1);
  if (timeSigs.length === 0) {
    return targetBar0 * getBarDurationTicks(4, 4);
  }
  const sorted = [...timeSigs].sort((a, b) => a.bar - b.bar);
  let currentBar = 0;
  let currentTick = 0;
  let numer = 4;
  let denom = 4;

  for (const ev of sorted) {
    if (ev.bar > targetBar0) {
      break;
    }
    if (ev.bar > currentBar) {
      currentTick += (ev.bar - currentBar) * getBarDurationTicks(numer, denom);
      currentBar = ev.bar;
    }
    numer = ev.numer;
    denom = ev.denom;
  }
  if (targetBar0 > currentBar) {
    currentTick += (targetBar0 - currentBar) * getBarDurationTicks(numer, denom);
  }
  return currentTick;
}

/** 将绝对 tick 换算为 1-based 小节号 */
export function tickToBar(tick: number, timeSigs: VprTimeSigEvent[] = []): number {
  const safeTick = Math.max(0, tick);
  if (timeSigs.length === 0) {
    return Math.floor(safeTick / getBarDurationTicks(4, 4)) + 1;
  }
  const sorted = [...timeSigs].sort((a, b) => a.bar - b.bar);
  let currentBar = 0;
  let currentTick = 0;
  let numer = 4;
  let denom = 4;

  for (const ev of sorted) {
    if (ev.bar > currentBar) {
      const barTicks = getBarDurationTicks(numer, denom);
      const spanTicks = (ev.bar - currentBar) * barTicks;
      if (safeTick < currentTick + spanTicks) {
        return currentBar + Math.floor((safeTick - currentTick) / barTicks) + 1;
      }
      currentTick += spanTicks;
      currentBar = ev.bar;
    }
    numer = ev.numer;
    denom = ev.denom;
  }
  const finalBarTicks = getBarDurationTicks(numer, denom);
  return currentBar + Math.floor((safeTick - currentTick) / finalBarTicks) + 1;
}

/** MIDI 音高转音名（如 60 → "C4"） */
export function midiToNoteName(midi: number): string {
  const names = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];
  const clamped = Math.max(0, Math.min(127, Math.round(midi)));
  const name = names[clamped % 12] ?? "C";
  const octave = Math.floor(clamped / 12) - 1;
  return `${name}${octave}`;
}
