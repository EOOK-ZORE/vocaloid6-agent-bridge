import { BridgeError, type StylePresetEntry } from "../types/protocol.js";
import type {
  VprController,
  VprMidiEffect,
  VprNote,
  VprSequence,
  VprTrack,
  VprVocalPart,
} from "../types/vpr.js";
import { dbToVprTrackVolume, vprTrackVolumeToDb } from "./audio-track.js";
import {
  barToTick,
  createDefaultAiMidiEffects,
  getBarDurationTicks,
  LANG_ID,
  midiToNoteName,
  TRACK_TYPE,
} from "./constants.js";
import { assertWritableVocalTrack } from "./model.js";

export interface KnownStylePreset {
  styleName: string;
  stylePresetID: string;
  aliases: string[];
}

/** 已在本机 VOCALOID6 6.12.0.1 实测采集的常用 Style 预设字典 */
export const KNOWN_STYLE_PRESETS: readonly KnownStylePreset[] = [
  {
    styleName: "No Effect",
    stylePresetID: "0c29827a-4289-495d-94d2-e23602d346c6",
    aliases: ["no effect", "none", "clean"],
  },
  {
    styleName: "NurseRobot_TT Default",
    stylePresetID: "13333c3e-fe7d-441f-b5eb-1254e0780796",
    aliases: ["nurserobot_tt default", "tt default"],
  },
  {
    styleName: "NurseRobot_TT Cute",
    stylePresetID: "91367e14-d33a-47fa-a9d4-e05a018af250",
    aliases: ["nurserobot_tt cute", "tt cute"],
  },
  {
    styleName: "NurseRobot_TT Whisper",
    stylePresetID: "020a590d-339e-4f3f-b101-92034d3417cc",
    aliases: ["nurserobot_tt whisper", "tt whisper"],
  },
  {
    styleName: "NurseRobot_TT Robot",
    stylePresetID: "75ee3561-272d-4bb5-8b15-514bd318121d",
    aliases: ["nurserobot_tt robot", "tt robot"],
  },
];

/**
 * 合并内置 Style 字典与本地模板采集缓存（同 stylePresetID 优先保留缓存中的 midiEffects 与声库归属）。
 */
export function listAllStylePresets(cachedStyles: StylePresetEntry[] = []): StylePresetEntry[] {
  const byId = new Map<string, StylePresetEntry>();
  for (const builtin of KNOWN_STYLE_PRESETS) {
    byId.set(builtin.stylePresetID.toLowerCase(), {
      styleName: builtin.styleName,
      stylePresetID: builtin.stylePresetID,
      source: "builtin",
      aliases: [...builtin.aliases],
    });
  }
  for (const cached of cachedStyles) {
    const key = cached.stylePresetID.toLowerCase();
    const prev = byId.get(key);
    if (prev) {
      const merged: StylePresetEntry = {
        ...prev,
        ...cached,
        source: "template_cache",
      };
      if (prev.aliases || cached.aliases) {
        merged.aliases = Array.from(new Set([...(prev.aliases ?? []), ...(cached.aliases ?? [])]));
      }
      byId.set(key, merged);
    } else {
      byId.set(key, cached);
    }
  }
  return Array.from(byId.values());
}

export interface ResolvedStylePreset {
  styleName: string;
  stylePresetID: string;
  source: "builtin" | "template_cache" | "custom";
  midiEffects?: VprMidiEffect[];
}

