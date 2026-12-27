import path from "node:path";
import { BridgeError } from "../types/protocol.js";
import type { VprNote } from "../types/vpr.js";
import { buildVprNote } from "../vpr/builder.js";
import {
  getBarDurationTicks,
  LANG_ID,
  SAFE_G2PA_PLACEHOLDER_PHONEME,
  TICKS_PER_BEAT,
} from "../vpr/constants.js";
import { parseMidiFile } from "./midi.js";
import { parseMusicXmlFile } from "./musicxml.js";
import { mapSvpPhonemeToV6, parseSvpFile } from "./svp.js";
import {
  buildScoreInspection,
  monophonizeScoreNotes,
  type MonophonicStrategy,
  type ParsedScore,
  type ParsedScoreNote,
  type ScoreInspectionReport,
} from "./types.js";
import { parseVsqxFile } from "./vsqx.js";

export async function parseScoreFile(filePath: string): Promise<ParsedScore> {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === ".mid" || ext === ".midi") {
    return parseMidiFile(filePath);
  }
  if (ext === ".vsqx") {
    return parseVsqxFile(filePath);
  }
  if (ext === ".musicxml" || ext === ".xml" || ext === ".mxl") {
    return parseMusicXmlFile(filePath);
  }
  if (ext === ".svp") {
    return parseSvpFile(filePath);
  }
  throw new BridgeError(
    "INVALID_ARGS",
    `不支持的曲谱格式 (${ext || "无扩展名"})，支持 .mid/.midi、.musicxml/.xml/.mxl、.vsqx、.svp。`,
  );
}

export async function inspectScoreFile(filePath: string): Promise<ScoreInspectionReport> {
  const score = await parseScoreFile(filePath);
  return buildScoreInspection(score);
}

export interface ExtractScoreTrackOptions {
  trackIndex?: number;
  monophonicStrategy?: MonophonicStrategy;
  defaultLangID?: number;
  preserveExplicitPhonemes?: boolean;
  /** 若曲谱包含逻辑段落分组（如 .svp），是否保留为多个命名 Part（默认 true） */
  preserveGroups?: boolean;
  isAiTrack?: boolean;
  defaultLyric?: string;
}

export interface ExtractedScorePart {
  name: string;
  pos: number;
  duration: number;
  notes: VprNote[];
}

export interface ExtractedScoreTrack {
  score: ParsedScore;
  sourceTrackIndex: number;
  sourceTrackName: string;
  notes: VprNote[];
  /** 当保留分段结构时输出多个命名 Part（音符 pos 已转换为相对各 Part 起始的局部 tick） */
  parts: ExtractedScorePart[];
  preservedPhonemeCount: number;
  skippedIncompatiblePhonemeCount: number;
  droppedPolyphonyCount: number;
  trimmedOverlapCount: number;
}

function buildNormalizedVprNote(
  n: ParsedScoreNote,
  localPos: number,
  opts: {
    sourceFormat: ParsedScore["format"];
    langID: number;
    isAiTrack: boolean;
    fallbackLyric: string;
    preserveExplicitPhonemes: boolean;
  },
  counters: { preserved: number; skipped: number },
): VprNote {
  const lyric = n.lyric && n.lyric.trim().length > 0 ? n.lyric.trim() : opts.fallbackLyric;
  let phoneme = SAFE_G2PA_PLACEHOLDER_PHONEME;
  let isProtected = false;

  const rawPh = typeof n.phoneme === "string" ? n.phoneme.trim() : "";
  if (opts.preserveExplicitPhonemes && rawPh.length > 0) {
    if (opts.sourceFormat === "svp") {
      const mapped = mapSvpPhonemeToV6(rawPh, opts.langID);
      if (mapped) {
        phoneme = mapped;
        isProtected = true;
        counters.preserved++;
      } else {
        counters.skipped++;
      }
    } else {
      phoneme = rawPh;
      isProtected = true;
      counters.preserved++;
    }
  }

  // 未显式锁定音素时，自动规范日语延音 '-' / 'ー' 与促音 'っ' / 'ッ'，以及英/中延音锁定防退化
  if (!isProtected) {
    if (lyric === "-" || lyric === "ー") {
      phoneme = "-";
      // 实测铁律：英文/中文延音 '-' 必须设 isProtected=true 防 G2PA 退化为 'u:'；日语设 false 即可
      isProtected = opts.langID !== LANG_ID.JAPANESE;
    } else if (opts.langID === LANG_ID.JAPANESE && (lyric === "っ" || lyric === "ッ")) {
      phoneme = "Sil";
      isProtected = false;
    }
  }

  return buildVprNote({
    pos: localPos,
    duration: n.duration,
    number: n.pitch,
    velocity: n.velocity,
    lyric,
    phoneme,
    isProtected,
    langID: opts.langID,
    isAiTrack: opts.isAiTrack,
  });
}

