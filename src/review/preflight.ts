import fs from "node:fs/promises";
import path from "node:path";
import { containsKanji, estimateEnglishSyllables } from "../lyrics/japanese.js";
import { CONTROLLER_SPECS } from "../tuning/curves.js";
import type { VoicebankEntry } from "../types/protocol.js";
import type { VprSequence, VprVocalPart } from "../types/vpr.js";
import {
  LANG_ID,
  midiToNoteName,
  TICKS_PER_BEAT,
  tickToBar,
  TRACK_TYPE,
} from "../vpr/constants.js";
import { getPrimaryBpm, validatePhonemeGate } from "../vpr/model.js";

export { analyzeWavBasic, type SilenceSegment, type WavBasicQcReport } from "./audio-qc.js";

export type PreflightSeverity = "error" | "warning" | "info";

export type PreflightCategory =
  | "phoneme_gate"
  | "note_overlap"
  | "short_note"
  | "pitch_range"
  | "g2pa_kanji"
  | "g2pa_english_polysyllable"
  | "voicebank_unregistered"
  | "controller_out_of_range"
  | "multilingual_part_mismatch"
  | "theory_large_leap"
  | "theory_long_breathless_phrase";

export interface PreflightIssue {
  severity: PreflightSeverity;
  category: PreflightCategory;
  trackIndex: number;
  partIndex?: number;
  noteIndex?: number;
  bar?: number;
  message: string;
}

export interface PreflightReport {
  passed: boolean;
  errorCount: number;
  warningCount: number;
  infoCount: number;
  totalNotesChecked: number;
  summaryByCategory: Record<string, number>;
  issues: PreflightIssue[];
}

/**
 * 增强版静态工程体检：
 * 稳定检出 11 类常见工程与乐理缺陷，精准定位到轨道 / Part / 小节 / 音符。
 */
