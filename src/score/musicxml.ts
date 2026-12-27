import fs from "node:fs/promises";
import path from "node:path";
import JSZip from "jszip";
import { BridgeError } from "../types/protocol.js";
import { TICKS_PER_BEAT } from "../vpr/constants.js";
import type { ParsedScore, ParsedScoreNote, ParsedScoreTrack } from "./types.js";

const STEP_TO_SEMITONE: Record<string, number> = {
  C: 0,
  D: 2,
  E: 4,
  F: 5,
  G: 7,
  A: 9,
  B: 11,
};

function decodeXmlEntities(s: string): string {
  return s
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'");
}

function getTagText(xml: string, tag: string): string | null {
  const m = new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)<\\/${tag}>`, "i").exec(xml);
  return m ? decodeXmlEntities(m[1]!.trim()) : null;
}

async function loadMusicXmlText(absPath: string): Promise<string> {
  const ext = path.extname(absPath).toLowerCase();
  if (ext === ".mxl") {
    const raw = await fs.readFile(absPath);
    const zip = await JSZip.loadAsync(raw);
    const containerEntry = zip.file("META-INF/container.xml");
    if (containerEntry) {
      const containerXml = await containerEntry.async("string");
      const rootfileMatch = /full-path="([^"]+)"/i.exec(containerXml);
      if (rootfileMatch && rootfileMatch[1]) {
        const target = zip.file(rootfileMatch[1]);
        if (target) {
          return target.async("string");
        }
      }
    }
    const fallback = Object.values(zip.files).find(
      (f) => !f.dir && (f.name.endsWith(".musicxml") || f.name.endsWith(".xml")) && !f.name.startsWith("META-INF/"),
    );
    if (!fallback) {
      throw new BridgeError("PROJECT_PARSE_ERROR", `压缩 .mxl 文件中未找到主 MusicXML 内容: ${absPath}`);
    }
    return fallback.async("string");
  }
  return fs.readFile(absPath, "utf8");
}

/**
 * 纯 TypeScript MusicXML (.musicxml / .xml / .mxl) 解析器。
 * 支持 part-list 名称、divisions 换算、拍号、tempo、tie 延音合并、chord 标记、lyric 文本与 backup/forward。
 */
export async function parseMusicXmlFile(filePath: string): Promise<ParsedScore> {
  const absPath = path.resolve(filePath);
  const xml = await loadMusicXmlText(absPath);

  if (!/<score-partwise\b/i.test(xml)) {
    throw new BridgeError(
      "PROJECT_PARSE_ERROR",
      `当前仅支持标准 score-partwise MusicXML 文件: ${absPath}`,
    );
  }

  const title =
    getTagText(xml, "work-title") ||
    getTagText(xml, "movement-title") ||
    path.basename(absPath, path.extname(absPath));

  // 读取 part-list 中各 part ID 对应的名称
  const partNames = new Map<string, string>();
  const scorePartRe = /<score-part\b[^>]*id="([^"]+)"[^>]*>([\s\S]*?)<\/score-part>/gi;
  let spm: RegExpExecArray | null;
  while ((spm = scorePartRe.exec(xml)) !== null) {
    const id = spm[1]!;
    const name = getTagText(spm[2]!, "part-name") || id;
    partNames.set(id, name);
  }

  let bpm = 120;
  let bpmFound = false;
  let timeSigNumer = 4;
  let timeSigDenom = 4;
  let timeSigFound = false;

  const tracks: ParsedScoreTrack[] = [];
  const partRe = /<part\b[^>]*id="([^"]+)"[^>]*>([\s\S]*?)<\/part>/gi;
  let pm: RegExpExecArray | null;

  while ((pm = partRe.exec(xml)) !== null) {
    const partId = pm[1]!;
    const partXml = pm[2]!;
    const partName = partNames.get(partId) || partId;

    let divisions = 1;
    let cursorTicks = 0;
    let lastNoteStartTick = 0;
    const notes: ParsedScoreNote[] = [];
    // 用于合并跨小节/同音高 tie 延音：key = pitch -> note
    const tiedNotes = new Map<number, ParsedScoreNote>();

    const measureRe = /<measure\b[^>]*>([\s\S]*?)<\/measure>/gi;
    let mm: RegExpExecArray | null;
    while ((mm = measureRe.exec(partXml)) !== null) {
      const mXml = mm[1]!;

      // 按文档顺序扫描 attributes / direction(sound) / note / backup / forward
      const tokenRe =
        /<(attributes|sound|note|backup|forward)\b([^>]*?)(?:\/>|>([\s\S]*?)<\/\1>)/gi;
      let tm: RegExpExecArray | null;

      while ((tm = tokenRe.exec(mXml)) !== null) {
        const tag = tm[1]!.toLowerCase();
        const attrs = tm[2] ?? "";
        const body = tm[3] ?? "";

        if (tag === "attributes") {
          const divStr = getTagText(body, "divisions");
          if (divStr) {
            const parsed = Number.parseFloat(divStr);
            if (Number.isFinite(parsed) && parsed > 0) divisions = parsed;
          }
          const beatsStr = getTagText(body, "beats");
          const beatTypeStr = getTagText(body, "beat-type");
          if (beatsStr && beatTypeStr && !timeSigFound) {
            const nu = Number.parseInt(beatsStr, 10);
            const de = Number.parseInt(beatTypeStr, 10);
            if (nu > 0 && de > 0) {
              timeSigNumer = nu;
              timeSigDenom = de;
              timeSigFound = true;
            }
          }
        } else if (tag === "sound") {
          const tempoMatch = /tempo="([^"]+)"/i.exec(attrs);
          if (tempoMatch && !bpmFound) {
            const val = Number.parseFloat(tempoMatch[1]!);
            if (Number.isFinite(val) && val > 20 && val < 300) {
              bpm = Number(val.toFixed(2));
              bpmFound = true;
            }
          }
        } else if (tag === "backup") {
          const durStr = getTagText(body, "duration");
          const d = durStr ? Number.parseFloat(durStr) : 0;
          cursorTicks = Math.max(0, cursorTicks - Math.round((d / divisions) * TICKS_PER_BEAT));
        } else if (tag === "forward") {
          const durStr = getTagText(body, "duration");
          const d = durStr ? Number.parseFloat(durStr) : 0;
          cursorTicks += Math.round((d / divisions) * TICKS_PER_BEAT);
        } else if (tag === "note") {
          const isGrace = /<grace\b/i.test(body);
          if (isGrace) continue;

          const durStr = getTagText(body, "duration");
          const durTicks = Math.max(
            0,
            Math.round(((durStr ? Number.parseFloat(durStr) : 0) / divisions) * TICKS_PER_BEAT),
          );
          const isRest = /<rest\b/i.test(body);
          const isChord = /<chord\b/i.test(body);
          const notePos = isChord ? lastNoteStartTick : cursorTicks;

          if (!isChord) {
            lastNoteStartTick = cursorTicks;
            cursorTicks += durTicks;
          }

          if (isRest || durTicks <= 0) continue;

          const pitchXml = getTagText(body, "pitch");
          if (!pitchXml) continue;

          const step = (getTagText(body, "step") ?? "C").toUpperCase();
          const alter = Number.parseInt(getTagText(body, "alter") ?? "0", 10) || 0;
          const octave = Number.parseInt(getTagText(body, "octave") ?? "4", 10);
          const semitone = STEP_TO_SEMITONE[step] ?? 0;
          const midi = Math.max(0, Math.min(127, (octave + 1) * 12 + semitone + alter));

          const hasTieStart = /<tie\b[^>]*type="start"/i.test(body);
          const hasTieStop = /<tie\b[^>]*type="stop"/i.test(body);

          if (hasTieStop && tiedNotes.has(midi)) {
            const existing = tiedNotes.get(midi)!;
            existing.duration += durTicks;
            if (!hasTieStart) {
              tiedNotes.delete(midi);
            }
            continue;
          }

          const lyricText = getTagText(body, "text") ?? "";
          const noteObj: ParsedScoreNote = {
            pos: notePos,
            duration: Math.max(60, durTicks),
            pitch: midi,
            velocity: 72,
          };
          if (lyricText) noteObj.lyric = lyricText;
          notes.push(noteObj);

          if (hasTieStart) {
            tiedNotes.set(midi, noteObj);
          }
        }
      }
    }

    if (notes.length > 0) {
      notes.sort((a, b) => a.pos - b.pos || b.pitch - a.pitch);
      tracks.push({
        trackIndex: tracks.length,
        name: partName,
        isDrum: false,
        notes,
      });
    }
  }

  return {
    format: "musicxml",
    filePath: absPath,
    title,
    bpm,
    timeSigNumer,
    timeSigDenom,
    tracks,
  };
}