export function resolveStylePreset(
  styleName?: string,
  stylePresetID?: string,
  options?: {
    cachedStyles?: StylePresetEntry[];
    voiceCompID?: string;
  },
): ResolvedStylePreset {
  const rawName = styleName?.trim() ?? "";
  const rawId = stylePresetID?.trim() ?? "";
  const pool = listAllStylePresets(options?.cachedStyles ?? []);

  const toResolved = (entry: StylePresetEntry, fallbackName?: string): ResolvedStylePreset => {
    const out: ResolvedStylePreset = {
      styleName: fallbackName || entry.styleName,
      stylePresetID: entry.stylePresetID,
      source: entry.source,
    };
    if (entry.midiEffects && entry.midiEffects.length > 0) {
      out.midiEffects = structuredClone(entry.midiEffects);
    }
    return out;
  };

  if (rawName && rawId) {
    const byId = pool.find((p) => p.stylePresetID.toLowerCase() === rawId.toLowerCase());
    if (byId) {
      return toResolved(byId, rawName);
    }
    return { styleName: rawName, stylePresetID: rawId, source: "custom" };
  }

  if (rawId) {
    const byId = pool.find((p) => p.stylePresetID.toLowerCase() === rawId.toLowerCase());
    if (byId) {
      return toResolved(byId);
    }
    return {
      styleName: rawName || "Custom Style",
      stylePresetID: rawId,
      source: "custom",
    };
  }

  if (rawName) {
    const q = rawName.toLowerCase();
    const targetVoice = options?.voiceCompID?.toLowerCase();

    // 若指定了 voiceCompID，优先在同声库 Style 中匹配，再回退全量池
    const orderedPool = targetVoice
      ? [
          ...pool.filter((p) => p.voiceCompID?.toLowerCase() === targetVoice),
          ...pool.filter((p) => p.voiceCompID?.toLowerCase() !== targetVoice),
        ]
      : pool;

    const exact = orderedPool.find(
      (p) =>
        p.styleName.toLowerCase() === q ||
        (p.aliases ?? []).some((al) => al.toLowerCase() === q),
    );
    if (exact) {
      return toResolved(exact);
    }

    const partial = orderedPool.find((p) => p.styleName.toLowerCase().includes(q));
    if (partial) {
      return toResolved(partial);
    }

    throw new BridgeError(
      "INVALID_ARGS",
      `未在内置与本地缓存 Style 预设字典中找到 "${rawName}"，且未提供 stylePresetID。`,
      {
        details: {
          requested: rawName,
          knownStyles: pool.map((p) => ({
            styleName: p.styleName,
            stylePresetID: p.stylePresetID,
            voiceName: p.voiceName ?? null,
            source: p.source,
          })),
        },
        recoveryHint:
          "请选择已知预设名，或先运行 import_template_voicebanks 扫描含目标 Style 的模板 .vpr/目录，或直接传入 stylePresetID (GUID)。",
      },
    );
  }

  throw new BridgeError("INVALID_ARGS", "set_style 至少需要提供 styleName 或 stylePresetID。");
}

/**
 * 解析目标 Part 索引列表，统一支撑单 Part 与多 Part 跨段路由：
 * - 显式传 "all"：返回轨道全部 Part 索引；
 * - 显式传整数：校验存在并返回 [partIndex]；
 * - 未传 partIndex 但传入小节区间 (hasBarRange=true)：自动扫描全轨所有 Part，防止遗漏后续段落；
 * - 其余缺省情况：默认返回 [0]（向后兼容单 Part 调用约定）。
 */
export function resolveTargetPartIndices(
  track: VprTrack,
  trackIndex: number,
  partIndexArg: unknown,
  hasBarRange: boolean = false,
): number[] {
  const parts = Array.isArray(track.parts) ? track.parts : [];
  if (parts.length === 0) {
    throw new BridgeError("TARGET_NOT_FOUND", `轨道 #${trackIndex} (${track.name}) 不包含任何 Part。`);
  }

  if (partIndexArg === "all") {
    return parts.map((_, idx) => idx);
  }

  if (typeof partIndexArg === "number") {
    if (!Number.isInteger(partIndexArg) || partIndexArg < 0 || partIndexArg >= parts.length) {
      throw new BridgeError(
        "TARGET_NOT_FOUND",
        `轨道 #${trackIndex} 中找不到 Part #${partIndexArg}（共 ${parts.length} 个 Part）`,
        { details: { trackIndex, partIndex: partIndexArg, partCount: parts.length } },
      );
    }
    return [partIndexArg];
  }

  if (hasBarRange && parts.length > 1) {
    return parts.map((_, idx) => idx);
  }

  return [0];
}

