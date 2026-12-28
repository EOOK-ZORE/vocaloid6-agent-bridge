import crypto from "node:crypto";
import {
  BridgeError,
  type EditDiffSummary,
  type PartDiffBreakdown,
  type TrackDiffBreakdown,
} from "../types/protocol.js";
import type {
  VprNote,
  VprSequence,
  VprTrack,
  VprVocalPart,
} from "../types/vpr.js";
import {
  AI_EXP_KEYS,
  barToTick,
  LANG_ID_LABELS,
  midiToNoteName,
  tickToBar,
  TRACK_TYPE,
  TRACK_TYPE_LABELS,
} from "./constants.js";

export interface PhonemeViolation {
  trackIndex: number;
  trackName: string;
  partIndex: number;
  noteIndex: number;
  pos: number;
  lyric: string;
  reason: string;
}

/**
 * 检查整个工程中是否存在违反 V6 铁律的空/null/缺失 phoneme。
 */
export function validatePhonemeGate(sequence: VprSequence): PhonemeViolation[] {
  const violations: PhonemeViolation[] = [];
  for (let ti = 0; ti < sequence.tracks.length; ti++) {
    const track = sequence.tracks[ti];
    if (!track || track.type === TRACK_TYPE.AUDIO || !Array.isArray(track.parts)) {
      continue;
    }
    for (let pi = 0; pi < track.parts.length; pi++) {
      const part = track.parts[pi] as VprVocalPart | undefined;
      if (!part || !Array.isArray(part.notes)) {
        continue;
      }
      for (let ni = 0; ni < part.notes.length; ni++) {
        const note = part.notes[ni] as unknown as Record<string, unknown> | undefined;
        if (!note) {
          continue;
        }
        const ph = note.phoneme;
        if (typeof ph !== "string" || ph.trim().length === 0) {
          violations.push({
            trackIndex: ti,
            trackName: track.name,
            partIndex: pi,
            noteIndex: ni,
            pos: typeof note.pos === "number" ? note.pos : 0,
            lyric: typeof note.lyric === "string" ? note.lyric : "",
            reason:
              ph === undefined
                ? "缺少 phoneme 键（V6 会静默丢弃该音符）"
                : ph === null
                  ? "phoneme 为 null（V6 会静默丢弃该音符）"
                  : "phoneme 为空字符串或纯空白（V6 会静默丢弃该音符）",
          });
        }
      }
    }
  }
  return violations;
}

/**
 * 写入前强制门禁：若存在任意非法 phoneme，直接抛出 PHONEME_GATE_VIOLATION 阻断落盘。
 */
export function assertValidPhonemeGate(sequence: VprSequence): void {
  const violations = validatePhonemeGate(sequence);
  if (violations.length > 0) {
    throw new BridgeError(
      "PHONEME_GATE_VIOLATION",
      `写入门禁拦截：发现 ${violations.length} 个音符缺失有效 phoneme，已阻断写入以防 VOCALOID6 静默丢弃音符。`,
      {
        details: {
          violationCount: violations.length,
          sample: violations.slice(0, 10),
        },
        recoveryHint:
          '请为每个音符提供非空 phoneme（常规使用 "a" 且 isProtected=false 触发官方 G2PA，或显式 X-SAMPA 且 isProtected=true）。',
      },
    );
  }
}

export function isVocalTrack(track: VprTrack): boolean {
  return track.type === TRACK_TYPE.CLASSIC || track.type === TRACK_TYPE.AI;
}

export function assertWritableVocalTrack(track: VprTrack, trackIndex: number): void {
  if (track.type === TRACK_TYPE.AUDIO) {
    throw new BridgeError(
      "AUDIO_TRACK_READONLY",
      `轨道 #${trackIndex} (${track.name}) 为音频轨 (type=1)，受只读保护不可写入音符或声库参数。`,
      {
        details: { trackIndex, trackName: track.name, trackType: track.type },
        recoveryHint: "请选择 type=2 (AI 轨) 或 type=0 (经典轨) 作为编辑目标。",
      },
    );
  }
}

