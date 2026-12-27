import fs from "node:fs/promises";
import path from "node:path";
import { BridgeError } from "../types/protocol.js";
import { TICKS_PER_BEAT } from "../vpr/constants.js";
import type { ParsedScore, ParsedScoreNote, ParsedScoreTrack } from "./types.js";

function stripCdata(raw: string): string {
  const m = /^<!\[CDATA\[([\s\S]*?)\]\]>$/.exec(raw.trim());
  return m ? m[1]! : raw.trim();
}

function matchTagContent(xml: string, tag: string): string | null {
  const re = new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)<\\/${tag}>`, "i");
  const m = re.exec(xml);
  return m ? stripCdata(m[1]!) : null;
}

function matchAllBlocks(xml: string, tag: string): string[] {
  const re = new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)<\\/${tag}>`, "gi");
  const blocks: string[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(xml)) !== null) {
    blocks.push(m[1]!);
  }
  return blocks;
}

/**
 * 纯 TypeScript VSQX (VOCALOID3/4 XML) 解析器，无外部依赖。
 */
export async function parseVsqxFile(filePath: string): Promise<ParsedScore> {
  const absPath = path.resolve(filePath);
  const xml = await fs.readFile(absPath, "utf8");
  if (!/<vsq[34]\b/i.test(xml)) {
    throw new BridgeError("PROJECT_PARSE_ERROR", `无效的 VSQX XML 文件: ${absPath}`);
  }

  const master = matchTagContent(xml, "masterTrack") ?? "";
  const seqName =
    matchTagContent(master, "seqName") || path.basename(absPath, path.extname(absPath));
  const resolution = Number.parseInt(matchTagContent(master, "resolution") ?? "480", 10) || 480;
  const tickScale = TICKS_PER_BEAT / resolution;

  // Tempo（VSQX 以 BPM * 100 存储在 <tempo><v>12000</v>）
  const tempoBlock = matchTagContent(master, "tempo") ?? "";
  const tempoVal = Number.parseInt(matchTagContent(tempoBlock, "v") ?? "12000", 10);
  const bpm = Number.isFinite(tempoVal) && tempoVal > 0 ? Number((tempoVal / 100).toFixed(2)) : 120;

  const tsBlock = matchTagContent(master, "timeSig") ?? "";
  const timeSigNumer = Number.parseInt(matchTagContent(tsBlock, "nu") ?? "4", 10) || 4;
  const timeSigDenom = Number.parseInt(matchTagContent(tsBlock, "de") ?? "4", 10) || 4;

  const trackBlocks = matchAllBlocks(xml, "vsTrack");
  const tracks: ParsedScoreTrack[] = [];

  for (let ti = 0; ti < trackBlocks.length; ti++) {
    const tb = trackBlocks[ti]!;
    const name = matchTagContent(tb, "name") || `VSQX Track ${ti + 1}`;
    const partBlocks = matchAllBlocks(tb, "vsPart");
    const notes: ParsedScoreNote[] = [];

    for (const pb of partBlocks) {
      // 取 part 自身的 t（需跳过内部 note 的 t，故直接匹配 part 开头前的第一个 <t>）
      const partOffsetMatch = /^\s*<t>(\d+)<\/t>/i.exec(pb) ?? /<t>(\d+)<\/t>/i.exec(pb);
      const partPos = partOffsetMatch ? Number.parseInt(partOffsetMatch[1]!, 10) : 0;

      const noteBlocks = matchAllBlocks(pb, "note");
      for (const nb of noteBlocks) {
        const tVal = Number.parseInt(matchTagContent(nb, "t") ?? "0", 10);
        const durVal = Number.parseInt(matchTagContent(nb, "dur") ?? "480", 10);
        const pitch = Number.parseInt(matchTagContent(nb, "n") ?? "60", 10);
        const vel = Number.parseInt(matchTagContent(nb, "v") ?? "64", 10);
        const lyric = matchTagContent(nb, "y") ?? "";
        const phoneme = matchTagContent(nb, "p") ?? "";

        const noteObj: ParsedScoreNote = {
          pos: Math.max(0, Math.round((partPos + tVal) * tickScale)),
          duration: Math.max(60, Math.round(durVal * tickScale)),
          pitch: Math.max(0, Math.min(127, pitch)),
          velocity: Math.max(1, Math.min(127, vel)),
        };
        if (lyric) noteObj.lyric = lyric;
        if (phoneme) noteObj.phoneme = phoneme;
        notes.push(noteObj);
      }
    }

    notes.sort((a, b) => a.pos - b.pos || b.pitch - a.pitch);
    tracks.push({
      trackIndex: tracks.length,
      name,
      isDrum: false,
      notes,
    });
  }

  return {
    format: "vsqx",
    filePath: absPath,
    title: seqName,
    bpm,
    timeSigNumer,
    timeSigDenom,
    tracks,
  };
}
