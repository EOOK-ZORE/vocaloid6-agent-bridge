import fs from "node:fs/promises";
import path from "node:path";
import type { VprSequence, VprVocalPart } from "../types/vpr.js";
import { TICKS_PER_BEAT, TRACK_TYPE } from "../vpr/constants.js";
import { getPrimaryBpm } from "../vpr/model.js";

/**
 * 纯 TypeScript VPR → 标准 SMF Format 1 MIDI 导出器（含 Tempo、拍号、轨名、UTF-8 歌词事件）。
 * 用于与 Synthesizer V Studio 2 Pro (synthv-agent-bridge) 或 DAW 之间无损曲谱流转。
 */

function encodeVlq(value: number): number[] {
  const safe = Math.max(0, Math.round(value));
  const bytes = [safe & 0x7f];
  let v = safe >> 7;
  while (v > 0) {
    bytes.unshift((v & 0x7f) | 0x80);
    v >>= 7;
  }
  return bytes;
}

function makeChunk(id: string, body: Buffer): Buffer {
  const header = Buffer.alloc(8);
  header.write(id, 0, "ascii");
  header.writeUInt32BE(body.length, 4);
  return Buffer.concat([header, body]);
}

interface RawMidiEvent {
  tick: number;
  order: number;
  bytes: number[];
}

function encodeTrackChunk(events: RawMidiEvent[]): Buffer {
  const sorted = [...events].sort((a, b) => a.tick - b.tick || a.order - b.order);
  const out: number[] = [];
  let prevTick = 0;

  for (const ev of sorted) {
    const delta = Math.max(0, ev.tick - prevTick);
    out.push(...encodeVlq(delta));
    out.push(...ev.bytes);
    prevTick = ev.tick;
  }

  // End of Track meta event
  out.push(0x00, 0xff, 0x2f, 0x00);
  return makeChunk("MTrk", Buffer.from(out));
}

export interface ExportMidiOptions {
  /** 仅导出指定轨道索引数组（省略则导出全部人声轨 type=0/2） */
  trackIndices?: number[];
  /** 是否写入 UTF-8 Meta Lyric 事件（默认 true，供 SynthV / DAW 直接读歌词） */
  includeLyrics?: boolean;
}

export interface ExportMidiResult {
  midiPath: string;
  sizeBytes: number;
  bpm: number;
  exportedTrackCount: number;
  exportedNoteCount: number;
}

export function buildMidiBufferFromSequence(
  sequence: VprSequence,
  options?: ExportMidiOptions,
): { buffer: Buffer; exportedTrackCount: number; exportedNoteCount: number; bpm: number } {
  const includeLyrics = options?.includeLyrics !== false;
  const bpm = getPrimaryBpm(sequence);

  // Track 0: Tempo & Time Signature meta track
  const metaEvents: RawMidiEvent[] = [];
  const tempoEvents = sequence.masterTrack?.tempo?.events ?? [];
  if (tempoEvents.length > 0) {
    for (const te of tempoEvents) {
      const evBpm = te.value > 0 ? te.value / 100 : bpm;
      const usPerBeat = Math.max(1, Math.round(60_000_000 / evBpm));
      metaEvents.push({
        tick: Math.max(0, Math.round(te.pos)),
        order: 0,
        bytes: [
          0xff,
          0x51,
          0x03,
          (usPerBeat >> 16) & 0xff,
          (usPerBeat >> 8) & 0xff,
          usPerBeat & 0xff,
        ],
      });
    }
  } else {
    const usPerBeat = Math.round(60_000_000 / bpm);
    metaEvents.push({
      tick: 0,
      order: 0,
      bytes: [
        0xff,
        0x51,
        0x03,
        (usPerBeat >> 16) & 0xff,
        (usPerBeat >> 8) & 0xff,
        usPerBeat & 0xff,
      ],
    });
  }

  const tsEv = sequence.masterTrack?.timeSig?.events?.[0];
  const numer = tsEv?.numer ?? 4;
  const denom = tsEv?.denom ?? 4;
  const denomPow = Math.max(0, Math.round(Math.log2(denom)));
  metaEvents.push({
    tick: 0,
    order: 1,
    bytes: [0xff, 0x58, 0x04, numer, denomPow, 24, 8],
  });

  const chunks: Buffer[] = [encodeTrackChunk(metaEvents)];

  const selectedIndices = options?.trackIndices
    ? new Set(options.trackIndices)
    : null;

  let exportedTrackCount = 0;
  let exportedNoteCount = 0;

  sequence.tracks.forEach((track, ti) => {
    if (track.type === TRACK_TYPE.AUDIO) return;
    if (selectedIndices && !selectedIndices.has(ti)) return;

    const events: RawMidiEvent[] = [];
    const nameBytes = Array.from(Buffer.from(track.name || `Track ${ti + 1}`, "utf8"));
    events.push({
      tick: 0,
      order: 0,
      bytes: [0xff, 0x03, ...encodeVlq(nameBytes.length), ...nameBytes],
    });

    const channel = exportedTrackCount % 16 === 9 ? (exportedTrackCount + 1) % 16 : exportedTrackCount % 16;

    for (const rawPart of track.parts) {
      const part = rawPart as VprVocalPart;
      const partOffset = part.pos ?? 0;
      for (const note of part.notes ?? []) {
        const startTick = Math.max(0, Math.round(partOffset + note.pos));
        const endTick = Math.max(startTick + 60, Math.round(startTick + note.duration));
        const pitch = Math.max(0, Math.min(127, Math.round(note.number)));
        const vel = Math.max(1, Math.min(127, Math.round(note.velocity ?? 64)));

        if (includeLyrics && note.lyric) {
          const lyrBytes = Array.from(Buffer.from(note.lyric, "utf8"));
          events.push({
            tick: startTick,
            order: 2,
            bytes: [0xff, 0x05, ...encodeVlq(lyrBytes.length), ...lyrBytes],
          });
        }

        // order: NoteOff (1) 先于同 tick NoteOn (3)，避免无缝音符冲突
        events.push({
          tick: startTick,
          order: 3,
          bytes: [0x90 | channel, pitch, vel],
        });
        events.push({
          tick: endTick,
          order: 1,
          bytes: [0x80 | channel, pitch, 0],
        });
        exportedNoteCount++;
      }
    }

    chunks.push(encodeTrackChunk(events));
    exportedTrackCount++;
  });

  const header = Buffer.alloc(6);
  header.writeUInt16BE(1, 0); // Format 1
  header.writeUInt16BE(chunks.length, 2);
  header.writeUInt16BE(TICKS_PER_BEAT, 4);

  return {
    buffer: Buffer.concat([makeChunk("MThd", header), ...chunks]),
    exportedTrackCount,
    exportedNoteCount,
    bpm,
  };
}

export async function exportSequenceToMidiFile(
  sequence: VprSequence,
  midiPath: string,
  options?: ExportMidiOptions,
): Promise<ExportMidiResult> {
  const absPath = path.resolve(midiPath);
  await fs.mkdir(path.dirname(absPath), { recursive: true });
  const { buffer, exportedTrackCount, exportedNoteCount, bpm } = buildMidiBufferFromSequence(
    sequence,
    options,
  );
  await fs.writeFile(absPath, buffer);
  return {
    midiPath: absPath,
    sizeBytes: buffer.byteLength,
    bpm,
    exportedTrackCount,
    exportedNoteCount,
  };
}