export interface TrackMixPatch {
  volumeDb?: number;
  volumeRaw?: number;
  panpot?: number;
  isMuted?: boolean;
  isSoloMode?: boolean;
  name?: string;
}

/**
 * 修改任意轨道（含 Audio 轨与人声轨）的混音状态与轨名。
 */
export function applyTrackMix(
  track: VprTrack,
  patch: TrackMixPatch,
): {
  name: string;
  volumeRaw: number;
  volumeDb: number;
  panpot: number;
  isMuted: boolean;
  isSoloMode: boolean;
} {
  if (typeof patch.name === "string" && patch.name.trim().length > 0) {
    track.name = patch.name.trim();
  }

  if (!track.volume || !Array.isArray(track.volume.events)) {
    track.volume = { isFolded: true, height: 40.0, events: [{ pos: 0, value: 0 }] };
  }
  if (!track.panpot || !Array.isArray(track.panpot.events)) {
    track.panpot = { isFolded: true, height: 40.0, events: [{ pos: 0, value: 0 }] };
  }

  if (typeof patch.volumeRaw === "number" && Number.isFinite(patch.volumeRaw)) {
    const val = Math.max(-898, Math.min(60, Math.round(patch.volumeRaw)));
    if (track.volume.events.length === 0) {
      track.volume.events.push({ pos: 0, value: val });
    } else {
      track.volume.events[0]!.value = val;
    }
  } else if (typeof patch.volumeDb === "number" && Number.isFinite(patch.volumeDb)) {
    const val = dbToVprTrackVolume(patch.volumeDb);
    if (track.volume.events.length === 0) {
      track.volume.events.push({ pos: 0, value: val });
    } else {
      track.volume.events[0]!.value = val;
    }
  }

  if (typeof patch.panpot === "number" && Number.isFinite(patch.panpot)) {
    const val = Math.max(-64, Math.min(64, Math.round(patch.panpot)));
    if (track.panpot.events.length === 0) {
      track.panpot.events.push({ pos: 0, value: val });
    } else {
      track.panpot.events[0]!.value = val;
    }
  }

  if (typeof patch.isMuted === "boolean") {
    track.isMuted = patch.isMuted;
  }
  if (typeof patch.isSoloMode === "boolean") {
    track.isSoloMode = patch.isSoloMode;
  }

  const volumeRaw = track.volume.events[0]?.value ?? 0;
  const panpot = track.panpot.events[0]?.value ?? 0;
  return {
    name: track.name,
    volumeRaw,
    volumeDb: vprTrackVolumeToDb(volumeRaw),
    panpot,
    isMuted: Boolean(track.isMuted),
    isSoloMode: Boolean(track.isSoloMode),
  };
}

export interface CreateVocalPartOptions {
  name?: string;
  pos?: number;
  barStart?: number;
  duration?: number;
  durationBars?: number;
  styleName?: string;
  stylePresetID?: string;
  cachedStyles?: StylePresetEntry[];
  applyStyleMidiEffects?: boolean;
  voiceCompID?: string;
  langIDs?: number[];
}

/**
 * 在人声轨（AI / 经典）上新建命名 Part，校验与已有 Part 不重叠并按时间排序。
 */
