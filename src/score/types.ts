import { midiToNoteName, TICKS_PER_BEAT } from "../vpr/constants.js";

export type ScoreFormat = "midi" | "musicxml" | "vsqx" | "svp";
export type MonophonicStrategy = "highest" | "lowest" | "first";

export interface ParsedScoreNote {
  /** 已经统一归一化到 480 ticks/quarter 的绝对 tick */
  pos: number;
  duration: number;
  pitch: number;
  velocity: number;
  lyric?: string;
  phoneme?: string;
}

export interface ParsedScoreGroup {
  name: string;
  notes: ParsedScoreNote[];
}

export interface ParsedScoreAudioTrack {
  trackIndex: number;
  name: string;
  filename: string;
  resolvedPath: string;
  pos: number;
  durationSec?: number;
  gainDecibel: number;
  mute: boolean;
  solo: boolean;
}

export interface ParsedScoreTrack {
  trackIndex: number;
  name: string;
  isDrum: boolean;
  notes: ParsedScoreNote[];
  /** 可选：来自 .svp 等格式的逻辑段落分组（如 verse1 / chorus1） */
  groups?: ParsedScoreGroup[];
}

export interface ParsedScore {
  format: ScoreFormat;
  filePath: string;
  title: string;
  bpm: number;
  timeSigNumer: number;
  timeSigDenom: number;
  tracks: ParsedScoreTrack[];
  /** 可选：来自 .svp 等工程文件的关联伴奏/参考音频轨 */
  audioTracks?: ParsedScoreAudioTrack[];
}

export interface ScoreTrackInspection {
  trackIndex: number;
  name: string;
  isDrum: boolean;
  noteCount: number;
  lyricCount: number;
  customPhonemeCount: number;
  overlapCount: number;
  isPolyphonic: boolean;
  minPitch: number | null;
  maxPitch: number | null;
  pitchRangeLabel: string;
  durationBars: number;
  groupCount: number;
  groupNames: string[];
  recommendedForVocal: boolean;
}

export interface ScoreInspectionReport {
  format: ScoreFormat;
  filePath: string;
  title: string;
  bpm: number;
  timeSig: string;
  trackCount: number;
  tracks: ScoreTrackInspection[];
  audioTracks?: Array<{
    trackIndex: number;
    name: string;
    filename: string;
    resolvedPath: string;
    pos: number;
    gainDecibel: number;
    mute: boolean;
    solo: boolean;
  }>;
  recommendation: string;
}

export function buildScoreInspection(score: ParsedScore): ScoreInspectionReport {
  const barTicks = Math.round((TICKS_PER_BEAT * 4 * score.timeSigNumer) / score.timeSigDenom);
  const tracks: ScoreTrackInspection[] = score.tracks.map((tr) => {
    const sorted = [...tr.notes].sort((a, b) => a.pos - b.pos || b.pitch - a.pitch);
    let overlapCount = 0;
    let lyricCount = 0;
    let customPhonemeCount = 0;
    let minPitch: number | null = null;
    let maxPitch: number | null = null;
    let maxEnd = 0;

    for (let i = 0; i < sorted.length; i++) {
      const n = sorted[i]!;
      if (n.lyric && n.lyric.trim().length > 0) lyricCount++;
      if (n.phoneme && n.phoneme.trim().length > 0) customPhonemeCount++;
      if (minPitch === null || n.pitch < minPitch) minPitch = n.pitch;
      if (maxPitch === null || n.pitch > maxPitch) maxPitch = n.pitch;
      if (n.pos + n.duration > maxEnd) maxEnd = n.pos + n.duration;
      if (i > 0) {
        const prev = sorted[i - 1]!;
        if (n.pos < prev.pos + prev.duration) {
          overlapCount++;
        }
      }
    }

    const inVocalRange = minPitch !== null && maxPitch !== null && minPitch >= 40 && maxPitch <= 88;
    const recommendedForVocal = !tr.isDrum && sorted.length > 0 && inVocalRange;
    const groupNames = (tr.groups ?? []).map((g) => g.name);

    return {
      trackIndex: tr.trackIndex,
      name: tr.name,
      isDrum: tr.isDrum,
      noteCount: sorted.length,
      lyricCount,
      customPhonemeCount,
      overlapCount,
      isPolyphonic: overlapCount > 0,
      minPitch,
      maxPitch,
      pitchRangeLabel:
        minPitch !== null && maxPitch !== null
          ? `${midiToNoteName(minPitch)}..${midiToNoteName(maxPitch)}`
          : "empty",
      durationBars: barTicks > 0 ? Number((maxEnd / barTicks).toFixed(2)) : 0,
      groupCount: groupNames.length,
      groupNames,
      recommendedForVocal,
    };
  });

  const best =
    tracks.find((t) => t.recommendedForVocal && t.lyricCount > 0) ??
    tracks.find((t) => t.recommendedForVocal && !t.isPolyphonic) ??
    tracks.find((t) => !t.isDrum && t.noteCount > 0);

  const audioNote =
    score.audioTracks && score.audioTracks.length > 0
      ? `；另检测到 ${score.audioTracks.length} 条关联音频轨（可在 import_score 传 importAudioTracks=true 同步导入）`
      : "";
  const groupNote =
    best && best.groupCount > 1 ? `，含 ${best.groupCount} 个逻辑段落分组` : "";

  const recommendation = best
    ? `推荐导入轨道 #${best.trackIndex}「${best.name}」（${best.noteCount} 音符，音域 ${best.pitchRangeLabel}${groupNote}${best.isPolyphonic ? "，含复音重叠，导入时将自动单声部化" : "，纯单声部"}）${audioNote}。`
    : "未在曲谱中检测到可演唱的非鼓旋律轨。";

  const report: ScoreInspectionReport = {
    format: score.format,
    filePath: score.filePath,
    title: score.title,
    bpm: score.bpm,
    timeSig: `${score.timeSigNumer}/${score.timeSigDenom}`,
    trackCount: tracks.length,
    tracks,
    recommendation,
  };
  if (score.audioTracks && score.audioTracks.length > 0) {
    report.audioTracks = score.audioTracks.map((a) => ({
      trackIndex: a.trackIndex,
      name: a.name,
      filename: a.filename,
      resolvedPath: a.resolvedPath,
      pos: a.pos,
      gainDecibel: a.gainDecibel,
      mute: a.mute,
      solo: a.solo,
    }));
  }
  return report;
}