export function getPrimaryBpm(sequence: VprSequence): number {
  const firstEvent = sequence.masterTrack?.tempo?.events?.[0];
  if (firstEvent && typeof firstEvent.value === "number" && firstEvent.value > 0) {
    return Number((firstEvent.value / 100).toFixed(2));
  }
  const globalVal = sequence.masterTrack?.tempo?.global?.value;
  if (typeof globalVal === "number" && globalVal > 0) {
    return Number((globalVal / 100).toFixed(2));
  }
  return 120;
}

export function ensureVoiceDeclared(sequence: VprSequence, compID: string, name: string): void {
  if (!Array.isArray(sequence.voices)) {
    sequence.voices = [];
  }
  const exists = sequence.voices.some((v) => v.compID === compID);
  if (!exists) {
    sequence.voices.push({ compID, name });
  }
}

export interface TrackSummary {
  trackIndex: number;
  name: string;
  type: number;
  typeLabel: string;
  isMuted: boolean;
  isSoloMode: boolean;
  volumeDb: number;
  panpot: number;
  partCount: number;
  noteCount: number;
  voices: Array<{ compID: string; langIDs: number[] }>;
  audioParts?: Array<{ partIndex: number; name: string; pos: number; originalName: string; durationMs: number | null }>;
}

export interface ProjectSummary {
  title: string;
  version: string;
  samplingRate: number;
  bpm: number;
  timeSignatures: Array<{ bar: number; numer: number; denom: number }>;
  declaredVoices: Array<{ compID: string; name: string }>;
  trackCount: number;
  totalNotes: number;
  tracks: TrackSummary[];
}

export function summarizeSequence(sequence: VprSequence): ProjectSummary {
  let totalNotes = 0;
  const tracks: TrackSummary[] = sequence.tracks.map((track, idx) => {
    const parts = Array.isArray(track.parts) ? track.parts : [];
    let noteCount = 0;
    const voiceMap = new Map<string, Set<number>>();

    if (track.type !== TRACK_TYPE.AUDIO) {
      for (const rawPart of parts) {
        const part = rawPart as VprVocalPart;
        if (Array.isArray(part.notes)) {
          noteCount += part.notes.length;
        }
        if (part.aiVoice?.compID) {
          const set = voiceMap.get(part.aiVoice.compID) ?? new Set<number>();
          for (const item of part.aiVoice.langIDs ?? []) {
            set.add(item.langID);
          }
          voiceMap.set(part.aiVoice.compID, set);
        } else if (part.voice?.compID) {
          const set = voiceMap.get(part.voice.compID) ?? new Set<number>();
          set.add(part.voice.langID);
          voiceMap.set(part.voice.compID, set);
        }
      }
    }
    totalNotes += noteCount;

    const rawVol = track.volume?.events?.[0]?.value ?? 0;
    const rawPan = track.panpot?.events?.[0]?.value ?? 0;
    const audioParts =
      track.type === TRACK_TYPE.AUDIO
        ? parts.map((rawPart, pi) => {
            const wav = rawPart.wav as { originalName?: unknown; name?: unknown } | undefined;
            const region = rawPart.region as { begin?: unknown; end?: unknown } | undefined;
            const begin = typeof region?.begin === "number" ? region.begin : 0;
            const end = typeof region?.end === "number" ? region.end : null;
            return {
              partIndex: pi,
              name: typeof rawPart.name === "string" ? rawPart.name : "",
              pos: rawPart.pos ?? 0,
              originalName:
                typeof wav?.originalName === "string"
                  ? wav.originalName
                  : typeof wav?.name === "string"
                    ? wav.name
                    : "",
              durationMs: end !== null ? Number(Math.max(0, end - begin).toFixed(2)) : null,
            };
          })
        : undefined;

    const item: TrackSummary = {
      trackIndex: idx,
      name: track.name,
      type: track.type,
      typeLabel: TRACK_TYPE_LABELS[track.type] ?? `unknown(${track.type})`,
      isMuted: Boolean(track.isMuted),
      isSoloMode: Boolean(track.isSoloMode),
      volumeDb: Number((rawVol / 10).toFixed(1)),
      panpot: rawPan,
      partCount: parts.length,
      noteCount,
      voices: Array.from(voiceMap.entries()).map(([compID, langSet]) => ({
        compID,
        langIDs: Array.from(langSet).sort((a, b) => a - b),
      })),
    };
    if (audioParts) {
      item.audioParts = audioParts;
    }
    return item;
  });

  const v = sequence.version;
  return {
    title: sequence.title,
    version: `${v?.major ?? 0}.${v?.minor ?? 0}.${v?.revision ?? 0}`,
    samplingRate: sequence.masterTrack?.samplingRate ?? 44100,
    bpm: getPrimaryBpm(sequence),
    timeSignatures: (sequence.masterTrack?.timeSig?.events ?? []).map((e) => ({
      bar: e.bar + 1,
      numer: e.numer,
      denom: e.denom,
    })),
    declaredVoices: (sequence.voices ?? []).map((vo) => ({
      compID: vo.compID,
      name: vo.name,
    })),
    trackCount: tracks.length,
    totalNotes,
    tracks,
  };
}

