import fs from "node:fs/promises";
import path from "node:path";
import { CONTROLLER_SPECS } from "../tuning/curves.js";
import type { VoicebankEntry } from "../types/protocol.js";
import type { VprSequence, VprVocalPart } from "../types/vpr.js";
import {
  getBarDurationTicks,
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
  | "theory_long_breathless_phrase"
  | "ja_pronunciation_particle"
  | "ja_pronunciation_long_vowel";

export interface PreflightIssue {
  severity: PreflightSeverity;
  category: PreflightCategory;
  trackIndex: number;
  partIndex?: number;
  noteIndex?: number;
  bar?: number;
  message: string;
}

export interface PreflightVoicebankRangeInfo {
  voiceName: string;
  minPitch: number;
  maxPitch: number;
  rangeLabel: string;
  source: "explicit" | "user_cache" | "voicebank_profile" | "default";
}

export interface PreflightReport {
  passed: boolean;
  errorCount: number;
  warningCount: number;
  infoCount: number;
  totalNotesChecked: number;
  summaryByCategory: Record<string, number>;
  voicebankRangesUsed: Record<string, PreflightVoicebankRangeInfo>;
  issues: PreflightIssue[];
}

const KANJI_RE = /[\u4E00-\u9FFF\u3400-\u4DBF]/;

function containsKanji(text: string): boolean {
  return KANJI_RE.test(text);
}

/** 粗略估算英文单词音节数，用于检出单音符多音节英文词退化为 'u:' 的风险。 */
function estimateEnglishSyllables(word: string): number {
  const cleaned = word.toLowerCase().replace(/[^a-z]/g, "");
  if (cleaned.length <= 3) return cleaned.length > 0 ? 1 : 0;
  const trimmed = cleaned.replace(/(?:[^laeiouy]es|ed|[^laeiouy]e)$/, "").replace(/^y/, "");
  const matches = trimmed.match(/[aeiouy]+/g);
  return Math.max(1, matches ? matches.length : 1);
}

const JA_O_ROW_SINGLE_CHARS = new Set([
  "お", "こ", "ご", "そ", "ぞ", "と", "ど", "の", "ほ", "ぼ", "ぽ", "も", "よ", "ろ", "を", "ぉ",
  "オ", "コ", "ゴ", "ソ", "ゾ", "ト", "ド", "ノ", "ホ", "ボ", "ポ", "モ", "ヨ", "ロ", "ヲ", "ォ",
]);

const JA_O_ROW_SMALL_ENDINGS = new Set(["ょ", "ぉ", "ョ", "ォ"]);

/**
 * 判断日文假名音节是否以オ段（o 元音）结尾（涵盖单字オ段、浊音/半浊音及 しょ/きょう/ふぉ 等拗音）。
 */
export function isJapaneseORowKana(lyric: string): boolean {
  const s = lyric.trim();
  if (!s) return false;
  const last = s[s.length - 1]!;
  return JA_O_ROW_SINGLE_CHARS.has(last) || JA_O_ROW_SMALL_ENDINGS.has(last);
}

/**
 * 增强版静态工程体检：
 * 稳定检出 13 类常见工程、分声库音域、乐理与日语歌唱发音缺陷，精准定位到轨道 / Part / 小节 / 音符。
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
    enableJaPronunciationHints?: boolean;
  },
): PreflightReport {
  const issues: PreflightIssue[] = [];
  const defaultMinPitch = 48; // C3
  const defaultMaxPitch = 84; // C6
  const explicitMinPitch = options?.minPitch;
  const explicitMaxPitch = options?.maxPitch;
  const minNoteMs = options?.minNoteMs ?? 50;
  const maxLeapSemitones = options?.maxLeapSemitones ?? 12;
  const maxBreathlessSec = options?.maxBreathlessSec ?? 12;
  const enableJaHints = options?.enableJaPronunciationHints !== false;

  const bpm = getPrimaryBpm(sequence);
  const secPerTick = 60 / (bpm * TICKS_PER_BEAT);
  const timeSigs = sequence.masterTrack?.timeSig?.events ?? [];
  const primaryBarTicks = getBarDurationTicks(timeSigs[0]?.numer ?? 4, timeSigs[0]?.denom ?? 4);

  const usableCompIDs = new Set(
    installedVoicebanks.filter((v) => v.usable && v.compID).map((v) => v.compID),
  );
  const voicebankByCompID = new Map<string, VoicebankEntry>();
  for (const vb of installedVoicebanks) {
    if (vb.compID) {
      voicebankByCompID.set(vb.compID, vb);
    }
  }
  const declaredVoiceNames = new Map<string, string>();
  for (const v of sequence.voices ?? []) {
    if (v.compID) {
      declaredVoiceNames.set(v.compID, v.name || v.compID);
    }
  }

  const voicebankRangesUsed: Record<string, PreflightVoicebankRangeInfo> = {};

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

      // 2. 声库注册校验 + 分声库舒适音域解析
      const compID = part.aiVoice?.compID ?? part.voice?.compID ?? "";
      const matchedVoicebank = compID ? voicebankByCompID.get(compID) : undefined;
      const voiceLabel =
        matchedVoicebank?.name ||
        (compID ? declaredVoiceNames.get(compID) || compID : "default");

      let partMinPitch = defaultMinPitch;
      let partMaxPitch = defaultMaxPitch;
      let rangeSource: PreflightVoicebankRangeInfo["source"] = "default";

      if (matchedVoicebank?.comfortRange) {
        partMinPitch = matchedVoicebank.comfortRange.minPitch;
        partMaxPitch = matchedVoicebank.comfortRange.maxPitch;
        rangeSource =
          matchedVoicebank.comfortRange.source === "voicebank_profile"
            ? "voicebank_profile"
            : "user_cache";
      }
      if (explicitMinPitch !== undefined) {
        partMinPitch = explicitMinPitch;
        rangeSource = "explicit";
      }
      if (explicitMaxPitch !== undefined) {
        partMaxPitch = explicitMaxPitch;
        rangeSource = "explicit";
      }

      const rangeKey = compID || "_default";
      if (!voicebankRangesUsed[rangeKey]) {
        voicebankRangesUsed[rangeKey] = {
          voiceName: voiceLabel,
          minPitch: partMinPitch,
          maxPitch: partMaxPitch,
          rangeLabel: `${midiToNoteName(partMinPitch)}..${midiToNoteName(partMaxPitch)}`,
          source: rangeSource,
        };
      }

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
        const noteLang = note.langID ?? part.voice?.langID ?? LANG_ID.JAPANESE;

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

        let prevNote: (typeof sorted)[number]["note"] | undefined;
        let gapTicks = Number.POSITIVE_INFINITY;

        if (i > 0) {
          prevNote = sorted[i - 1]!.note;
          const prevEnd = prevNote.pos + prevNote.duration;
          gapTicks = note.pos - prevEnd;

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
          const leap = Math.abs(note.number - prevNote.number);
          if (leap > maxLeapSemitones && gapTicks < TICKS_PER_BEAT) {
            issues.push({
              severity: "info",
              category: "theory_large_leap",
              trackIndex: ti,
              partIndex: pi,
              noteIndex,
              bar,
              message: `音符 #${noteIndex} (${midiToNoteName(prevNote.number)} → ${midiToNoteName(note.number)}) 存在 ${leap} 半音超大跳进且无换气间隔，建议检查演唱自然度。`,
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

        // 9. 分声库 / 全局建议音域越界检测
        if (note.number < partMinPitch || note.number > partMaxPitch) {
          const rangeDesc =
            rangeSource === "user_cache" || rangeSource === "voicebank_profile"
              ? `声库 ${voiceLabel} 建议舒适音域 [${midiToNoteName(partMinPitch)}, ${midiToNoteName(partMaxPitch)}]`
              : `建议人声音域 [${midiToNoteName(partMinPitch)}, ${midiToNoteName(partMaxPitch)}]`;
          issues.push({
            severity: "warning",
            category: "pitch_range",
            trackIndex: ti,
            partIndex: pi,
            noteIndex,
            bar,
            message: `音符 #${noteIndex} (${note.lyric}) 音高 ${midiToNoteName(note.number)} (${note.number}) 超出${rangeDesc}。`,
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

        // 12 & 13. 日语歌唱高频发音软提示（info 级，仅对未手动锁定 isProtected=true 的日语音符提示）
        if (enableJaHints && !note.isProtected && noteLang === LANG_ID.JAPANESE && prevNote) {
          const trimmedLyric = note.lyric.trim();
          const prevLang = prevNote.langID ?? part.voice?.langID ?? LANG_ID.JAPANESE;

          // 12. 助词 は / へ 排查建议（助词不会出现在乐句绝对开头）
          if ((trimmedLyric === "は" || trimmedLyric === "へ") && gapTicks < primaryBarTicks * 2) {
            if (trimmedLyric === "は") {
              issues.push({
                severity: "info",
                category: "ja_pronunciation_particle",
                trackIndex: ti,
                partIndex: pi,
                noteIndex,
                bar,
                message: `音符 #${noteIndex} 歌词「は」未锁定音素，V6 G2PA 默认发 'h a'；若作日语助词使用，建议锁定 phoneme="w a" (isProtected=true) 或改写为「わ」。`,
              });
            } else {
              issues.push({
                severity: "info",
                category: "ja_pronunciation_particle",
                trackIndex: ti,
                partIndex: pi,
                noteIndex,
                bar,
                message: `音符 #${noteIndex} 歌词「へ」未锁定音素，V6 G2PA 默认发 'h e'；若作日语方向助词使用，建议锁定 phoneme="e" (isProtected=true) 或改写为「え」。`,
              });
            }
          }

          // 13. オ段假名紧接 う/ウ 的长音尾母音排查建议（如 しょう / ような / そう / とう）
          if (
            (trimmedLyric === "う" || trimmedLyric === "ウ") &&
            prevLang === LANG_ID.JAPANESE &&
            gapTicks < TICKS_PER_BEAT &&
            isJapaneseORowKana(prevNote.lyric)
          ) {
            issues.push({
              severity: "info",
              category: "ja_pronunciation_long_vowel",
              trackIndex: ti,
              partIndex: pi,
              noteIndex,
              bar,
              message: `音符 #${noteIndex}（「${prevNote.lyric.trim()}${trimmedLyric}」的「${trimmedLyric}」）紧接オ段假名且未锁定音素，V6 G2PA 默认发 'M' (u)；若属オ段长音（如 しょう/ような），建议改写为延音 "-" 或锁定 phoneme="o" (isProtected=true)。`,
            });
          }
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
    voicebankRangesUsed,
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