export function createVocalPartInTrack(
  sequence: VprSequence,
  track: VprTrack,
  trackIndex: number,
  opts: CreateVocalPartOptions,
): { partIndex: number; part: VprVocalPart } {
  assertWritableVocalTrack(track, trackIndex);
  const timeSigs = sequence.masterTrack?.timeSig?.events ?? [];
  const barTicks = getBarDurationTicks(timeSigs[0]?.numer ?? 4, timeSigs[0]?.denom ?? 4);

  const existingParts = (track.parts ?? []) as VprVocalPart[];
  const defaultPos = existingParts.reduce((m, p) => Math.max(m, (p.pos ?? 0) + (p.duration ?? 0)), 0);

  const pos =
    typeof opts.pos === "number"
      ? Math.max(0, Math.round(opts.pos))
      : typeof opts.barStart === "number"
        ? barToTick(opts.barStart, timeSigs)
        : defaultPos;

  const duration =
    typeof opts.duration === "number"
      ? Math.max(480, Math.round(opts.duration))
      : typeof opts.durationBars === "number"
        ? Math.max(480, Math.round(opts.durationBars * barTicks))
        : barTicks * 8;

  const newEnd = pos + duration;
  for (let i = 0; i < existingParts.length; i++) {
    const ep = existingParts[i]!;
    const epStart = ep.pos ?? 0;
    const epEnd = epStart + (ep.duration ?? 0);
    if (pos < epEnd && newEnd > epStart) {
      throw new BridgeError(
        "INVALID_ARGS",
        `新建 Part [${pos}, ${newEnd}) 与已有 Part #${i} (${ep.name ?? ""}) [${epStart}, ${epEnd}) 存在时间重叠。`,
        { details: { trackIndex, conflictPartIndex: i, conflictRange: [epStart, epEnd] } },
      );
    }
  }

  const templatePart = existingParts[0];
  const compID =
    opts.voiceCompID ??
    templatePart?.aiVoice?.compID ??
    templatePart?.voice?.compID ??
    sequence.voices?.[0]?.compID ??
    "";
  if (!compID) {
    throw new BridgeError("VOICEBANK_NOT_FOUND", "无法确定新 Part 的声库 compID，请通过 voice 参数指定。");
  }

  const resolveOpts: Parameters<typeof resolveStylePreset>[2] = { voiceCompID: compID };
  if (opts.cachedStyles) resolveOpts.cachedStyles = opts.cachedStyles;

  const style =
    opts.styleName || opts.stylePresetID
      ? resolveStylePreset(opts.styleName, opts.stylePresetID, resolveOpts)
      : {
          styleName: templatePart?.styleName ?? "No Effect",
          stylePresetID: templatePart?.stylePresetID ?? "0c29827a-4289-495d-94d2-e23602d346c6",
          source: "builtin" as const,
        };

  const langIDs =
    opts.langIDs && opts.langIDs.length > 0
      ? opts.langIDs
      : templatePart?.aiVoice?.langIDs.map((l) => l.langID) ?? [
          LANG_ID.JAPANESE,
          LANG_ID.ENGLISH,
          LANG_ID.CHINESE,
        ];

  const midiEffects =
    opts.applyStyleMidiEffects && style.midiEffects && style.midiEffects.length > 0
      ? structuredClone(style.midiEffects)
      : templatePart?.midiEffects
        ? structuredClone(templatePart.midiEffects)
        : createDefaultAiMidiEffects();

  const newPart: VprVocalPart =
    track.type === TRACK_TYPE.AI
      ? {
          name: opts.name?.trim() || `Part ${existingParts.length + 1}`,
          pos,
          duration,
          styleName: style.styleName,
          stylePresetID: style.stylePresetID,
          aiVoice: {
            compID,
            langIDs: langIDs.map((langID) => ({ langID })),
          },
          midiEffects,
          notes: [],
        }
      : {
          name: opts.name?.trim() || `Part ${existingParts.length + 1}`,
          pos,
          duration,
          styleName: style.styleName,
          voice: {
            compID,
            langID: langIDs[0] ?? LANG_ID.JAPANESE,
          },
          midiEffects: [],
          controllers: [],
          notes: [],
        };

  if (!Array.isArray(track.parts)) {
    track.parts = [];
  }
  track.parts.push(newPart);
  track.parts.sort((a, b) => (a.pos ?? 0) - (b.pos ?? 0));
  const partIndex = track.parts.indexOf(newPart);
  return { partIndex, part: newPart };
}