export const NOTE_BASE_FIELDS = [
  "noteIndex",
  "pos",
  "absPos",
  "bar",
  "duration",
  "number",
  "noteName",
  "velocity",
  "lyric",
  "phoneme",
  "langID",
  "lang",
  "isProtected",
  "isAiVibratoEnabled",
  "aiExp",
] as const;

const NOTE_BASE_FIELD_SET = new Set<string>(NOTE_BASE_FIELDS);
const AI_EXP_KEY_SET = new Set<string>(AI_EXP_KEYS);

export interface SliceQueryOptions {
  trackIndex: number;
  partIndex?: number;
  barStart?: number;
  barEnd?: number;
  includeAiExp?: boolean;
  includeMidiEffects?: boolean;
  includeControllers?: boolean;
  dense?: boolean;
  noteFields?: string[];
  maxNotes?: number;
}

type AiExpFieldKey = (typeof AI_EXP_KEYS)[number];

interface NormalizedNoteFieldPlan {
  requested: string[];
  baseFields: Set<string>;
  includeAllAiExp: boolean;
  aiExpKeys: AiExpFieldKey[];
}

function parseNoteFieldPlan(noteFields: string[] | undefined): NormalizedNoteFieldPlan | null {
  if (!noteFields || noteFields.length === 0) return null;
  const baseFields = new Set<string>(["noteIndex"]);
  const aiExpKeySet = new Set<AiExpFieldKey>();
  let includeAllAiExp = false;
  const normalizedOrder: string[] = ["noteIndex"];

  for (const raw of noteFields) {
    const field = typeof raw === "string" ? raw.trim() : "";
    if (!field) continue;
    if (field === "aiExp") {
      includeAllAiExp = true;
      baseFields.add("aiExp");
      if (!normalizedOrder.includes("aiExp")) normalizedOrder.push("aiExp");
      continue;
    }
    if (field.startsWith("aiExp.")) {
      const sub = field.slice("aiExp.".length);
      if (!AI_EXP_KEY_SET.has(sub)) {
        throw new BridgeError("INVALID_ARGS", `未知 aiExp 子字段: ${field}`, {
          details: { availableAiExpFields: AI_EXP_KEYS.map((k) => `aiExp.${k}`) },
        });
      }
      aiExpKeySet.add(sub as AiExpFieldKey);
      if (!normalizedOrder.includes(field)) normalizedOrder.push(field);
      continue;
    }
    if (!NOTE_BASE_FIELD_SET.has(field)) {
      throw new BridgeError("INVALID_ARGS", `未知 noteFields 字段: ${field}`, {
        details: {
          availableNoteFields: [
            ...NOTE_BASE_FIELDS,
            ...AI_EXP_KEYS.map((k) => `aiExp.${k}`),
          ],
        },
      });
    }
    baseFields.add(field);
    if (!normalizedOrder.includes(field)) normalizedOrder.push(field);
  }

  return {
    requested: normalizedOrder,
    baseFields,
    includeAllAiExp,
    aiExpKeys: Array.from(aiExpKeySet),
  };
}

/**
 * 有界切片查询：读取指定轨道/Part/小节区间内的音符与可选参数，防爆上下文。
 */
