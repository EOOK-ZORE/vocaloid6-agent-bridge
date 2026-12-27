/**
 * vocaloid6-agent-bridge 统一协议、错误码、上下文指纹与快照类型。
 */

export type BridgeErrorCode =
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

export interface VoicebankEntry {
  compID: string;
  name: string;
  kind: "ai_registry" | "template_vpr" | "v4_v5_legacy" | "builtin_unindexed";
  usable: boolean;
  langIDs: number[];
  installPath?: string;
  source: "windows_registry" | "template_cache" | "filesystem_scan" | "builtin_catalog";
  hint?: string;
}
