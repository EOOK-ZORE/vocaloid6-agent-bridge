import fs from "node:fs/promises";
import path from "node:path";
import { BridgeError } from "../types/protocol.js";
import { TICKS_PER_BEAT } from "../vpr/constants.js";
import type { ParsedScore, ParsedScoreNote, ParsedScoreTrack } from "./types.js";

function readVarLen(buf: Buffer, offset: number): { value: number; nextOffset: number } {
  let value = 0;
  let pos = offset;
  for (let i = 0; i < 4; i++) {
    if (pos >= buf.length) {
      throw new BridgeError("PROJECT_PARSE_ERROR", "MIDI VLQ 读取越界");
    }
    const byte = buf[pos++]!;
    value = (value << 7) | (byte & 0x7f);
    if ((byte & 0x80) === 0) {
      return { value, nextOffset: pos };
    }
  }
  return { value, nextOffset: pos };
}

/**
 * 纯 TypeScript Standard MIDI File (Format 0/1) 解析器，无外部依赖。
 */
export async function parseMidiFile(filePath: string): Promise<ParsedScore> {
  const absPath = path.resolve(filePath);
  const buf = await fs.readFile(absPath);

  if (buf.length < 14 || buf.toString("ascii", 0, 4) !== "MThd") {
    throw new BridgeError("PROJECT_PARSE_ERROR", `无效的 MIDI 文件头: ${absPath}`);
  }

  const headerLen = buf.readUInt32BE(4);
  const trackCount = buf.readUInt16BE(10);
  const division = buf.readUInt16BE(12);
  if (division & 0x8000) {
    throw new BridgeError("PROJECT_PARSE_ERROR", "暂不支持 SMPTE 时间码格式的 MIDI 文件");
  }
  const tpq = division > 0 ? division : TICKS_PER_BEAT;
  const tickScale = TICKS_PER_BEAT / tpq;

  let offset = 8 + headerLen;
  let bpm = 120;
  let bpmFound = false;
  let timeSigNumer = 4;
  let timeSigDenom = 4;
  let timeSigFound = false;

  const tracks: ParsedScoreTrack[] = [];

  for (let t = 0; t < trackCount && offset + 8 <= buf.length; t++) {
    const chunkId = buf.toString("ascii", offset, offset + 4);
    const chunkLen = buf.readUInt32BE(offset + 4);
    const trackStart = offset + 8;
    const trackEnd = Math.min(buf.length, trackStart + chunkLen);
    offset = trackEnd;

    if (chunkId !== "MTrk") continue;

    let pos = trackStart;
    let absTick = 0;
    let runningStatus = 0;
    let trackName = `MIDI Track ${t + 1}`;
    let drumNotes = 0;
    let nonDrumNotes = 0;

    // key: `${channel}:${pitch}` -> active note stack
    const active = new Map<string, Array<{ startTick: number; velocity: number }>>();
    const lyricsAtTick = new Map<number, string>();
    const notes: ParsedScoreNote[] = [];

    while (pos < trackEnd) {
      const vlq = readVarLen(buf, pos);
      absTick += vlq.value;
      pos = vlq.nextOffset;
      if (pos >= trackEnd) break;

      let status = buf[pos]!;
      if (status < 0x80) {
        status = runningStatus;
      } else {
        pos++;
        if (status < 0xf0) {
          runningStatus = status;
        }
      }

      if (status === 0xff) {
        // Meta event
        if (pos >= trackEnd) break;
        const metaType = buf[pos++]!;
        const lenVlq = readVarLen(buf, pos);
        pos = lenVlq.nextOffset;
        const dataEnd = Math.min(trackEnd, pos + lenVlq.value);
        const data = buf.subarray(pos, dataEnd);
        pos = dataEnd;

        if (metaType === 0x03 && data.length > 0) {
          trackName = data.toString("utf8").replace(/\0/g, "").trim() || trackName;
        } else if (metaType === 0x05 && data.length > 0) {
          const lyr = data.toString("utf8").replace(/\0/g, "").trim();
          if (lyr) lyricsAtTick.set(absTick, lyr);
        } else if (metaType === 0x51 && data.length === 3 && !bpmFound) {
          const usPerBeat = (data[0]! << 16) | (data[1]! << 8) | data[2]!;
          if (usPerBeat > 0) {
            bpm = Number((60_000_000 / usPerBeat).toFixed(2));
            bpmFound = true;
          }
        } else if (metaType === 0x58 && data.length >= 2 && !timeSigFound) {
          timeSigNumer = data[0]!;
          timeSigDenom = Math.pow(2, data[1]!);
          timeSigFound = true;
        }
      } else if (status === 0xf0 || status === 0xf7) {
        // SysEx
        const lenVlq = readVarLen(buf, pos);
        pos = Math.min(trackEnd, lenVlq.nextOffset + lenVlq.value);
      } else {
        const type = status & 0xf0;
        const ch = status & 0x0f;

        if (type === 0x80 || type === 0x90) {
          if (pos + 2 > trackEnd) break;
          const pitch = buf[pos++]!;
          const vel = buf[pos++]!;
          const key = `${ch}:${pitch}`;

          if (type === 0x90 && vel > 0) {
            if (ch === 9) drumNotes++;
            else nonDrumNotes++;
            const stack = active.get(key) ?? [];
            stack.push({ startTick: absTick, velocity: vel });
            active.set(key, stack);
          } else {
            const stack = active.get(key);
            const open = stack?.shift();
            if (open) {
              const startScaled = Math.round(open.startTick * tickScale);
              const durScaled = Math.max(60, Math.round((absTick - open.startTick) * tickScale));
              const lyr = lyricsAtTick.get(open.startTick);
              const noteObj: ParsedScoreNote = {
                pos: startScaled,
                duration: durScaled,
                pitch,
                velocity: open.velocity,
              };
              if (lyr) noteObj.lyric = lyr;
              notes.push(noteObj);
            }
          }
        } else if (type === 0xa0 || type === 0xb0 || type === 0xe0) {
          pos += 2;
        } else if (type === 0xc0 || type === 0xd0) {
          pos += 1;
        } else {
          break;
        }
      }
    }

    if (notes.length > 0) {
      notes.sort((a, b) => a.pos - b.pos || b.pitch - a.pitch);
      tracks.push({
        trackIndex: tracks.length,
        name: trackName,
        isDrum: drumNotes > 0 && nonDrumNotes === 0,
        notes,
      });
    }
  }

  return {
    format: "midi",
    filePath: absPath,
    title: path.basename(absPath, path.extname(absPath)),
    bpm,
    timeSigNumer,
    timeSigDenom,
    tracks,
  };
}