export function queryTrackSlice(sequence: VprSequence, opts: SliceQueryOptions): Record<string, unknown> {
  if (opts.dense && opts.noteFields && opts.noteFields.length > 0) {
    throw new BridgeError(
      "INVALID_ARGS",
      "dense=true 与 noteFields 不能同时使用；请二选一。",
    );
  }
  const fieldPlan = parseNoteFieldPlan(opts.noteFields);

  const track = sequence.tracks[opts.trackIndex];
  if (!track) {
    throw new BridgeError("TARGET_NOT_FOUND", `找不到轨道 #${opts.trackIndex}`, {
      details: { trackIndex: opts.trackIndex, trackCount: sequence.tracks.length },
    });
  }

  const timeSigs = sequence.masterTrack?.timeSig?.events ?? [];
  const startTick = opts.barStart !== undefined ? barToTick(opts.barStart, timeSigs) : 0;
  const endTick =
    opts.barEnd !== undefined ? barToTick(opts.barEnd + 1, timeSigs) : Number.MAX_SAFE_INTEGER;
  const maxNotes = opts.maxNotes ?? 256;

  if (track.type === TRACK_TYPE.AUDIO) {
    return {
      trackIndex: opts.trackIndex,
      name: track.name,
      type: track.type,
      typeLabel: "audio",
      readOnly: true,
      parts: track.parts.map((p, idx) => ({
        partIndex: idx,
        name: p.name ?? "",
        pos: p.pos,
        duration: p.duration ?? 0,
      })),
    };
  }

  const partsToInspect: Array<{ partIndex: number; part: VprVocalPart }> = [];
  if (opts.partIndex !== undefined) {
    const p = track.parts[opts.partIndex] as VprVocalPart | undefined;
    if (!p) {
      throw new BridgeError(
        "TARGET_NOT_FOUND",
        `轨道 #${opts.trackIndex} 中找不到 Part #${opts.partIndex}`,
        { details: { trackIndex: opts.trackIndex, partIndex: opts.partIndex } },
      );
    }
    partsToInspect.push({ partIndex: opts.partIndex, part: p });
  } else {
    track.parts.forEach((p, idx) => {
      partsToInspect.push({ partIndex: idx, part: p as VprVocalPart });
    });
  }

  let truncated = false;
  let emittedCount = 0;

  const projectedParts = partsToInspect.map(({ partIndex, part }) => {
    const partOffset = part.pos ?? 0;
    const allNotes = Array.isArray(part.notes) ? part.notes : [];
    const matched: Array<{ noteIndex: number; note: VprNote; absPos: number }> = [];

    for (let ni = 0; ni < allNotes.length; ni++) {
      const note = allNotes[ni];
      if (!note) continue;
      const absPos = partOffset + note.pos;
      const absEnd = absPos + note.duration;
      if (absEnd > startTick && absPos < endTick) {
        if (emittedCount >= maxNotes) {
          truncated = true;
          break;
        }
        matched.push({ noteIndex: ni, note, absPos });
        emittedCount++;
      }
    }

    const notesOut = opts.dense
      ? matched.map(({ noteIndex, note, absPos }) => [
          noteIndex,
          note.pos,
          note.duration,
          note.number,
          note.lyric,
          note.phoneme,
          note.langID ?? 0,
          note.isProtected ? 1 : 0,
          tickToBar(absPos, timeSigs),
        ])
      : matched.map(({ noteIndex, note, absPos }) => {
          const fullItem: Record<string, unknown> = {
            noteIndex,
            pos: note.pos,
            absPos,
            bar: tickToBar(absPos, timeSigs),
            duration: note.duration,
            number: note.number,
            noteName: midiToNoteName(note.number),
            velocity: note.velocity,
            lyric: note.lyric,
            phoneme: note.phoneme,
            langID: note.langID ?? part.voice?.langID ?? 0,
            lang: LANG_ID_LABELS[note.langID ?? part.voice?.langID ?? 0] ?? "unknown",
            isProtected: note.isProtected,
          };
          if (note.isAiVibratoEnabled !== undefined) {
            fullItem.isAiVibratoEnabled = note.isAiVibratoEnabled;
          }
          if (!fieldPlan) {
            if (opts.includeAiExp && note.aiExp) {
              fullItem.aiExp = note.aiExp;
            }
            return fullItem;
          }

          const projected: Record<string, unknown> = { noteIndex };
          for (const key of fieldPlan.baseFields) {
            if (key === "noteIndex" || key === "aiExp") continue;
            if (key in fullItem) {
              projected[key] = fullItem[key];
            }
          }
          if (fieldPlan.includeAllAiExp && note.aiExp) {
            projected.aiExp = note.aiExp;
          } else if (fieldPlan.aiExpKeys.length > 0 && note.aiExp) {
            const subAiExp: Record<string, number> = {};
            for (const subKey of fieldPlan.aiExpKeys) {
              const v = note.aiExp[subKey];
              if (typeof v === "number") {
                subAiExp[subKey] = v;
              }
            }
            projected.aiExp = subAiExp;
          }
          return projected;
        });

    const outPart: Record<string, unknown> = {
      partIndex,
      name: part.name ?? "",
      pos: part.pos,
      duration: part.duration,
      voice: part.aiVoice
        ? { kind: "aiVoice", compID: part.aiVoice.compID, langIDs: part.aiVoice.langIDs.map((l) => l.langID) }
        : part.voice
          ? { kind: "voice", compID: part.voice.compID, langID: part.voice.langID }
          : null,
      totalNotesInPart: allNotes.length,
      returnedNotes: notesOut.length,
      notes: notesOut,
    };

    if (fieldPlan) {
      outPart.noteFields = fieldPlan.requested;
    }

    if (opts.dense) {
      outPart.denseColumns = [
        "noteIndex",
        "pos",
        "duration",
        "number",
        "lyric",
        "phoneme",
        "langID",
        "isProtected",
        "bar",
      ];
    }
    if (opts.includeMidiEffects && part.midiEffects) {
      outPart.midiEffects = part.midiEffects;
    }
    if (opts.includeControllers && part.controllers) {
      outPart.controllers = part.controllers.map((c) => ({
        name: c.name,
        eventCount: c.events.length,
        events: c.events.filter((ev) => {
          const absPos = partOffset + ev.pos;
          return absPos >= startTick && absPos < endTick;
        }),
      }));
    }
    return outPart;
  });

  return {
    trackIndex: opts.trackIndex,
    name: track.name,
    type: track.type,
    typeLabel: TRACK_TYPE_LABELS[track.type] ?? `unknown(${track.type})`,
    range: {
      barStart: opts.barStart ?? 1,
      barEnd: opts.barEnd ?? null,
    },
    truncated,
    parts: projectedParts,
  };
}

