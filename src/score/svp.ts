import fs from "node:fs/promises";
import path from "node:path";
import { BridgeError } from "../types/protocol.js";
import { LANG_ID, TICKS_PER_BEAT } from "../vpr/constants.js";
import type {
  ParsedScore,
  ParsedScoreAudioTrack,
  ParsedScoreGroup,
  ParsedScoreNote,
  ParsedScoreTrack,
} from "./types.js";

/** Synthesizer V 固定时间基准：每四分音符 705,600,000 blicks */
const SVP_BLICKS_PER_QUARTER = 705_600_000;

function blicksToTicks(blicks: number): number {
  return Math.round((blicks * TICKS_PER_BEAT) / SVP_BLICKS_PER_QUARTER);
}

interface RawSvpNote {
  onset?: number;
  duration?: number;
  pitch?: number;
  lyrics?: string;
  phonemes?: string;
}

interface RawSvpGroup {
  uuid?: string;
  name?: string;
  notes?: RawSvpNote[];
}

interface RawSvpGroupRef {
  groupID?: string;
  blickOffset?: number;
  pitchOffset?: number;
  audio?: {
    filename?: string;
    duration?: number;
  };
}

interface RawSvpTrack {
  name?: string;
  mainGroup?: RawSvpGroup;
  mainRef?: RawSvpGroupRef;
  groups?: RawSvpGroupRef[];
  mixer?: {
    gainDecibel?: number;
    mute?: boolean;
    solo?: boolean;
  };
}

interface RawSvpDocument {
  version?: number;
  time?: {
    meter?: Array<{ index?: number; numerator?: number; denominator?: number }>;
    tempo?: Array<{ position?: number; bpm?: number }>;
  };
  library?: RawSvpGroup[];
  tracks?: RawSvpTrack[];
}

/**
 * 将 Synthesizer V 自定义音素（如 "w a"、"o"、"u"、"N"、"cl"）安全映射为 VOCALOID6 X-SAMPA。
 * 若遇到无法确认安全的 SynthV 专属记号，返回 null 交由 V6 原生 G2PA 处理。
 */
export function mapSvpPhonemeToV6(
  svpPhoneme: string,
  langID: number,
): string | null {
  const trimmed = svpPhoneme.trim();
  if (!trimmed) return null;

  // 排除 SynthV 专有修饰标记（如音节重音/时长扩展）
  if (trimmed.includes(":") || trimmed.includes(".") || trimmed.includes("/")) {
    return null;
  }

  if (langID === LANG_ID.JAPANESE) {
    const tokenMap: Record<string, string> = {
      a: "a",
      i: "i",
      u: "M",
      M: "M",
      e: "e",
      o: "o",
      N: "N\\",
      "N\\": "N\\",
      cl: "Sil",
      Sil: "Sil",
      br: "Sil",
      "-": "-",
      w: "w",
      y: "j",
      j: "j",
      h: "h",
      k: "k",
      g: "g",
      s: "s",
      sh: "S",
      S: "S",
      z: "z",
      t: "t",
      ts: "ts",
      ch: "tS",
      tS: "tS",
      d: "d",
      n: "n",
      ny: "J",
      f: "p\\",
      b: "b",
      p: "p",
      m: "m",
      r: "4",
      "4": "4",
    };

    const parts = trimmed.split(/\s+/).filter(Boolean);
    if (parts.length === 0 || parts.length > 3) return null;
    const mapped: string[] = [];
    for (const tk of parts) {
      const target = tokenMap[tk];
      if (!target) return null;
      mapped.push(target);
    }
    return mapped.join(" ");
  }

  return null;
}

function extractRawNotes(
  notes: RawSvpNote[] | undefined,
  blickOffset: number,
  pitchOffset: number,
): ParsedScoreNote[] {
  const out: ParsedScoreNote[] = [];
  for (const n of notes ?? []) {
    if (typeof n.onset !== "number" || typeof n.duration !== "number" || typeof n.pitch !== "number") {
      continue;
    }
    const pos = Math.max(0, blicksToTicks(blickOffset + n.onset));
    const duration = Math.max(60, blicksToTicks(n.duration));
    const pitch = Math.max(0, Math.min(127, Math.round(n.pitch + pitchOffset)));
    const item: ParsedScoreNote = {
      pos,
      duration,
      pitch,
      velocity: 64,
    };
    if (typeof n.lyrics === "string" && n.lyrics.trim().length > 0) {
      item.lyric = n.lyrics.trim();
    }
    if (typeof n.phonemes === "string" && n.phonemes.trim().length > 0) {
      item.phoneme = n.phonemes.trim();
    }
    out.push(item);
  }
  out.sort((a, b) => a.pos - b.pos || b.pitch - a.pitch);
  return out;
}

/**
 * 原生解析 Synthesizer V (.svp) 工程文件：
 * 保留多轨道、段落 Note Group 分组、自定义音素覆盖以及关联音频轨信息。
 */
