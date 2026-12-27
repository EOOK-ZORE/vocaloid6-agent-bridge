import type {
  VprAiExp,
  VprLangId,
  VprNote,
  VprSequence,
  VprTrack,
  VprVocalPart,
} from "../types/vpr.js";
import {
  createDefaultAiExp,
  createDefaultAiMidiEffects,
  LANG_ID,
  SAFE_G2PA_PLACEHOLDER_PHONEME,
  TICKS_PER_BEAT,
  TRACK_TYPE,
  VPR_DEFAULT_VERSION,
  VPR_VENDER,
} from "./constants.js";

export interface CreateNoteInput {
  pos: number;
  duration: number;
  number: number;
  lyric: string;
  /** 缺省使用安全非空占位 "a" 以触发 V6 原生 G2PA */
  phoneme?: string;
  isProtected?: boolean;
  langID?: VprLangId;
  velocity?: number;
  isAiVibratoEnabled?: boolean;
  aiExp?: Partial<VprAiExp>;
  isAiTrack?: boolean;
}

export function buildVprNote(input: CreateNoteInput): VprNote {
  const safePhoneme =
    input.phoneme && input.phoneme.trim().length > 0
      ? input.phoneme.trim()
      : SAFE_G2PA_PLACEHOLDER_PHONEME;
  const isProtected =
    input.isProtected !== undefined ? input.isProtected : false;

  const base: VprNote = {
    lyric: input.lyric || "あ",
    phoneme: safePhoneme,
    isProtected,
    pos: Math.max(0, Math.round(input.pos)),
    duration: Math.max(60, Math.round(input.duration)),
    number: Math.max(0, Math.min(127, Math.round(input.number))),
    velocity: Math.max(1, Math.min(127, Math.round(input.velocity ?? 64))),
    exp: {
      accent: 50,
      decay: 50,
      bendDepth: 0,
      bendLength: 0,
      opening: 127,
    },
    singingSkill: {
      duration: 160,
      weight: { pre: 64, post: 64 },
    },
    vibrato: {
      type: 0,
      duration: 0,
    },
  };

  if (input.isAiTrack !== false) {
    base.langID = input.langID ?? LANG_ID.JAPANESE;
    base.isAiVibratoEnabled = input.isAiVibratoEnabled ?? true;
    base.aiExp = {
      ...createDefaultAiExp(),
      ...(input.aiExp ?? {}),
    };
  }

  return base;
}

export interface CreateProjectOptions {
  title: string;
  bpm?: number;
  timeSigNumer?: number;
  timeSigDenom?: number;
  samplingRate?: number;
  trackName?: string;
  trackType?: 0 | 2;
  voiceCompID: string;
  voiceName: string;
  langIDs?: number[];
  notes?: VprNote[];
  partDurationTicks?: number;
}

/**
 * 构建符合 VOCALOID6 6.12.0.1 (.vpr 6.5.1) 实测规格的新工程。
 */
export function createVprSequence(opts: CreateProjectOptions): VprSequence {
  const bpm = opts.bpm && opts.bpm > 20 && opts.bpm < 300 ? opts.bpm : 120;
  const tempoVal = Math.round(bpm * 100);
  const numer = opts.timeSigNumer ?? 4;
  const denom = opts.timeSigDenom ?? 4;
  const trackType = opts.trackType ?? TRACK_TYPE.AI;
  const notes = opts.notes ?? [];
  const langIDs =
    opts.langIDs && opts.langIDs.length > 0
      ? opts.langIDs
      : [LANG_ID.JAPANESE, LANG_ID.ENGLISH, LANG_ID.CHINESE];

  const lastNoteEnd = notes.reduce((acc, n) => Math.max(acc, n.pos + n.duration), 0);
  const barTicks = Math.round((TICKS_PER_BEAT * 4 * numer) / denom);
  const minPartDuration = Math.max(barTicks * 8, Math.ceil((lastNoteEnd + barTicks) / barTicks) * barTicks);
  const partDuration = Math.max(opts.partDurationTicks ?? minPartDuration, minPartDuration);

  const part: VprVocalPart =
    trackType === TRACK_TYPE.AI
      ? {
          pos: 0,
          duration: partDuration,
          styleName: "No Effect",
          stylePresetID: "0c29827a-4289-495d-94d2-e23602d346c6",
          aiVoice: {
            compID: opts.voiceCompID,
            langIDs: langIDs.map((langID) => ({ langID })),
          },
          midiEffects: createDefaultAiMidiEffects(),
          notes,
        }
      : {
          name: "Part1",
          pos: 0,
          duration: partDuration,
          styleName: "No Effect",
          voice: {
            compID: opts.voiceCompID,
            langID: langIDs[0] ?? LANG_ID.JAPANESE,
          },
          midiEffects: [],
          controllers: [],
          notes,
        };

  const track: VprTrack = {
    type: trackType,
    name: opts.trackName ?? (trackType === TRACK_TYPE.AI ? "AI Vocal 1" : "Vocal 1"),
    color: 0,
    busNo: 0,
    isFolded: false,
    height: 0.0,
    volume: {
      isFolded: false,
      height: 0.0,
      events: [{ pos: 0, value: 0 }],
    },
    panpot: {
      isFolded: false,
      height: 0.0,
      events: [{ pos: 0, value: 0 }],
    },
    isMuted: false,
    isSoloMode: false,
    lastScrollPositionNoteNumber: 64,
    parts: [part],
  };

  return {
    version: { ...VPR_DEFAULT_VERSION },
    vender: VPR_VENDER,
    title: opts.title,
    masterTrack: {
      samplingRate: opts.samplingRate ?? 44100,
      mainTuning: 440.0,
      loop: { isEnabled: false, begin: 0, end: 0 },
      tempo: {
        isFolded: false,
        height: 0.0,
        global: { isEnabled: false, value: tempoVal },
        ara: { isEnabled: true },
        events: [{ pos: 0, value: tempoVal }],
      },
      timeSig: {
        isFolded: false,
        events: [{ bar: 0, numer, denom }],
      },
      volume: {
        isFolded: false,
        height: 0.0,
        events: [{ pos: 0, value: 0 }],
      },
    },
    voices: [{ compID: opts.voiceCompID, name: opts.voiceName }],
    tracks: [track],
  };
}