export function computeSliceDigest(payload: unknown): string {
  return crypto.createHash("sha256").update(JSON.stringify(payload)).digest("hex").slice(0, 16);
}

const NOTE_SCALAR_DIFF_KEYS = [
  "pos",
  "duration",
  "number",
  "velocity",
  "lyric",
  "phoneme",
  "langID",
  "isProtected",
  "isAiVibratoEnabled",
] as const;

function incrementCount(map: Record<string, number>, key: string, delta = 1): void {
  map[key] = (map[key] ?? 0) + delta;
}

function diffTwoNotes(before: VprNote, after: VprNote): string[] {
  const changedFields: string[] = [];
  for (const key of NOTE_SCALAR_DIFF_KEYS) {
    if (before[key] !== after[key]) {
      changedFields.push(key);
    }
  }
  const bAi = before.aiExp;
  const aAi = after.aiExp;
  if (bAi !== aAi) {
    for (const k of AI_EXP_KEYS) {
      if (bAi?.[k] !== aAi?.[k]) {
        changedFields.push(`aiExp.${k}`);
      }
    }
  }
  return changedFields;
}

function comparePartNotes(
  beforeNotes: VprNote[],
  afterNotes: VprNote[],
): {
  notesAdded: number;
  notesRemoved: number;
  notesModified: number;
  fieldChanges: Record<string, number>;
} {
  const fieldChanges: Record<string, number> = {};

  // 常见原地精修场景（长度一致且起始位置未增删）：直接按索引精确比对每个字段（可捕捉 pos 移动）
  if (beforeNotes.length === afterNotes.length) {
    let notesModified = 0;
    for (let i = 0; i < beforeNotes.length; i++) {
      const fields = diffTwoNotes(beforeNotes[i]!, afterNotes[i]!);
      if (fields.length > 0) {
        notesModified++;
        for (const f of fields) incrementCount(fieldChanges, f);
      }
    }
    return { notesAdded: 0, notesRemoved: 0, notesModified, fieldChanges };
  }

  // 音符数量发生变化时按 (pos, 同位置序号) 分桶对齐
  const bucketize = (notes: VprNote[]): Map<string, VprNote> => {
    const posCounts = new Map<number, number>();
    const map = new Map<string, VprNote>();
    for (const note of notes) {
      const occ = posCounts.get(note.pos) ?? 0;
      posCounts.set(note.pos, occ + 1);
      map.set(`${note.pos}#${occ}`, note);
    }
    return map;
  };

  const bMap = bucketize(beforeNotes);
  const aMap = bucketize(afterNotes);
  let notesAdded = 0;
  let notesRemoved = 0;
  let notesModified = 0;

  for (const [key, aNote] of aMap.entries()) {
    const bNote = bMap.get(key);
    if (!bNote) {
      notesAdded++;
    } else {
      const fields = diffTwoNotes(bNote, aNote);
      if (fields.length > 0) {
        notesModified++;
        for (const f of fields) incrementCount(fieldChanges, f);
      }
    }
  }
  for (const key of bMap.keys()) {
    if (!aMap.has(key)) {
      notesRemoved++;
    }
  }
  return { notesAdded, notesRemoved, notesModified, fieldChanges };
}