/**
 * 为多个段落分组智能规划无重叠、优先对齐小节线（次选四分音符拍线）的 Part 边界。
 */
function buildPartitionedParts(
  groups: Array<{ name: string; notes: ParsedScoreNote[] }>,
  barTicks: number,
  noteOpts: {
    sourceFormat: ParsedScore["format"];
    langID: number;
    isAiTrack: boolean;
    fallbackLyric: string;
    preserveExplicitPhonemes: boolean;
  },
  counters: { preserved: number; skipped: number },
): ExtractedScorePart[] {
  const nonEmpty = groups
    .filter((g) => g.notes.length > 0)
    .sort((a, b) => a.notes[0]!.pos - b.notes[0]!.pos);

  if (nonEmpty.length === 0) return [];

  const partStarts: number[] = [];
  for (let i = 0; i < nonEmpty.length; i++) {
    const firstPos = nonEmpty[i]!.notes[0]!.pos;
    if (i === 0) {
      const alignedBar = Math.floor(firstPos / barTicks) * barTicks;
      partStarts.push(Math.max(0, alignedBar));
      continue;
    }

    const prevNotes = nonEmpty[i - 1]!.notes;
    const prevLast = prevNotes[prevNotes.length - 1]!;
    const prevMaxEnd = prevLast.pos + prevLast.duration;

    // 1. 优先尝试向下对齐小节线（不侵占前一段尾音）
    const barFloor = Math.floor(firstPos / barTicks) * barTicks;
    if (barFloor >= prevMaxEnd && barFloor > partStarts[i - 1]!) {
      partStarts.push(barFloor);
      continue;
    }

    // 2. 次选向下对齐四分音符拍线
    const beatFloor = Math.floor(firstPos / TICKS_PER_BEAT) * TICKS_PER_BEAT;
    if (beatFloor >= prevMaxEnd && beatFloor > partStarts[i - 1]!) {
      partStarts.push(beatFloor);
      continue;
    }

    // 3. 紧邻换句时直接对齐首音起音（确保 >= prevMaxEnd）
    partStarts.push(Math.max(prevMaxEnd, firstPos));
  }

  const parts: ExtractedScorePart[] = [];
  for (let i = 0; i < nonEmpty.length; i++) {
    const g = nonEmpty[i]!;
    const start = partStarts[i]!;
    const lastNote = g.notes[g.notes.length - 1]!;
    const maxEnd = lastNote.pos + lastNote.duration;

    let end: number;
    if (i + 1 < nonEmpty.length) {
      end = Math.max(maxEnd, partStarts[i + 1]!);
    } else {
      end = Math.max(
        start + barTicks * 2,
        Math.ceil((maxEnd + barTicks) / barTicks) * barTicks,
      );
    }

    const vprNotes = g.notes.map((n) =>
      buildNormalizedVprNote(n, Math.max(0, n.pos - start), noteOpts, counters),
    );

    parts.push({
      name: g.name,
      pos: start,
      duration: Math.max(barTicks, end - start),
      notes: vprNotes,
    });
  }

  return parts;
}

