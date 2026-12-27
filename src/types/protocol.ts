import type { VprMidiEffect } from "./vpr.js";

/**
 * vocaloid6-agent-bridge 统一协议、错误码、上下文指纹与快照类型。
 */

export type BridgeErrorCode =
  | "BRIDGE_BUSY"
  | "INVALID_ARGS"
  | "PROJECT_NOT_FOUND"
  | "PROJECT_PARSE_ERROR"
  | "PHONEME_GATE_VIOLATION"
  | "AUDIO_TRACK_READONLY"
  | "CONTEXT_REQUIRED"
  | "STALE_CONTEXT"
  | "CONTEXT_READONLY"
  | "NO_EFFECT_CONFLICT"
  | "TARGET_NOT_FOUND"
  | "SNAPSHOT_NOT_FOUND"
  | "VOICEBANK_NOT_FOUND"
  | "EDITOR_UNAVAILABLE"
  | "INTERNAL_ERROR";

export class BridgeError extends Error {
  public readonly code: BridgeErrorCode;
  public readonly details?: Record<string, unknown>;
  public readonly recoveryHint?: string;

  constructor(
    code: BridgeErrorCode,
    message: string,
    options?: {
      details?: Record<string, unknown>;
      recoveryHint?: string;
    },
  ) {
    super(message);
    this.name = "BridgeError";
    this.code = code;
    if (options?.details !== undefined) {
      this.details = options.details;
    }
    if (options?.recoveryHint !== undefined) {
      this.recoveryHint = options.recoveryHint;
    }
  }
}

export interface ToolSuccess<T = Record<string, unknown>> {
  ok: true;
  data: T;
  warnings?: string[];
  nextStepHint?: string;
}

export interface ToolFailure {
  ok: false;
  error: {
    code: BridgeErrorCode;
    message: string;
    details?: Record<string, unknown>;
    recoveryHint?: string;
  };
}

export type ToolResult<T = Record<string, unknown>> = ToolSuccess<T> | ToolFailure;

export type ContextMode = "readOnly" | "writeIntent";
export type ExpectedEffect = "allowAlreadySatisfied" | "mustChange";

export interface ContextTokenPayload {
  contextId: string;
  projectPath: string;
  fileSha256: string;
  sliceDigest: string;
  mode: ContextMode;
  action: string;
  issuedAt: string;
}

export type SnapshotFormat = "full_vpr" | "json_delta";

export interface SnapshotAssetRef {
  name: string;
  dir: boolean;
  sha256: string;
  sizeBytes: number;
}

export interface SnapshotRecord {
  snapshotId: string;
  projectPath: string;
  projectHash: string;
  snapshotPath: string;
  createdAt: string;
  action: string;
  summary: string;
  beforeSha256: string;
  afterSha256?: string;
  /** 快照格式：full_vpr（完整 .vpr 拷贝）或 json_delta（轻量 JSON + 音频哈希索引/CAS blobs） */
  format?: SnapshotFormat;
  /** 写前 Project/Audio/* 与全部附属条目的聚合 SHA-256 */
  audioEntriesHash?: string;
  /** 写前附属条目哈希清单（用于 json_delta 无损重建 .vpr） */
  extraAssets?: SnapshotAssetRef[];
  /** 本次快照文件自身体积（字节） */
  snapshotSizeBytes?: number;
  /** 本次相比全量复制节省的音频冗余拷贝字节数 */
  savedAudioCopyBytes?: number;
}

export interface EditDiffSummary {
  changed: boolean;
  beforeSha256: string;
  afterSha256: string;
  tracksBefore: number;
  tracksAfter: number;
  notesAdded: number;
  notesRemoved: number;
  notesModified: number;
  summary: string;
}

export interface VoicebankComfortRange {
  minPitch: number;
  maxPitch: number;
  minNoteName?: string;
  maxNoteName?: string;
  source?: "default" | "voicebank_profile" | "user_cache";
}

export interface StylePresetEntry {
  styleName: string;
  stylePresetID: string;
  voiceCompID?: string;
  voiceName?: string;
  midiEffects?: VprMidiEffect[];
  source: "builtin" | "template_cache";
  aliases?: string[];
}

export interface VoicebankEntry {
  compID: string;
  name: string;
  kind: "ai_registry" | "template_vpr" | "v4_v5_legacy" | "builtin_unindexed";
  usable: boolean;
  langIDs: number[];
  installPath?: string;
  source: "windows_registry" | "template_cache" | "filesystem_scan" | "builtin_catalog";
  hint?: string;
  styles?: Array<{ styleName: string; stylePresetID: string; hasMidiEffects: boolean }>;
  comfortRange?: VoicebankComfortRange;
}
