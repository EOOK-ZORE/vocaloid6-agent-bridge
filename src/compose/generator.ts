import type { VprAiExp, VprNote } from "../types/vpr.js";
import { buildVprNote } from "../vpr/builder.js";
import { createDefaultAiExp, TICKS_PER_BEAT } from "../vpr/constants.js";
import { prepareLyricsUnified, type LyricLangMode } from "../lyrics/align.js";

/**
 * 纯 TypeScript 轻量规则/结构化自动作曲起稿引擎（前期内置，不强绑 PyTorch/外部权重）。
 * 后续可按需接入外部旋律生成 Provider 接口。
 */

export type ScaleName = "major" | "minor" | "pentatonic" | "minor_penta";
export type StructureName = "simple" | "pop" | "ballad";
export type EmotionName =
  | "default"
  | "happy"
  | "sad"
  | "gentle"
  | "passionate"
  | "rock"
  | "calm";

const SCALE_INTERVALS: Record<ScaleName, number[]> = {
  major: [0, 2, 4, 5, 7, 9, 11, 12],
  minor: [0, 2, 3, 5, 7, 8, 10, 12],
  pentatonic: [0, 2, 4, 7, 9, 12, 14, 16],
  minor_penta: [0, 3, 5, 7, 10, 12, 15, 17],
};

const KEY_OFFSETS: Record<string, number> = {
  C: 0, "C#": 1, Db: 1, D: 2, "D#": 3, Eb: 3, E: 4, F: 5,
  "F#": 6, Gb: 6, G: 7, "G#": 8, Ab: 8, A: 9, "A#": 10, Bb: 10, B: 11,
};

interface SectionSpec {
  name: string;
  bars: number;
  progression: number[];
  pitchShift: number;
  velocityDelta: number;
}

const STRUCTURES: Record<StructureName, SectionSpec[]> = {
  simple: [
    { name: "verse", bars: 4, progression: [0, 7, 9, 5], pitchShift: 0, velocityDelta: 0 },
    { name: "chorus", bars: 4, progression: [0, 7, 9, 5], pitchShift: 3, velocityDelta: 10 },
  ],
  pop: [
    { name: "verse", bars: 4, progression: [0, 7, 9, 5], pitchShift: 0, velocityDelta: -4 },
    { name: "chorus", bars: 4, progression: [9, 5, 0, 7], pitchShift: 4, velocityDelta: 12 },
    { name: "bridge", bars: 2, progression: [5, 7], pitchShift: -2, velocityDelta: 4 },
    { name: "chorus", bars: 4, progression: [0, 7, 9, 5], pitchShift: 5, velocityDelta: 14 },
  ],
  ballad: [
    { name: "verse", bars: 4, progression: [0, 9, 5, 7], pitchShift: -2, velocityDelta: -8 },
    { name: "chorus", bars: 4, progression: [9, 5, 0, 7], pitchShift: 3, velocityDelta: 8 },
    { name: "outro", bars: 2, progression: [5, 0], pitchShift: -3, velocityDelta: -10 },
  ],
};

interface EmotionProfile {
  baseMidi: number;
  velocity: number;
  noteBeats: number;
  maxStep: number;
  aiExpPatch: Partial<VprAiExp>;
  isAiVibratoEnabled: boolean;
}