export async function extractScoreTrackToVprNotes(
  filePath: string,
  options?: ExtractScoreTrackOptions,
): Promise<ExtractedScoreTrack> {
  const score = await parseScoreFile(filePath);
  if (score.tracks.length === 0) {
    throw new BridgeError("TARGET_NOT_FOUND", `曲谱文件不包含任何含音符的轨道: ${filePath}`);
  }

  let trackIndex = options?.trackIndex;
  if (trackIndex === undefined) {
    const preferred = score.tracks.find((t) => !t.isDrum && t.notes.length > 0);
    trackIndex = preferred ? preferred.trackIndex : 0;
  }

  const track = score.tracks[trackIndex];
  if (!track) {
    throw new BridgeError("TARGET_NOT_FOUND", `曲谱中找不到轨道 #${trackIndex}`, {
      details: { trackIndex, availableTracks: score.tracks.length },
    });
  }

  const strategy = options?.monophonicStrategy ?? "highest";
  const langID = options?.defaultLangID ?? LANG_ID.JAPANESE;
  const isAiTrack = options?.isAiTrack ?? true;
  const fallbackLyric = options?.defaultLyric ?? "ら";
  // 对 .svp 默认保留可安全映射的自定义音素（如助词 w a、长音 o），其余格式默认关闭以防跨引擎音素不兼容
  const preserveExplicitPhonemes =
    options?.preserveExplicitPhonemes !== undefined
      ? options.preserveExplicitPhonemes
      : score.format === "svp";
  const preserveGroups = options?.preserveGroups !== false;
  const barTicks = getBarDurationTicks(score.timeSigNumer, score.timeSigDenom);

  const noteOpts = {
    sourceFormat: score.format,
    langID,
    isAiTrack,
    fallbackLyric,
    preserveExplicitPhonemes,
  };

  let droppedPolyphonyCount = 0;
  let trimmedOverlapCount = 0;
  const counters = { preserved: 0, skipped: 0 };

  let parts: ExtractedScorePart[] = [];
  let flatNotes: VprNote[] = [];

  if (preserveGroups && track.groups && track.groups.length > 1) {
    // 先全局清洗，再按分组归类（同时防止跨组首尾重叠）
    const taggedGroups = track.groups.map((g, gi) => ({
      name: g.name,
      groupIdx: gi,
      cleaned: monophonizeScoreNotes(g.notes, strategy),
    }));
    for (const tg of taggedGroups) {
      droppedPolyphonyCount += tg.cleaned.droppedPolyphonyCount;
      trimmedOverlapCount += tg.cleaned.trimmedOverlapCount;
    }

    // 检查相邻组之间是否重叠，若重叠截断前一组末音符，确保全局严格单声部且 Part 边界安全
    const ordered = taggedGroups
      .filter((tg) => tg.cleaned.notes.length > 0)
      .sort((a, b) => a.cleaned.notes[0]!.pos - b.cleaned.notes[0]!.pos);
    for (let i = 1; i < ordered.length; i++) {
      const prevNotes = ordered[i - 1]!.cleaned.notes;
      const curFirst = ordered[i]!.cleaned.notes[0]!;
      const prevLast = prevNotes[prevNotes.length - 1]!;
      if (prevLast.pos + prevLast.duration > curFirst.pos) {
        const avail = curFirst.pos - prevLast.pos;
        if (avail >= 60) {
          prevLast.duration = avail;
          trimmedOverlapCount++;
        }
      }
    }

    parts = buildPartitionedParts(
      ordered.map((o) => ({ name: o.name, notes: o.cleaned.notes })),
      barTicks,
      noteOpts,
      counters,
    );

    flatNotes = parts.flatMap((pt) =>
      pt.notes.map((n) => ({
        ...n,
        pos: pt.pos + n.pos,
      })),
    );
  } else {
    const mono = monophonizeScoreNotes(track.notes, strategy);
    droppedPolyphonyCount = mono.droppedPolyphonyCount;
    trimmedOverlapCount = mono.trimmedOverlapCount;
    flatNotes = mono.notes.map((n) => buildNormalizedVprNote(n, n.pos, noteOpts, counters));
    const maxEnd = flatNotes.reduce((m, n) => Math.max(m, n.pos + n.duration), 0);
    const partDur = Math.max(barTicks * 8, Math.ceil((maxEnd + barTicks) / barTicks) * barTicks);
    parts = [
      {
        name: track.groups?.[0]?.name || track.name || "Part1",
        pos: 0,
        duration: partDur,
        notes: flatNotes,
      },
    ];
  }

  return {
    score,
    sourceTrackIndex: track.trackIndex,
    sourceTrackName: track.name,
    notes: flatNotes,
    parts,
    preservedPhonemeCount: counters.preserved,
    skippedIncompatiblePhonemeCount: counters.skipped,
    droppedPolyphonyCount,
    trimmedOverlapCount,
  };
}
