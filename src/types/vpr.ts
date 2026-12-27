/**
 * VOCALOID6 .vpr (6.5.1 实测基线) Schema-Tolerant 类型定义。
 * 所有对象接口均允许保留未知键（[key: string]: unknown），以保证无损往返透传。
 */

export type UnknownRecord = Record<string, unknown>;

/** VPR 轨道类型：0=经典轨，1=音频轨，2=VOCALOID:AI 轨 */
export type VprTrackType = 0 | 1 | 2;

/** VPR 语种 ID：0=日语，1=英语，4=中文（兼容其他未知整数） */
export type VprLangId = 0 | 1 | 4 | number;

export interface VprVersion extends UnknownRecord {
  major: number;
  minor: number;
  revision: number;
}

export interface VprPointEvent extends UnknownRecord {
  pos: number;
  value: number;
}

export interface VprTimeSigEvent extends UnknownRecord {
  bar: number;
  numer: number;
  denom: number;
}

export interface VprFoldableTrackLane extends UnknownRecord {
  isFolded: boolean;
  height: number;
  events: VprPointEvent[];
}

export interface VprMasterTrack extends UnknownRecord {
  samplingRate: number;
  mainTuning?: number;
  loop: {
    isEnabled: boolean;
    begin: number;
    end: number;
    [key: string]: unknown;
  };
  tempo: {
    isFolded: boolean;
    height: number;
    global: {
      isEnabled: boolean;
      value: number;
      [key: string]: unknown;
    };
    ara?: {
      isEnabled: boolean;
      [key: string]: unknown;
    };
    events: VprPointEvent[];
    [key: string]: unknown;
  };
  timeSig: {
    isFolded: boolean;
    events: VprTimeSigEvent[];
    [key: string]: unknown;
  };
  volume: VprFoldableTrackLane;
}

export interface VprVoiceDecl extends UnknownRecord {
  compID: string;
  name: string;
}

export interface VprAiExp extends UnknownRecord {
  pitchFine: number;
  pitchDriftStart: number;
  pitchDriftEnd: number;
  pitchScalingCenter: number;
  pitchScalingOrigin: number;
  pitchTransitionStart: number;
  pitchTransitionEnd: number;
  amplitudeWhole: number;
  amplitudeStart: number;
  amplitudeEnd: number;
  vibratoLeadingDepth: number;
  vibratoFollowingDepth: number;
}

export interface VprNoteExp extends UnknownRecord {
  accent?: number;
  decay?: number;
  bendDepth?: number;
  bendLength?: number;
  opening: number;
}

export interface VprNoteSingingSkill extends UnknownRecord {
  duration: number;
  weight: {
    pre: number;
    post: number;
    [key: string]: unknown;
  };
}

export interface VprNoteVibrato extends UnknownRecord {
  type: number;
  duration: number;
}

export interface VprNote extends UnknownRecord {
  lyric: string;
  /** 严禁为空串、null 或省略；非空占位 + isProtected=false 触发官方 G2PA */
  phoneme: string;
  langID?: VprLangId;
  isProtected: boolean;
  isAiVibratoEnabled?: boolean;
  pos: number;
  duration: number;
  number: number;
  velocity: number;
  exp?: VprNoteExp;
  aiExp?: VprAiExp;
  singingSkill?: VprNoteSingingSkill;
  vibrato?: VprNoteVibrato;
}

export interface VprMidiEffectParam extends UnknownRecord {
  name: string;
  value: number | string;
}

export interface VprMidiEffect extends UnknownRecord {
  id: string;
  isBypassed: boolean;
  isFolded: boolean;
  parameters: VprMidiEffectParam[];
}

export interface VprController extends UnknownRecord {
  name: string;
  events: VprPointEvent[];
}

export interface VprClassicVoiceRef extends UnknownRecord {
  compID: string;
  langID: VprLangId;
}

export interface VprAiVoiceRef extends UnknownRecord {
  compID: string;
  langIDs: Array<{ langID: VprLangId; [key: string]: unknown }>;
}

export interface VprVocalPart extends UnknownRecord {
  pos: number;
  duration: number;
  name?: string;
  styleName?: string;
  stylePresetID?: string;
  voice?: VprClassicVoiceRef;
  aiVoice?: VprAiVoiceRef;
  audioEffects?: UnknownRecord[];
  midiEffects?: VprMidiEffect[];
  controllers?: VprController[];
  notes?: VprNote[];
}

export interface VprAudioPart extends UnknownRecord {
  pos: number;
  duration?: number;
  name?: string;
  wav?: UnknownRecord;
  region?: UnknownRecord;
}

export type VprPart = VprVocalPart | VprAudioPart;

export interface VprTrack extends UnknownRecord {
  type: VprTrackType;
  name: string;
  color: number;
  busNo: number;
  isFolded: boolean;
  height: number;
  volume: VprFoldableTrackLane;
  panpot: VprFoldableTrackLane;
  isMuted: boolean;
  isSoloMode: boolean;
  lastScrollPositionNoteNumber?: number;
  parts: VprPart[];
}

export interface VprSequence extends UnknownRecord {
  version: VprVersion;
  vender: string;
  title: string;
  masterTrack: VprMasterTrack;
  voices: VprVoiceDecl[];
  tracks: VprTrack[];
}