export function runStaticPreflight(
  sequence: VprSequence,
  installedVoicebanks: VoicebankEntry[] = [],
  options?: {
    minPitch?: number;
    maxPitch?: number;
    minNoteMs?: number;
    maxLeapSemitones?: number;
    maxBreathlessSec?: number;
  },
): PreflightReport {
  const issues: PreflightIssue[] = [];
  const minPitch = options?.minPitch ?? 48; // C3
  const maxPitch = options?.maxPitch ?? 84; // C6
  const minNoteMs = options?.minNoteMs ?? 50;
  const maxLeapSemitones = options?.maxLeapSemitones ?? 12;
  const maxBreathlessSec = options?.maxBreathlessSec ?? 12;
  const bpm = getPrimaryBpm(sequence);
  const secPerTick = 60 / (bpm * TICKS_PER_BEAT);
  const timeSigs = sequence.masterTrack?.timeSig?.events ?? [];
  const usableCompIDs = new Set(
    installedVoicebanks.filter((v) => v.usable && v.compID).map((v) => v.compID),
  );

  // 1. phoneme 红线门禁
  for (const v of validatePhonemeGate(sequence)) {
    issues.push({
      severity: "error",
      category: "phoneme_gate",
      trackIndex: v.trackIndex,
      partIndex: v.partIndex,
      noteIndex: v.noteIndex,
      bar: tickToBar(v.pos, timeSigs),
      message: `音符 #${v.noteIndex} (${v.lyric}) ${v.reason}`,
    });
  }

  let totalNotesChecked = 0;

  for (let ti = 0; ti < sequence.tracks.length; ti++) {
    const track = sequence.tracks[ti];
    if (!track || track.type === TRACK_TYPE.AUDIO) continue;

    for (let pi = 0; pi < track.parts.length; pi++) {
      const part = track.parts[pi] as VprVocalPart | undefined;
      if (!part) continue;

      // 2. 声库注册校验
      const compID = part.aiVoice?.compID ?? part.voice?.compID ?? "";
      if (usableCompIDs.size > 0 && compID && !usableCompIDs.has(compID)) {
        issues.push({
          severity: "warning",
          category: "voicebank_unregistered",
          trackIndex: ti,
          partIndex: pi,
          message: `Part #${pi} 引用的声库 compID (${compID}) 未在本机已索引声库中找到，打开 V6 时可能会替换或提示缺声库。`,
        });
      }

      // 3. 自动化控制器越界校验
      for (const ctrl of part.controllers ?? []) {
        const spec = CONTROLLER_SPECS[ctrl.name];
        if (!spec) continue;
        for (const ev of ctrl.events ?? []) {
          if (ev.value < spec.min || ev.value > spec.max) {
            issues.push({
              severity: "warning",
              category: "controller_out_of_range",
              trackIndex: ti,
              partIndex: pi,
              bar: tickToBar((part.pos ?? 0) + ev.pos, timeSigs),
              message: `控制器 ${ctrl.name} 在 tick ${ev.pos} 的值 ${ev.value} 超出合法区间 [${spec.min}, ${spec.max}]。`,
            });
          }
        }
      }

      const declaredAiLangs = new Set(
        (part.aiVoice?.langIDs ?? []).map((item) => item.langID),
      );
      const warnedMissingLangs = new Set<number>();

      const notes = Array.isArray(part.notes) ? part.notes : [];
      const sorted = notes
        .map((n, idx) => ({ note: n, noteIndex: idx }))
        .sort((a, b) => a.note.pos - b.note.pos);

      let phraseStartTick = sorted[0]?.note.pos ?? 0;
      let phraseWarned = false;

      for (let i = 0; i < sorted.length; i++) {
        const { note, noteIndex } = sorted[i]!;
        totalNotesChecked++;
        const absPos = (part.pos ?? 0) + note.pos;
        const bar = tickToBar(absPos, timeSigs);

        // 4. AI 轨 Note 级 langID 与 Part 级 aiVoice.langIDs 一致性校验
        if (
          track.type === TRACK_TYPE.AI &&
          declaredAiLangs.size > 0 &&
          typeof note.langID === "number" &&
          !declaredAiLangs.has(note.langID) &&
          !warnedMissingLangs.has(note.langID)
        ) {
          warnedMissingLangs.add(note.langID);
          issues.push({
            severity: "warning",
            category: "multilingual_part_mismatch",
            trackIndex: ti,
            partIndex: pi,
            noteIndex,
            bar,
            message: `音符 #${noteIndex} 使用了 langID=${note.langID}，但 Part #${pi} 的 aiVoice.langIDs 未声明该语种，可能导致多语种 G2PA 失效。`,
          });
        }

        if (i > 0) {
          const prev = sorted[i - 1]!.note;
          const prevEnd = prev.pos + prev.duration;
          const gapTicks = note.pos - prevEnd;

          // 5. 音符重叠检测
          if (gapTicks < 0) {
            issues.push({
              severity: "warning",
              category: "note_overlap",
              trackIndex: ti,
              partIndex: pi,
              noteIndex,
              bar,
              message: `音符 #${noteIndex} (${note.lyric}) 与前一音符在 tick ${note.pos} 处重叠 ${-gapTicks} ticks。`,
            });
          }

          // 6. 基础乐理提示：紧密衔接的超大音程跳进 (> 12 半音)
          const leap = Math.abs(note.number - prev.number);
          if (leap > maxLeapSemitones && gapTicks < TICKS_PER_BEAT) {
            issues.push({
              severity: "info",
              category: "theory_large_leap",
              trackIndex: ti,
              partIndex: pi,
              noteIndex,
              bar,
              message: `音符 #${noteIndex} (${midiToNoteName(prev.number)} → ${midiToNoteName(note.number)}) 存在 ${leap} 半音超大跳进且无换气间隔，建议检查演唱自然度。`,
            });
          }

          // 7. 基础乐理提示：超长无换气乐句检测（>= 240 ticks 视为换气休止）
          if (gapTicks >= 240) {
            phraseStartTick = note.pos;
            phraseWarned = false;
          } else {
            const phraseSec = (note.pos + note.duration - phraseStartTick) * secPerTick;
            if (phraseSec > maxBreathlessSec && !phraseWarned) {
              phraseWarned = true;
              issues.push({
                severity: "info",
                category: "theory_long_breathless_phrase",
                trackIndex: ti,
                partIndex: pi,
                noteIndex,
                bar,
                message: `连续无换气乐句时长已达 ${phraseSec.toFixed(1)} 秒（> ${maxBreathlessSec} 秒），建议留出换气休止或启用 Breath。`,
              });
            }
          }
        }

        // 8. 极短音符检测
        const durMs = note.duration * secPerTick * 1000;
        if (durMs < minNoteMs) {
          issues.push({
            severity: "warning",
            category: "short_note",
            trackIndex: ti,
            partIndex: pi,
            noteIndex,
            bar,
            message: `音符 #${noteIndex} (${note.lyric}) 过短（约 ${Math.round(durMs)} ms < ${minNoteMs} ms），易导致吞字或辅音丢失。`,
          });
        }

        // 9. 音域越界检测
        if (note.number < minPitch || note.number > maxPitch) {
          issues.push({
            severity: "warning",
            category: "pitch_range",
            trackIndex: ti,
            partIndex: pi,
            noteIndex,
            bar,
            message: `音符 #${noteIndex} (${note.lyric}) 音高 ${midiToNoteName(note.number)} (${note.number}) 超出建议人声音域 [${midiToNoteName(minPitch)}, ${midiToNoteName(maxPitch)}]。`,
          });
        }

        // 10. G2PA 汉字退化检测
        if (!note.isProtected && containsKanji(note.lyric)) {
          issues.push({
            severity: "warning",
            category: "g2pa_kanji",
            trackIndex: ti,
            partIndex: pi,
            noteIndex,
            bar,
            message: `音符 #${noteIndex} 歌词「${note.lyric}」含汉字且未锁定音素，V6 G2PA 将退回默认音 'a'（日文请转假名、中文请转拼音）。`,
          });
        }

        // 11. G2PA 英文多音节词退化检测
        const noteLang = note.langID ?? part.voice?.langID ?? LANG_ID.JAPANESE;
        if (
          !note.isProtected &&
          noteLang === LANG_ID.ENGLISH &&
          /^[A-Za-z']+$/.test(note.lyric.trim()) &&
          estimateEnglishSyllables(note.lyric) > 1
        ) {
          issues.push({
            severity: "warning",
            category: "g2pa_english_polysyllable",
            trackIndex: ti,
            partIndex: pi,
            noteIndex,
            bar,
            message: `音符 #${noteIndex} 英文歌词「${note.lyric}」疑似为多音节词，单音符输入 V6 G2PA 易退化为 'u:'，建议拆分为单音节。`,
          });
        }
      }
    }
  }

  const summaryByCategory: Record<string, number> = {};
  for (const issue of issues) {
    summaryByCategory[issue.category] = (summaryByCategory[issue.category] ?? 0) + 1;
  }

  const errorCount = issues.filter((i) => i.severity === "error").length;
  const warningCount = issues.filter((i) => i.severity === "warning").length;
  const infoCount = issues.filter((i) => i.severity === "info").length;

  return {
    passed: errorCount === 0,
    errorCount,
    warningCount,
    infoCount,
    totalNotesChecked,
    summaryByCategory,
    issues,
  };
}

export async function listWatchDirWavs(
  watchDir: string,
): Promise<Array<{ path: string; mtimeMs: number; sizeBytes: number }>> {
  try {
    const entries = await fs.readdir(watchDir, { withFileTypes: true });
    const wavs: Array<{ path: string; mtimeMs: number; sizeBytes: number }> = [];
    for (const ent of entries) {
      if (!ent.isFile() || !ent.name.toLowerCase().endsWith(".wav")) continue;
      const full = path.join(watchDir, ent.name);
      const st = await fs.stat(full);
      wavs.push({ path: full, mtimeMs: st.mtimeMs, sizeBytes: st.size });
    }
    return wavs.sort((a, b) => b.mtimeMs - a.mtimeMs);
  } catch {
    return [];
  }
}