/**
 * 单声部清洗：将复音/重叠音符按策略（highest / lowest / first）转为干净无重叠单声部旋律。
 */
export function monophonizeScoreNotes(
  notes: ParsedScoreNote[],
  strategy: MonophonicStrategy = "highest",
  minDurationTicks: number = 60,
): { notes: ParsedScoreNote[]; droppedPolyphonyCount: number; trimmedOverlapCount: number } {
  if (notes.length === 0) {
    return { notes: [], droppedPolyphonyCount: 0, trimmedOverlapCount: 0 };
  }

  // 1. 按起音 pos 分组（同一起音 tick 视为和弦，按策略只留 1 颗）
  const byPos = new Map<number, ParsedScoreNote[]>();
  for (const n of notes) {
    const p = Math.max(0, Math.round(n.pos));
    const list = byPos.get(p) ?? [];
    list.push({ ...n, pos: p, duration: Math.max(minDurationTicks, Math.round(n.duration)) });
    byPos.set(p, list);
  }

  const positions = Array.from(byPos.keys()).sort((a, b) => a - b);
  let droppedPolyphonyCount = 0;
  const selected: ParsedScoreNote[] = [];

  for (const p of positions) {
    const group = byPos.get(p)!;
    if (group.length === 1) {
      selected.push(group[0]!);
      continue;
    }
    droppedPolyphonyCount += group.length - 1;
    let pick = group[0]!;
    if (strategy === "highest") {
      for (const item of group) {
        if (item.pitch > pick.pitch) pick = item;
      }
    } else if (strategy === "lowest") {
      for (const item of group) {
        if (item.pitch < pick.pitch) pick = item;
      }
    }
    selected.push(pick);
  }

  // 2. 消除跨起音重叠：若前一音符尾音覆盖后一音符起音，则截断前一音符（保底 minDurationTicks）
  let trimmedOverlapCount = 0;
  const cleaned: ParsedScoreNote[] = [];
  for (const n of selected) {
    const prev = cleaned[cleaned.length - 1];
    if (prev && prev.pos + prev.duration > n.pos) {
      trimmedOverlapCount++;
      const available = n.pos - prev.pos;
      if (available >= minDurationTicks) {
        prev.duration = available;
      } else {
        // 两音起音过于贴近，按策略保留其一
        droppedPolyphonyCount++;
        if (
          (strategy === "highest" && n.pitch > prev.pitch) ||
          (strategy === "lowest" && n.pitch < prev.pitch)
        ) {
          cleaned[cleaned.length - 1] = n;
        }
        continue;
      }
    }
    cleaned.push(n);
  }

  return {
    notes: cleaned,
    droppedPolyphonyCount,
    trimmedOverlapCount,
  };
}
