import { BridgeError } from "../types/protocol.js";
import type { VprAiExp, VprMidiEffect, VprNote, VprVocalPart } from "../types/vpr.js";
import { AI_EXP_KEYS, createDefaultAiExp } from "../vpr/constants.js";

/**
 * VOCALOID:AI 克制型表现力调教预设与参数值域校验。
 * 遵循策划书原则：AI 轨不灌高密度手工弯音，坚持低介入度微调 aiExp 与 S5 VoiceColor。
 */

export type AiExpressionPresetName =
  | "neutral"
  | "natural_ballad"
  | "bright_pop"
  | "breathy_intimate"
  | "dramatic_chorus";

export interface AiExpressionPreset {
  name: AiExpressionPresetName;
  description: string;
  aiExpSet: Partial<VprAiExp>;
  longNoteVibratoFollowingDepth?: number;
  longNoteMinDurationTicks?: number;
  isAiVibratoEnabled?: boolean;
  voiceColor?: {
    isBypassed: boolean;
    S5Expression?: number;
    S5Air?: number;
    S5Character?: number;
  };
  breath?: {
    isBypassed: boolean;
    Mode?: number;
    Type?: number;
    Exhalation?: number;
  };
}

export const AI_EXPRESSION_PRESETS: Record<AiExpressionPresetName, AiExpressionPreset> = {
  neutral: {
    name: "neutral",
    description: "归零还原默认 AI 表现力（全部 aiExp=0.5）",
    aiExpSet: createDefaultAiExp(),
    isAiVibratoEnabled: true,
    voiceColor: { isBypassed: true, S5Expression: 50, S5Air: 0, S5Character: 0 },
  },
  natural_ballad: {
    name: "natural_ballad",
    description: "自然抒情：柔和起音、略增气声与长音尾颤",
    aiExpSet: {
      amplitudeWhole: 0.46,
      amplitudeStart: 0.44,
      pitchTransitionStart: 0.45,
      pitchDriftEnd: 0.46,
    },
    longNoteVibratoFollowingDepth: 0.65,
    longNoteMinDurationTicks: 720,
    isAiVibratoEnabled: true,
    voiceColor: { isBypassed: false, S5Expression: 58, S5Air: 18, S5Character: 0 },
    breath: { isBypassed: false, Mode: 1, Type: 0, Exhalation: 4 },
  },
  bright_pop: {
    name: "bright_pop",
    description: "明亮流行：更清晰的咬字力度与利落音高过渡",
    aiExpSet: {
      amplitudeWhole: 0.6,
      amplitudeStart: 0.58,
      pitchTransitionStart: 0.58,
      pitchTransitionEnd: 0.55,
    },
    longNoteVibratoFollowingDepth: 0.56,
    longNoteMinDurationTicks: 960,
    isAiVibratoEnabled: true,
    voiceColor: { isBypassed: false, S5Expression: 65, S5Air: 5, S5Character: 8 },
  },
  breathy_intimate: {
    name: "breathy_intimate",
    description: "贴耳气声：轻柔动态、明显 S5Air 空气感与低颤音",
    aiExpSet: {
      amplitudeWhole: 0.38,
      amplitudeEnd: 0.4,
      vibratoLeadingDepth: 0.38,
      vibratoFollowingDepth: 0.42,
    },
    isAiVibratoEnabled: true,
    voiceColor: { isBypassed: false, S5Expression: 45, S5Air: 35, S5Character: -5 },
    breath: { isBypassed: false, Mode: 1, Type: 0, Exhalation: 5 },
  },
  dramatic_chorus: {
    name: "dramatic_chorus",
    description: "副歌张力：增强动态、音高缩放表现力与长音颤音",
    aiExpSet: {
      amplitudeWhole: 0.72,
      amplitudeStart: 0.62,
      pitchScalingCenter: 0.58,
      pitchTransitionStart: 0.6,
    },
    longNoteVibratoFollowingDepth: 0.72,
    longNoteMinDurationTicks: 720,
    isAiVibratoEnabled: true,
    voiceColor: { isBypassed: false, S5Expression: 74, S5Air: 10, S5Character: 10 },
  },
};

const MIDI_EFFECT_PARAM_BOUNDS: Record<string, Record<string, { min: number; max: number; integer?: boolean }>> = {
  SingingSkill: {
    Skill: { min: 0, max: 10, integer: true },
    Amount: { min: 0, max: 10, integer: true },
  },
  VoiceColor: {
    Exciter: { min: -100, max: 100, integer: true },
    Growl: { min: 0, max: 100, integer: true },
    Breathiness: { min: 0, max: 100, integer: true },
    Air: { min: -100, max: 100, integer: true },
    Mouth: { min: -100, max: 100, integer: true },
    Character: { min: -100, max: 100, integer: true },
    S5Expression: { min: 0, max: 100, integer: true },
    S5Air: { min: -100, max: 100, integer: true },
    S5Character: { min: -100, max: 100, integer: true },
    VoiceBlend: { min: 0, max: 100, integer: true },
  },
  RobotVoice: {
    Mode: { min: 0, max: 2, integer: true },
  },
  Breath: {
    Mode: { min: 0, max: 2, integer: true },
    Type: { min: 0, max: 1, integer: true },
    Exhalation: { min: 0, max: 5, integer: true },
  },
  Take: {
    Lane630: { min: 0, max: 64, integer: true },
  },
};