const EMOTION_PROFILES: Record<EmotionName, EmotionProfile> = {
  default: {
    baseMidi: 62,
    velocity: 72,
    noteBeats: 1.0,
    maxStep: 2,
    aiExpPatch: {},
    isAiVibratoEnabled: true,
  },
  happy: {
    baseMidi: 65,
    velocity: 88,
    noteBeats: 0.75,
    maxStep: 3,
    aiExpPatch: { amplitudeWhole: 0.62, pitchTransitionStart: 0.58 },
    isAiVibratoEnabled: true,
  },
  sad: {
    baseMidi: 58,
    velocity: 58,
    noteBeats: 1.5,
    maxStep: 1,
    aiExpPatch: { amplitudeWhole: 0.4, pitchDriftEnd: 0.42, vibratoFollowingDepth: 0.62 },
    isAiVibratoEnabled: true,
  },
  gentle: {
    baseMidi: 60,
    velocity: 62,
    noteBeats: 1.25,
    maxStep: 1,
    aiExpPatch: { amplitudeWhole: 0.45, pitchTransitionStart: 0.42, vibratoLeadingDepth: 0.45 },
    isAiVibratoEnabled: true,
  },
  passionate: {
    baseMidi: 66,
    velocity: 98,
    noteBeats: 0.75,
    maxStep: 3,
    aiExpPatch: { amplitudeWhole: 0.75, vibratoFollowingDepth: 0.7, pitchScalingCenter: 0.58 },
    isAiVibratoEnabled: true,
  },
  rock: {
    baseMidi: 64,
    velocity: 108,
    noteBeats: 0.5,
    maxStep: 3,
    aiExpPatch: { amplitudeWhole: 0.82, amplitudeStart: 0.7, pitchTransitionStart: 0.65 },
    isAiVibratoEnabled: false,
  },
  calm: {
    baseMidi: 59,
    velocity: 60,
    noteBeats: 1.5,
    maxStep: 1,
    aiExpPatch: { amplitudeWhole: 0.42, vibratoLeadingDepth: 0.35, vibratoFollowingDepth: 0.35 },
    isAiVibratoEnabled: false,
  },
};

const EMOTION_ALIASES: Record<string, EmotionName> = {
  happy: "happy",
  快乐: "happy",
  开心: "happy",
  sad: "sad",
  悲伤: "sad",
  gentle: "gentle",
  温柔: "gentle",
  passionate: "passionate",
  激昂: "passionate",
  热情: "passionate",
  rock: "rock",
  摇滚: "rock",
  calm: "calm",
  平静: "calm",
  default: "default",
  默认: "default",
};