function detectPartLevelChanges(beforePart: VprVocalPart | undefined, afterPart: VprVocalPart | undefined): string[] {
  if (!beforePart && afterPart) return ["partAdded"];
  if (beforePart && !afterPart) return ["partRemoved"];
  if (!beforePart || !afterPart) return [];
  const changes: string[] = [];
  if (beforePart.name !== afterPart.name) changes.push("part.name");
  if (beforePart.pos !== afterPart.pos) changes.push("part.pos");
  if (beforePart.duration !== afterPart.duration) changes.push("part.duration");
  if (beforePart.styleName !== afterPart.styleName) changes.push("part.styleName");
  if (beforePart.stylePresetID !== afterPart.stylePresetID) changes.push("part.stylePresetID");
  if (JSON.stringify(beforePart.voice) !== JSON.stringify(afterPart.voice)) changes.push("part.voice");
  if (JSON.stringify(beforePart.aiVoice) !== JSON.stringify(afterPart.aiVoice)) changes.push("part.aiVoice");
  if (JSON.stringify(beforePart.midiEffects) !== JSON.stringify(afterPart.midiEffects)) {
    changes.push("part.midiEffects");
  }
  if (JSON.stringify(beforePart.controllers) !== JSON.stringify(afterPart.controllers)) {
    changes.push("part.controllers");
  }
  return changes;
}

function isExpectedField(field: string, expectedFields: string[]): boolean {
  for (const exp of expectedFields) {
    if (field === exp) return true;
    if (field.startsWith(`${exp}.`)) return true;
  }
  return false;
}

export interface ComputeDiffOptions {
  /** 可选：预期允许改动的字段名或前缀（如 ["aiExp.amplitudeStart", "aiExp.vibratoFollowingDepth"]），用于检出非目标改动 */
  expectedFields?: string[];
}

/**
 * 计算两次工程状态的结构化 Diff 摘要（含按轨、按 Part 与按字段变化统计及非目标字段核对）。
 */