export function normalizeMidiEffectParamValue(
  effectId: string,
  paramName: string,
  value: number | string,
): number | string {
  if (typeof value === "string") return value;
  if (!Number.isFinite(value)) {
    throw new BridgeError("INVALID_ARGS", `midiEffect ${effectId}.${paramName} 必须为有限数字。`);
  }
  const bound = MIDI_EFFECT_PARAM_BOUNDS[effectId]?.[paramName];
  if (!bound) return value;
  const clamped = Math.max(bound.min, Math.min(bound.max, value));
  return bound.integer ? Math.round(clamped) : clamped;
}

export function upsertMidiEffect(
  part: VprVocalPart,
  id: string,
  patch: { isBypassed?: boolean; parameters?: Record<string, number | string> },
): void {
  if (!Array.isArray(part.midiEffects)) {
    part.midiEffects = [];
  }
  let eff: VprMidiEffect | undefined = part.midiEffects.find((e) => e.id === id);
  if (!eff) {
    eff = {
      id,
      isBypassed: patch.isBypassed ?? false,
      isFolded: false,
      parameters: [],
    };
    part.midiEffects.push(eff);
  }
  if (patch.isBypassed !== undefined) {
    eff.isBypassed = patch.isBypassed;
  }
  if (patch.parameters) {
    for (const [pName, rawVal] of Object.entries(patch.parameters)) {
      const normalized = normalizeMidiEffectParamValue(id, pName, rawVal);
      const existing = eff.parameters.find((p) => p.name === pName);
      if (existing) {
        existing.value = normalized;
      } else {
        eff.parameters.push({ name: pName, value: normalized });
      }
    }
  }
}

function clamp01(v: number): number {
  return Math.max(0, Math.min(1, Number(v.toFixed(4))));
}

export interface TuneAiExpressionOptions {
  preset?: AiExpressionPresetName;
  aiExpSet?: Partial<VprAiExp>;
  aiExpDelta?: Partial<VprAiExp>;
  isAiVibratoEnabled?: boolean;
  longNoteVibratoFollowingDepth?: number;
  longNoteMinDurationTicks?: number;
  applyPartEffectsFromPreset?: boolean;
}

/**
 * 对目标音符集合批量应用 AI 表现力调教（支持预设 + 绝对赋值 + 相对偏移 + 长音自动尾颤）。
 */
export function applyAiExpressionTuning(
  part: VprVocalPart,
  targetNotes: VprNote[],
  opts: TuneAiExpressionOptions,
): { modifiedNoteCount: number; presetApplied: string | null } {
  const preset = opts.preset ? AI_EXPRESSION_PRESETS[opts.preset] : undefined;
  if (opts.preset && !preset) {
    throw new BridgeError("INVALID_ARGS", `未知 AI 表现力预设: ${opts.preset}`, {
      details: { availablePresets: Object.keys(AI_EXPRESSION_PRESETS) },
    });
  }

  const effectiveSet: Partial<VprAiExp> = {
    ...(preset?.aiExpSet ?? {}),
    ...(opts.aiExpSet ?? {}),
  };
  const longVibDepth =
    opts.longNoteVibratoFollowingDepth ?? preset?.longNoteVibratoFollowingDepth;
  const longMinDur = opts.longNoteMinDurationTicks ?? preset?.longNoteMinDurationTicks ?? 720;
  const vibEnabled = opts.isAiVibratoEnabled ?? preset?.isAiVibratoEnabled;

  for (const note of targetNotes) {
    const aiExp = note.aiExp ?? createDefaultAiExp();

    for (const key of AI_EXP_KEYS) {
      const setVal = effectiveSet[key];
      if (typeof setVal === "number" && Number.isFinite(setVal)) {
        aiExp[key] = clamp01(setVal);
      }
      const deltaVal = opts.aiExpDelta?.[key];
      if (typeof deltaVal === "number" && Number.isFinite(deltaVal)) {
        aiExp[key] = clamp01(aiExp[key] + deltaVal);
      }
    }

    if (longVibDepth !== undefined && note.duration >= longMinDur) {
      aiExp.vibratoFollowingDepth = clamp01(longVibDepth);
    }

    note.aiExp = aiExp;
    if (vibEnabled !== undefined) {
      note.isAiVibratoEnabled = vibEnabled;
    }
  }

  if (preset && opts.applyPartEffectsFromPreset !== false) {
    if (preset.voiceColor) {
      const vcParams: Record<string, number> = {};
      if (preset.voiceColor.S5Expression !== undefined) vcParams.S5Expression = preset.voiceColor.S5Expression;
      if (preset.voiceColor.S5Air !== undefined) vcParams.S5Air = preset.voiceColor.S5Air;
      if (preset.voiceColor.S5Character !== undefined) vcParams.S5Character = preset.voiceColor.S5Character;
      upsertMidiEffect(part, "VoiceColor", {
        isBypassed: preset.voiceColor.isBypassed,
        parameters: vcParams,
      });
    }
    if (preset.breath) {
      const bParams: Record<string, number> = {};
      if (preset.breath.Mode !== undefined) bParams.Mode = preset.breath.Mode;
      if (preset.breath.Type !== undefined) bParams.Type = preset.breath.Type;
      if (preset.breath.Exhalation !== undefined) bParams.Exhalation = preset.breath.Exhalation;
      upsertMidiEffect(part, "Breath", {
        isBypassed: preset.breath.isBypassed,
        parameters: bParams,
      });
    }
  }

  return {
    modifiedNoteCount: targetNotes.length,
    presetApplied: preset?.name ?? null,
  };
}
