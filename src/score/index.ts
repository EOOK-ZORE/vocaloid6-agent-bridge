import path from "node:path";
import { BridgeError } from "../types/protocol.js";
import type { VprNote } from "../types/vpr.js";
import { buildVprNote } from "../vpr/builder.js";
import { LANG_ID, SAFE_G2PA_PLACEHOLDER_PHONEME } from "../vpr/constants.js";
import { parseMidiFile } from "./midi.js";
import { parseMusicXmlFile } from "./musicxml.js";
import {
  buildScoreInspection,
  monophonizeScoreNotes,
  type MonophonicStrategy,
  type ParsedScore,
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
  throw new BridgeError(
    "INVALID_ARGS",
    `不支持的曲谱格式 (${ext || "无扩展名"})，支持 .mid/.midi、.musicxml/.xml/.mxl、.vsqx。`,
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
  isAiTrack?: boolean;
  defaultLyric?: string;
}

export interface ExtractedScoreTrack {
  score: ParsedScore;
  sourceTrackIndex: number;
  sourceTrackName: string;
  notes: VprNote[];
  droppedPolyphonyCount: number;
  trimmedOverlapCount: number;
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

  const mono = monophonizeScoreNotes(
    track.notes,
    options?.monophonicStrategy ?? "highest",
  );
  const langID = options?.defaultLangID ?? LANG_ID.JAPANESE;
  const isAiTrack = options?.isAiTrack ?? true;
  const fallbackLyric = options?.defaultLyric ?? "ら";

  const vprNotes: VprNote[] = mono.notes.map((n) => {
    const hasExplicitPh =
      Boolean(options?.preserveExplicitPhonemes) &&
      typeof n.phoneme === "string" &&
      n.phoneme.trim().length > 0;
    return buildVprNote({
      pos: n.pos,
      duration: n.duration,
      number: n.pitch,
      velocity: n.velocity,
      lyric: n.lyric && n.lyric.trim().length > 0 ? n.lyric.trim() : fallbackLyric,
      phoneme: hasExplicitPh ? n.phoneme!.trim() : SAFE_G2PA_PLACEHOLDER_PHONEME,
      isProtected: hasExplicitPh,
      langID,
      isAiTrack,
    });
  });

  return {
    score,
    sourceTrackIndex: track.trackIndex,
    sourceTrackName: track.name,
    notes: vprNotes,
    droppedPolyphonyCount: mono.droppedPolyphonyCount,
    trimmedOverlapCount: mono.trimmedOverlapCount,
  };
}