/**
 * 按绝对 tick 或小节线无损拆分人声 Part，自动重算后半段音符与自动化曲线的局部 pos。
 */
export function splitVocalPartInTrack(
  sequence: VprSequence,
  track: VprTrack,
  trackIndex: number,
  partIndex: number,
  opts: {
    splitTick?: number;
    splitBar?: number;
    leftName?: string;
    rightName?: string;
    trimCrossingNotes?: boolean;
  },
): {
  splitAbsTick: number;
  leftPartIndex: number;
  rightPartIndex: number;
  leftNoteCount: number;
  rightNoteCount: number;
  trimmedCrossingCount: number;
} {
  assertWritableVocalTrack(track, trackIndex);
  const part = track.parts[partIndex] as VprVocalPart | undefined;
  if (!part) {
    throw new BridgeError("TARGET_NOT_FOUND", `轨道 #${trackIndex} 中找不到 Part #${partIndex}`);
  }

  const timeSigs = sequence.masterTrack?.timeSig?.events ?? [];
  const splitAbsTick =
    typeof opts.splitTick === "number"
      ? Math.round(opts.splitTick)
      : typeof opts.splitBar === "number"
        ? barToTick(opts.splitBar, timeSigs)
        : -1;

  const partStart = part.pos ?? 0;
  const partEnd = partStart + (part.duration ?? 0);
  if (splitAbsTick <= partStart || splitAbsTick >= partEnd) {
    throw new BridgeError(
      "INVALID_ARGS",
      `拆分位置 splitAbsTick=${splitAbsTick} 必须严格位于 Part #${partIndex} 区间 (${partStart}, ${partEnd}) 内。`,
      { details: { trackIndex, partIndex, partStart, partEnd, splitAbsTick } },
    );
  }

  const localSplit = splitAbsTick - partStart;
  const trimCrossing = opts.trimCrossingNotes !== false;
  const leftNotes: VprNote[] = [];
  const rightNotes: VprNote[] = [];
  let trimmedCrossingCount = 0;

  for (const note of part.notes ?? []) {
    if (note.pos < localSplit) {
      const cloned = structuredClone(note);
      if (trimCrossing && cloned.pos + cloned.duration > localSplit) {
        const avail = localSplit - cloned.pos;
        if (avail >= 60) {
          cloned.duration = avail;
          trimmedCrossingCount++;
        }
      }
      leftNotes.push(cloned);
    } else {
      const cloned = structuredClone(note);
      cloned.pos = Math.max(0, cloned.pos - localSplit);
      rightNotes.push(cloned);
    }
  }

  // 同步拆分控制器曲线事件
  const leftControllers: VprController[] = [];
  const rightControllers: VprController[] = [];
  for (const ctrl of part.controllers ?? []) {
    const lEvents = ctrl.events.filter((ev) => ev.pos < localSplit).map((ev) => ({ ...ev }));
    const rEvents = ctrl.events
      .filter((ev) => ev.pos >= localSplit)
      .map((ev) => ({ ...ev, pos: Math.max(0, ev.pos - localSplit) }));
    if (lEvents.length > 0) leftControllers.push({ ...ctrl, events: lEvents });
    if (rEvents.length > 0) rightControllers.push({ ...ctrl, events: rEvents });
  }

  const origName = part.name?.trim() || `Part ${partIndex + 1}`;
  const rightPart: VprVocalPart = structuredClone(part);
  rightPart.name = opts.rightName?.trim() || `${origName}_2`;
  rightPart.pos = splitAbsTick;
  rightPart.duration = partEnd - splitAbsTick;
  rightPart.notes = rightNotes;
  if (part.controllers !== undefined) {
    rightPart.controllers = rightControllers;
  }

  part.name = opts.leftName?.trim() || origName;
  part.duration = localSplit;
  part.notes = leftNotes;
  if (part.controllers !== undefined) {
    part.controllers = leftControllers;
  }

  track.parts.splice(partIndex + 1, 0, rightPart);

  return {
    splitAbsTick,
    leftPartIndex: partIndex,
    rightPartIndex: partIndex + 1,
    leftNoteCount: leftNotes.length,
    rightNoteCount: rightNotes.length,
    trimmedCrossingCount,
  };
}

