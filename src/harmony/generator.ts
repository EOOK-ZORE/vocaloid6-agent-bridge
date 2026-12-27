import { resolveKeyOffset } from "../compose/generator.js";
import { BridgeError } from "../types/protocol.js";
import type { VprNote, VprTrack, VprVocalPart } from "../types/vpr.js";
import { buildVprNote } from "../vpr/builder.js";
import {
  createDefaultAiExp,
  createDefaultAiMidiEffects,
  LANG_ID,
  SAFE_G2PA_PLACEHOLDER_PHONEME,
  TRACK_TYPE,
} from "../vpr/constants.js";

export type HarmonyIntervalType =
  | "third_above"
  | "third_below"
  | "sixth_above"
  | "sixth_below"
  | "octave_above"
  | "octave_below";

const DIATONIC_SCALES: Record<"major" | "minor", number[]> = {
  major: [0, 2, 4, 5, 7, 9, 11],
  minor: [0, 2, 3, 5, 7, 8, 10],
};

/**
 * 将给定 MIDI 音高沿自然音阶移动指定级数（如 +2 = 上行三度，-2 = 下行三度，+5 = 上行六度）。
 */
export function shiftDiatonicPitch(
  midiPitch: number,
  rootOffset: number,
  scaleMode: "major" | "minor",
  degreeDelta: number,
  minMidi: number = 48,
  maxMidi: number = 81,
): number {
  const scale = DIATONIC_SCALES[scaleMode];
  const rel = ((midiPitch - rootOffset) % 12 + 12) % 12;

  // 找到最接近的自然音阶音级
  let bestIdx = 0;
  let bestDist = 99;
  for (let i = 0; i < scale.length; i++) {
    const dist = Math.abs(scale[i]! - rel);
    const wrappedDist = Math.min(dist, 12 - dist);
    if (wrappedDist < bestDist) {
      bestDist = wrappedDist;
      bestIdx = i;
    }
  }

  const baseOctave = Math.floor((midiPitch - rootOffset) / 12);
  const rawIndex = bestIdx + degreeDelta;
  const octaveShift = Math.floor(rawIndex / 7);
  const targetDegree = ((rawIndex % 7) + 7) % 7;
  let targetMidi = (baseOctave + octaveShift) * 12 + rootOffset + scale[targetDegree]!;

  // 音域保护：超出自然人声和声范围时按八度折返
  while (targetMidi > maxMidi && targetMidi - 12 >= minMidi) {
    targetMidi -= 12;
  }
  while (targetMidi < minMidi && targetMidi + 12 <= maxMidi) {
    targetMidi += 12;
  }

  return Math.max(0, Math.min(127, targetMidi));
}

export interface GenerateHarmonyTrackOptions {
  sourcePart: VprVocalPart;
  key: string;
  scale?: "major" | "minor";
  interval: HarmonyIntervalType;
  voiceCompID: string;
  langIDs: number[];
  trackName?: string;
  rangeStartTick?: number;
  rangeEndTick?: number;
  velocityScale?: number;
  minMidi?: number;
  maxMidi?: number;
}

const INTERVAL_TO_DEGREE: Record<HarmonyIntervalType, number> = {
  third_above: 2,
  third_below: -2,
  sixth_above: 5,
  sixth_below: -5,
  octave_above: 7,
  octave_below: -7,
};

export interface GenerateHarmonyMultiPartOptions {
  sourceParts: VprVocalPart[];
  key: string;
  scale?: "major" | "minor";
  interval: HarmonyIntervalType;
  voiceCompID: string;
  langIDs: number[];
  trackName?: string;
  rangeStartTick?: number;
  rangeEndTick?: number;
  velocityScale?: number;
  minMidi?: number;
  maxMidi?: number;
}

/**
 * 基于主唱的一个或多个 Part 生成结构对齐的自然调内和声 AI 轨（柔和力度与克制 aiExp，不抢主唱）。
 */