export function computeSequenceDiff(
  before: VprSequence,
  after: VprSequence,
  beforeSha256: string,
  afterSha256: string,
  options?: ComputeDiffOptions,
): EditDiffSummary {
  let notesAdded = 0;
  let notesRemoved = 0;
  let notesModified = 0;
  const fieldChanges: Record<string, number> = {};
  const byPart: PartDiffBreakdown[] = [];
  const trackLevelChanges: TrackDiffBreakdown[] = [];

  const maxTracks = Math.max(before.tracks.length, after.tracks.length);
  for (let ti = 0; ti < maxTracks; ti++) {
    const bTrack = before.tracks[ti];
    const aTrack = after.tracks[ti];

    const tChanges: string[] = [];
    if (!bTrack && aTrack) {
      tChanges.push("trackAdded");
    } else if (bTrack && !aTrack) {
      tChanges.push("trackRemoved");
    } else if (bTrack && aTrack) {
      if (bTrack.name !== aTrack.name) tChanges.push("track.name");
      if (bTrack.type !== aTrack.type) tChanges.push("track.type");
      if (Boolean(bTrack.isMuted) !== Boolean(aTrack.isMuted)) tChanges.push("track.isMuted");
      if (Boolean(bTrack.isSoloMode) !== Boolean(aTrack.isSoloMode)) tChanges.push("track.isSoloMode");
      if (JSON.stringify(bTrack.volume) !== JSON.stringify(aTrack.volume)) tChanges.push("track.volume");
      if (JSON.stringify(bTrack.panpot) !== JSON.stringify(aTrack.panpot)) tChanges.push("track.panpot");
      if ((bTrack.parts?.length ?? 0) !== (aTrack.parts?.length ?? 0)) tChanges.push("track.partsCount");
    }
    if (tChanges.length > 0) {
      trackLevelChanges.push({ trackIndex: ti, fields: tChanges });
      for (const f of tChanges) incrementCount(fieldChanges, f);
    }

    const bParts = bTrack && bTrack.type !== TRACK_TYPE.AUDIO && Array.isArray(bTrack.parts)
      ? (bTrack.parts as VprVocalPart[])
      : [];
    const aParts = aTrack && aTrack.type !== TRACK_TYPE.AUDIO && Array.isArray(aTrack.parts)
      ? (aTrack.parts as VprVocalPart[])
      : [];
    const maxParts = Math.max(bParts.length, aParts.length);

    for (let pi = 0; pi < maxParts; pi++) {
      const bPart = bParts[pi];
      const aPart = aParts[pi];
      const partLevelChanges = detectPartLevelChanges(bPart, aPart);
      const noteDiff = comparePartNotes(bPart?.notes ?? [], aPart?.notes ?? []);

      notesAdded += noteDiff.notesAdded;
      notesRemoved += noteDiff.notesRemoved;
      notesModified += noteDiff.notesModified;
      for (const [f, count] of Object.entries(noteDiff.fieldChanges)) {
        incrementCount(fieldChanges, f, count);
      }
      for (const f of partLevelChanges) {
        incrementCount(fieldChanges, f);
      }

      if (
        noteDiff.notesAdded > 0 ||
        noteDiff.notesRemoved > 0 ||
        noteDiff.notesModified > 0 ||
        partLevelChanges.length > 0
      ) {
        const entry: PartDiffBreakdown = {
          trackIndex: ti,
          partIndex: pi,
          notesAdded: noteDiff.notesAdded,
          notesRemoved: noteDiff.notesRemoved,
          notesModified: noteDiff.notesModified,
          fieldChanges: noteDiff.fieldChanges,
        };
        if (partLevelChanges.length > 0) {
          entry.partLevelChanges = partLevelChanges;
        }
        byPart.push(entry);
      }
    }
  }

  const changed = beforeSha256 !== afterSha256;
  const fieldSummaryPart = Object.keys(fieldChanges).length > 0
    ? `; fields: ${Object.entries(fieldChanges).map(([k, v]) => `${k}=${v}`).join(", ")}`
    : "";
  const summary = changed
    ? `tracks ${before.tracks.length}→${after.tracks.length}, notes +${notesAdded}/-${notesRemoved}/~${notesModified}${fieldSummaryPart}`
    : "no byte-level change";

  const result: EditDiffSummary = {
    changed,
    beforeSha256,
    afterSha256,
    tracksBefore: before.tracks.length,
    tracksAfter: after.tracks.length,
    notesAdded,
    notesRemoved,
    notesModified,
    summary,
  };
  if (Object.keys(fieldChanges).length > 0) {
    result.fieldChanges = fieldChanges;
  }
  if (byPart.length > 0) {
    result.byPart = byPart;
  }
  if (trackLevelChanges.length > 0) {
    result.trackLevelChanges = trackLevelChanges;
  }
  if (options?.expectedFields && options.expectedFields.length > 0) {
    const unexpected: Record<string, number> = {};
    for (const [field, count] of Object.entries(fieldChanges)) {
      if (!isExpectedField(field, options.expectedFields)) {
        unexpected[field] = count;
      }
    }
    result.nonTargetFieldChanges = unexpected;
  }

  return result;
}