export interface TransposeResult {
  semitones: number;
  affectedPartIndices: number[];
  modifiedNoteCount: number;
  clampedNoteCount: number;
  beforeRange: string | null;
  afterRange: string | null;
}

/**
 * 对人声轨的一个或多个 Part 执行一键移调（支持按小节或 noteIndices 局部移调）。
 */
export function transposeTrackParts(
  sequence: VprSequence,
  track: VprTrack,
  partIndices: number[],
  opts: {
    semitones: number;
    barStart?: number;
    barEnd?: number;
    noteIndices?: number[];
  },
): TransposeResult {
  const semitones = Math.round(opts.semitones);
  if (!Number.isFinite(semitones) || semitones === 0) {
    throw new BridgeError("INVALID_ARGS", "transpose 的 semitones 必须为非零整数（如 +2、-3、+12）。");
  }

  const timeSigs = sequence.masterTrack?.timeSig?.events ?? [];
  const startTick = typeof opts.barStart === "number" ? barToTick(opts.barStart, timeSigs) : 0;
  const endTick =
    typeof opts.barEnd === "number" ? barToTick(opts.barEnd + 1, timeSigs) : Number.MAX_SAFE_INTEGER;
  const idxFilter =
    Array.isArray(opts.noteIndices) && opts.noteIndices.length > 0
      ? new Set(opts.noteIndices)
      : null;

  let modifiedNoteCount = 0;
  let clampedNoteCount = 0;
  let beforeMin: number | null = null;
  let beforeMax: number | null = null;
  let afterMin: number | null = null;
  let afterMax: number | null = null;
  const affectedPartIndices: number[] = [];

  for (const pi of partIndices) {
    const part = track.parts[pi] as VprVocalPart | undefined;
    if (!part || !Array.isArray(part.notes)) continue;
    const partOffset = part.pos ?? 0;
    let touchedInPart = false;

    for (let ni = 0; ni < part.notes.length; ni++) {
      const n = part.notes[ni]!;
      const absPos = partOffset + n.pos;
      if (idxFilter) {
        if (!idxFilter.has(ni)) continue;
      } else if (absPos < startTick || absPos >= endTick) {
        continue;
      }

      if (beforeMin === null || n.number < beforeMin) beforeMin = n.number;
      if (beforeMax === null || n.number > beforeMax) beforeMax = n.number;

      const rawTarget = n.number + semitones;
      const clamped = Math.max(0, Math.min(127, rawTarget));
      if (clamped !== rawTarget) clampedNoteCount++;
      n.number = clamped;

      if (afterMin === null || clamped < afterMin) afterMin = clamped;
      if (afterMax === null || clamped > afterMax) afterMax = clamped;

      modifiedNoteCount++;
      touchedInPart = true;
    }

    if (touchedInPart) {
      affectedPartIndices.push(pi);
    }
  }

  return {
    semitones,
    affectedPartIndices,
    modifiedNoteCount,
    clampedNoteCount,
    beforeRange:
      beforeMin !== null && beforeMax !== null
        ? `${midiToNoteName(beforeMin)}..${midiToNoteName(beforeMax)}`
        : null,
    afterRange:
      afterMin !== null && afterMax !== null
        ? `${midiToNoteName(afterMin)}..${midiToNoteName(afterMax)}`
        : null,
  };
}