export function buildHarmonyAiTrackFromParts(opts: GenerateHarmonyMultiPartOptions): {
  track: VprTrack;
  noteCount: number;
  partCount: number;
  scaleUsed: "major" | "minor";
} {
  const { rootOffset, inferredMinor } = resolveKeyOffset(opts.key);
  const scaleUsed: "major" | "minor" = opts.scale ?? (inferredMinor ? "minor" : "major");
  const degreeDelta = INTERVAL_TO_DEGREE[opts.interval];
  if (degreeDelta === undefined) {
    throw new BridgeError("INVALID_ARGS", `不支持的和声类型: ${String(opts.interval)}`);
  }

  const startTick = opts.rangeStartTick ?? 0;
  const endTick = opts.rangeEndTick ?? Number.MAX_SAFE_INTEGER;
  const velScale = opts.velocityScale ?? 0.82;
  const minMidi = opts.minMidi ?? 48;
  const maxMidi = opts.maxMidi ?? 81;
  const langList =
    opts.langIDs.length > 0
      ? opts.langIDs
      : [LANG_ID.JAPANESE, LANG_ID.ENGLISH, LANG_ID.CHINESE];

  const makeHarmonyMidiEffects = () => {
    const midiEffects = createDefaultAiMidiEffects();
    const vc = midiEffects.find((e) => e.id === "VoiceColor");
    if (vc) {
      vc.isBypassed = false;
      const airParam = vc.parameters.find((p) => p.name === "S5Air");
      if (airParam) airParam.value = 15;
    }
    return midiEffects;
  };

  const harmonyParts: VprVocalPart[] = [];
  let totalNoteCount = 0;

  for (const sourcePart of opts.sourceParts) {
    const srcNotes = Array.isArray(sourcePart.notes) ? sourcePart.notes : [];
    const partOffset = sourcePart.pos ?? 0;
    const harmonyNotes: VprNote[] = [];

    for (const n of srcNotes) {
      const absPos = partOffset + n.pos;
      if (absPos < startTick || absPos >= endTick) continue;

      const harmonyPitch =
        opts.interval === "octave_above"
          ? Math.min(maxMidi, n.number + 12)
          : opts.interval === "octave_below"
            ? Math.max(minMidi, n.number - 12)
            : shiftDiatonicPitch(n.number, rootOffset, scaleUsed, degreeDelta, minMidi, maxMidi);

      const safePh =
        typeof n.phoneme === "string" && n.phoneme.trim().length > 0
          ? n.phoneme.trim()
          : SAFE_G2PA_PLACEHOLDER_PHONEME;

      harmonyNotes.push(
        buildVprNote({
          pos: n.pos,
          duration: n.duration,
          number: harmonyPitch,
          velocity: Math.max(24, Math.min(110, Math.round((n.velocity ?? 64) * velScale))),
          lyric: n.lyric,
          phoneme: safePh,
          isProtected: n.isProtected,
          langID: n.langID ?? sourcePart.voice?.langID ?? LANG_ID.JAPANESE,
          isAiVibratoEnabled: false,
          aiExp: {
            ...createDefaultAiExp(),
            amplitudeWhole: 0.42,
            vibratoLeadingDepth: 0.35,
            vibratoFollowingDepth: 0.35,
          },
          isAiTrack: true,
        }),
      );
    }

    // 单 Part 模式即使筛选结果为空也保留结构壳；多 Part 模式下跳过无命中音符的段落
    if (harmonyNotes.length === 0 && opts.sourceParts.length > 1) {
      continue;
    }

    totalNoteCount += harmonyNotes.length;
    const hPart: VprVocalPart = {
      pos: partOffset,
      duration: sourcePart.duration,
      styleName: sourcePart.styleName ?? "No Effect",
      stylePresetID: sourcePart.stylePresetID ?? "0c29827a-4289-495d-94d2-e23602d346c6",
      aiVoice: {
        compID: opts.voiceCompID,
        langIDs: langList.map((langID) => ({ langID })),
      },
      midiEffects: makeHarmonyMidiEffects(),
      notes: harmonyNotes,
    };
    if (typeof sourcePart.name === "string" && sourcePart.name.trim().length > 0) {
      hPart.name = sourcePart.name.trim();
    }
    harmonyParts.push(hPart);
  }

  const track: VprTrack = {
    type: TRACK_TYPE.AI,
    name: opts.trackName ?? `Harmony (${opts.interval})`,
    color: 3,
    busNo: 0,
    isFolded: false,
    height: 0.0,
    volume: {
      isFolded: false,
      height: 0.0,
      events: [{ pos: 0, value: -35 }], // 默认略低主唱音量，融合自然
    },
    panpot: {
      isFolded: false,
      height: 0.0,
      events: [{ pos: 0, value: 0 }],
    },
    isMuted: false,
    isSoloMode: false,
    lastScrollPositionNoteNumber: 64,
    parts: harmonyParts,
  };

  return {
    track,
    noteCount: totalNoteCount,
    partCount: harmonyParts.length,
    scaleUsed,
  };
}

/**
 * 基于单个主唱 Part 生成自然调内和声 AI 轨（向后兼容旧签名）。
 */
export function buildHarmonyAiTrack(opts: GenerateHarmonyTrackOptions): {
  track: VprTrack;
  noteCount: number;
  scaleUsed: "major" | "minor";
} {
  const { sourcePart, ...rest } = opts;
  const res = buildHarmonyAiTrackFromParts({
    ...rest,
    sourceParts: [sourcePart],
  });
  return {
    track: res.track,
    noteCount: res.noteCount,
    scaleUsed: res.scaleUsed,
  };
}