/** 确定性线性同余伪随机数，便于单测复现 */
function createSeededRng(seed: number): () => number {
  let state = (seed >>> 0) || 123456789;
  return () => {
    state = (1664525 * state + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

export function resolveKeyOffset(key?: string): { rootOffset: number; inferredMinor: boolean } {
  if (!key || !key.trim()) {
    return { rootOffset: 0, inferredMinor: false };
  }
  const trimmed = key.trim();
  const inferredMinor = trimmed.endsWith("m") && !trimmed.endsWith("maj");
  const baseKey = trimmed.replace(/(maj|min|m)$/i, "");
  const normalizedKey =
    baseKey.length > 0 ? baseKey[0]!.toUpperCase() + baseKey.slice(1) : "C";
  return {
    rootOffset: KEY_OFFSETS[normalizedKey] ?? 0,
    inferredMinor,
  };
}

export function resolveEmotion(emotion?: string): EmotionName {
  if (!emotion) return "default";
  const key = emotion.trim().toLowerCase();
  return EMOTION_ALIASES[key] ?? EMOTION_ALIASES[emotion.trim()] ?? "default";
}

export interface ComposeDraftInput {
  lyrics: string;
  lang?: LyricLangMode;
  readings?: Record<string, string>;
  customSyllables?: Record<string, string[]>;
  customPinyin?: Record<string, string>;
  key?: string;
  scale?: ScaleName;
  tempo?: number;
  structure?: StructureName;
  emotion?: string;
  seed?: number;
  startBar?: number;
}

export interface ComposeDraftOutput {
  notes: VprNote[];
  bpm: number;
  key: string;
  scale: ScaleName;
  structure: StructureName;
  emotion: EmotionName;
  warnings: string[];
  unconvertedKanji: string[];
}

/**
 * 根据歌词、调性、结构与情感生成可直接写入 V6 AI 轨的旋律音符序列。
 */
export function composeStructuredDraft(input: ComposeDraftInput): ComposeDraftOutput {
  const prepOpts: Parameters<typeof prepareLyricsUnified>[1] = {};
  if (input.lang) prepOpts.lang = input.lang;
  if (input.readings) prepOpts.readings = input.readings;
  if (input.customSyllables) prepOpts.customSyllables = input.customSyllables;
  if (input.customPinyin) prepOpts.customPinyin = input.customPinyin;
  const prep = prepareLyricsUnified(input.lyrics, prepOpts);
  const units =
    prep.units.length > 0
      ? prep.units
      : Array.from({ length: 8 }, () => ({
          lyric: "ら",
          phoneme: "a",
          isProtected: false,
          langID: 0,
          needsReading: false,
        }));

  const { rootOffset, inferredMinor } = resolveKeyOffset(input.key);
  const scale: ScaleName = input.scale ?? (inferredMinor ? "minor" : "major");
  const structure: StructureName = input.structure ?? "pop";
  const emotion = resolveEmotion(input.emotion);
  const bpm = input.tempo && input.tempo > 30 && input.tempo < 260 ? input.tempo : 120;
  const profile = EMOTION_PROFILES[emotion];
  const intervals = SCALE_INTERVALS[scale];
  const sections = STRUCTURES[structure];
  const rng = createSeededRng(input.seed ?? 42);

  // 展开每个小节对应的段落和和弦根音
  const barPlan: Array<{ chordRoot: number; pitchShift: number; velocityDelta: number }> = [];
  for (const sec of sections) {
    for (let b = 0; b < sec.bars; b++) {
      const chordRoot = sec.progression[b % sec.progression.length] ?? 0;
      barPlan.push({
        chordRoot,
        pitchShift: sec.pitchShift,
        velocityDelta: sec.velocityDelta,
      });
    }
  }

  const startTicks = Math.max(0, ((input.startBar ?? 2) - 1) * TICKS_PER_BEAT * 4);
  const baseDurTicks = Math.max(240, Math.round(TICKS_PER_BEAT * profile.noteBeats));
  const aiExp: VprAiExp = {
    ...createDefaultAiExp(),
    ...profile.aiExpPatch,
  };

  let cursor = startTicks;
  let degreeIdx = 0;
  const notes: VprNote[] = [];

  for (let i = 0; i < units.length; i++) {
    const unit = units[i]!;
    const barIdx = Math.floor((cursor - startTicks) / (TICKS_PER_BEAT * 4)) % barPlan.length;
    const plan = barPlan[barIdx] ?? { chordRoot: 0, pitchShift: 0, velocityDelta: 0 };

    // 乐句结尾（每 8 拍或全曲最后 1 音）收束至主音/稳定音，其余按步进游走
    const isEnding = i === units.length - 1;
    const isPhraseEnd = (i + 1) % 8 === 0;

    if (isEnding) {
      degreeIdx = 0;
    } else if (i > 0) {
      const stepRange = profile.maxStep;
      const delta = Math.floor(rng() * (stepRange * 2 + 1)) - stepRange;
      degreeIdx = Math.max(0, Math.min(intervals.length - 1, degreeIdx + delta));
    }

    const scaleStep = intervals[degreeIdx] ?? 0;
    const rawPitch =
      profile.baseMidi + rootOffset + Math.round(plan.chordRoot / 4) + plan.pitchShift + scaleStep;
    // 约束在常见自然人声音域 [C3=48, A5=81]
    const pitch = Math.max(50, Math.min(79, rawPitch));

    const dur = isEnding ? baseDurTicks * 2 : isPhraseEnd ? Math.round(baseDurTicks * 1.5) : baseDurTicks;
    const isDownbeat = (cursor - startTicks) % (TICKS_PER_BEAT * 4) === 0;
    const velocity = Math.max(
      30,
      Math.min(120, profile.velocity + plan.velocityDelta + (isDownbeat ? 6 : -3)),
    );

    notes.push(
      buildVprNote({
        pos: cursor,
        duration: dur,
        number: pitch,
        lyric: unit.lyric,
        phoneme: unit.phoneme,
        isProtected: unit.isProtected,
        langID: unit.langID,
        velocity,
        isAiVibratoEnabled: profile.isAiVibratoEnabled,
        aiExp,
        isAiTrack: true,
      }),
    );

    cursor += dur;
  }

  return {
    notes,
    bpm,
    key: input.key || "C",
    scale,
    structure,
    emotion,
    warnings: prep.warnings,
    unconvertedKanji: prep.unconvertedKanji,
  };
}