export async function parseSvpFile(filePath: string): Promise<ParsedScore> {
  const absPath = path.resolve(filePath);
  let text: string;
  try {
    text = await fs.readFile(absPath, "utf8");
  } catch (err) {
    throw new BridgeError("PROJECT_PARSE_ERROR", `读取 SVP 文件失败: ${(err as Error).message}`, {
      details: { filePath: absPath },
    });
  }

  // SynthV 保存的 .svp 常见末尾附带 \0 空字节填充
  const cleaned = text.replace(/\0+$/g, "").trim();
  let svp: RawSvpDocument;
  try {
    svp = JSON.parse(cleaned) as RawSvpDocument;
  } catch (err) {
    throw new BridgeError("PROJECT_PARSE_ERROR", `解析 SVP JSON 失败: ${(err as Error).message}`, {
      details: { filePath: absPath },
    });
  }

  if (!svp || typeof svp !== "object" || !Array.isArray(svp.tracks)) {
    throw new BridgeError("PROJECT_PARSE_ERROR", "无效的 SVP 文件：缺少 tracks 数组。", {
      details: { filePath: absPath },
    });
  }

  const rawBpm = svp.time?.tempo?.[0]?.bpm;
  const bpm =
    typeof rawBpm === "number" && Number.isFinite(rawBpm) && rawBpm > 20 && rawBpm < 300
      ? Number(rawBpm.toFixed(2))
      : 120;
  const timeSigNumer = svp.time?.meter?.[0]?.numerator ?? 4;
  const timeSigDenom = svp.time?.meter?.[0]?.denominator ?? 4;

  const libraryMap = new Map<string, RawSvpGroup>();
  for (const g of svp.library ?? []) {
    if (g && typeof g.uuid === "string") {
      libraryMap.set(g.uuid, g);
    }
  }

  const svpDir = path.dirname(absPath);
  const vocalTracks: ParsedScoreTrack[] = [];
  const audioTracks: ParsedScoreAudioTrack[] = [];

  for (let ti = 0; ti < svp.tracks.length; ti++) {
    const tr = svp.tracks[ti];
    if (!tr) continue;

    const audioFilename = tr.mainRef?.audio?.filename;
    const hasAudioRef = typeof audioFilename === "string" && audioFilename.trim().length > 0;

    const groups: ParsedScoreGroup[] = [];
    const mainNotes = extractRawNotes(
      tr.mainGroup?.notes,
      tr.mainRef?.blickOffset ?? 0,
      tr.mainRef?.pitchOffset ?? 0,
    );
    if (mainNotes.length > 0) {
      groups.push({
        name: tr.mainGroup?.name?.trim() || "main",
        notes: mainNotes,
      });
    }

    for (let gi = 0; gi < (tr.groups ?? []).length; gi++) {
      const ref = tr.groups![gi];
      if (!ref?.groupID) continue;
      const libGroup = libraryMap.get(ref.groupID);
      if (!libGroup) continue;
      const gNotes = extractRawNotes(
        libGroup.notes,
        ref.blickOffset ?? 0,
        ref.pitchOffset ?? 0,
      );
      if (gNotes.length > 0) {
        groups.push({
          name: libGroup.name?.trim() || `group_${gi + 1}`,
          notes: gNotes,
        });
      }
    }

    if (groups.length > 0) {
      groups.sort((a, b) => (a.notes[0]?.pos ?? 0) - (b.notes[0]?.pos ?? 0));
      const allNotes = groups.flatMap((g) => g.notes).sort((a, b) => a.pos - b.pos || b.pitch - a.pitch);
      vocalTracks.push({
        trackIndex: vocalTracks.length,
        name: tr.name?.trim() || `Track ${ti + 1}`,
        isDrum: false,
        notes: allNotes,
        groups,
      });
    } else if (hasAudioRef) {
      const fname = audioFilename.trim();
      const resolvedPath = path.isAbsolute(fname) ? fname : path.resolve(svpDir, fname);
      const audioItem: ParsedScoreAudioTrack = {
        trackIndex: ti,
        name: tr.name?.trim() || path.basename(fname, path.extname(fname)),
        filename: fname,
        resolvedPath,
        pos: Math.max(0, blicksToTicks(tr.mainRef?.blickOffset ?? 0)),
        gainDecibel:
          typeof tr.mixer?.gainDecibel === "number" && Number.isFinite(tr.mixer.gainDecibel)
            ? Number(tr.mixer.gainDecibel.toFixed(2))
            : 0,
        mute: Boolean(tr.mixer?.mute),
        solo: Boolean(tr.mixer?.solo),
      };
      if (typeof tr.mainRef?.audio?.duration === "number") {
        audioItem.durationSec = tr.mainRef.audio.duration;
      }
      audioTracks.push(audioItem);
    }
  }

  const result: ParsedScore = {
    format: "svp",
    filePath: absPath,
    title: path.basename(absPath, path.extname(absPath)),
    bpm,
    timeSigNumer,
    timeSigDenom,
    tracks: vocalTracks,
  };
  if (audioTracks.length > 0) {
    result.audioTracks = audioTracks;
  }
  return result;
}
