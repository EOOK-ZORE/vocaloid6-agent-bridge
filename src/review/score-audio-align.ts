import { BridgeError } from "../types/protocol.js";
import type { VprSequence, VprVocalPart } from "../types/vpr.js";
import { midiToNoteName, TICKS_PER_BEAT, tickToBar, TRACK_TYPE } from "../vpr/constants.js";
import { decodeWavPcm } from "./audio-qc.js";

/**
 * Phase 4 “乐谱—音频”深度对齐质检引擎（纯 TypeScript YIN F0 + 包络起止检测）。
 *
 * 设计要点：
 * - 面向纯干声 WAV，采用经典 YIN (CMNDF + 抛物线插值) 估计每 10ms 帧基频 F0；
 * - 仅取音符中段 [20%, 80%] 有效有声帧的中位数计算中心音高偏差（cent），配合 IQR 四分位距区分
 *   “持续偏音”与“自然颤音/滑音”，客观呈现置信区间，不强行吸附到乐谱音高；
 * - 结合局部 RMS 包络检测起止时值偏差（ms），精准识别跑调 (sharp/flat)、抢拍/拖拍 (rushed/dragged) 与漏唱 (missing)。
 */

function midiToHz(midi: number, a4Hz: number = 440): number {
  return a4Hz * Math.pow(2, (midi - 69) / 12);
}

/** 根据 masterTrack.tempo.events 分段积分将 tick 精确换算为秒 */
export function tickToSeconds(tick: number, sequence: VprSequence): number {
  const safeTick = Math.max(0, tick);
  const events = [...(sequence.masterTrack?.tempo?.events ?? [])].sort((a, b) => a.pos - b.pos);
  if (events.length === 0) {
    const globalVal = sequence.masterTrack?.tempo?.global?.value ?? 12000;
    const bpm = globalVal > 0 ? globalVal / 100 : 120;
    return (safeTick / TICKS_PER_BEAT) * (60 / bpm);
  }

  let accSec = 0;
  let prevTick = 0;
  let currentBpm = (events[0]!.value > 0 ? events[0]!.value : 12000) / 100;

  for (const ev of events) {
    if (ev.pos >= safeTick) break;
    if (ev.pos > prevTick) {
      accSec += ((ev.pos - prevTick) / TICKS_PER_BEAT) * (60 / currentBpm);
      prevTick = ev.pos;
    }
    if (ev.value > 0) currentBpm = ev.value / 100;
  }

  if (safeTick > prevTick) {
    accSec += ((safeTick - prevTick) / TICKS_PER_BEAT) * (60 / currentBpm);
  }
  return accSec;
}

/**
 * 标准 YIN 单帧 F0 基频估计（支持 70 Hz – 1100 Hz 全人声范围）。
 */
export function estimateYinF0(
  mono: Float64Array,
  startSample: number,
  windowSize: number,
  sampleRate: number,
  minHz: number = 70,
  maxHz: number = 1100,
  yinThreshold: number = 0.18,
): { f0Hz: number | null; confidence: number; rms: number } {
  if (startSample < 0 || startSample + windowSize > mono.length) {
    return { f0Hz: null, confidence: 0, rms: 0 };
  }

  const half = Math.floor(windowSize / 2);
  let sumSq = 0;
  for (let i = 0; i < windowSize; i++) {
    const v = mono[startSample + i]!;
    sumSq += v * v;
  }
  const rms = Math.sqrt(sumSq / windowSize);
  if (rms < 0.005) {
    return { f0Hz: null, confidence: 0, rms };
  }

  const minTau = Math.max(2, Math.floor(sampleRate / maxHz));
  const maxTau = Math.min(half - 2, Math.ceil(sampleRate / minHz));
  if (maxTau <= minTau) {
    return { f0Hz: null, confidence: 0, rms };
  }

  const diff = new Float64Array(maxTau + 1);
  for (let tau = 1; tau <= maxTau; tau++) {
    let acc = 0;
    for (let j = 0; j < half; j++) {
      const d = mono[startSample + j]! - mono[startSample + j + tau]!;
      acc += d * d;
    }
    diff[tau] = acc;
  }

  const cmndf = new Float64Array(maxTau + 1);
  cmndf[0] = 1;
  let runningSum = 0;
  for (let tau = 1; tau <= maxTau; tau++) {
    runningSum += diff[tau]!;
    cmndf[tau] = runningSum > 0 ? (diff[tau]! * tau) / runningSum : 1;
  }

  // 找首个低于阈值的局部极小值，若无则取全局最小值
  let bestTau = -1;
  for (let tau = minTau; tau <= maxTau; tau++) {
    if (cmndf[tau]! < yinThreshold) {
      while (tau + 1 <= maxTau && cmndf[tau + 1]! < cmndf[tau]!) {
        tau++;
      }
      bestTau = tau;
      break;
    }
  }

  if (bestTau === -1) {
    let minVal = 1;
    for (let tau = minTau; tau <= maxTau; tau++) {
      if (cmndf[tau]! < minVal) {
        minVal = cmndf[tau]!;
        bestTau = tau;
      }
    }
    if (bestTau === -1 || minVal > 0.35) {
      return { f0Hz: null, confidence: Number((1 - minVal).toFixed(3)), rms };
    }
  }

  // 抛物线插值提高亚样本频率精度（< 1 cent）
  let refinedTau = bestTau;
  if (bestTau > minTau && bestTau < maxTau) {
    const s0 = cmndf[bestTau - 1]!;
    const s1 = cmndf[bestTau]!;
    const s2 = cmndf[bestTau + 1]!;
    const denom = 2 * (2 * s1 - s2 - s0);
    if (Math.abs(denom) > 1e-12) {
      refinedTau = bestTau + (s2 - s0) / denom;
    }
  }

  const f0Hz = refinedTau > 0 ? sampleRate / refinedTau : null;
  const confidence = Math.max(0, Math.min(1, 1 - cmndf[bestTau]!));
  return {
    f0Hz: f0Hz !== null && f0Hz >= minHz && f0Hz <= maxHz ? f0Hz : null,
    confidence: Number(confidence.toFixed(3)),
    rms,
  };
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = (sorted.length - 1) * p;
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return sorted[lo]!;
  return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (idx - lo);
}

export type NoteAlignmentFlag = "ok" | "missing" | "sharp" | "flat" | "rushed" | "dragged" | "vibrato_wide";

export interface NoteAlignmentMetric {
  partIndex?: number;
  partName?: string;
  noteIndex: number;
  bar: number;
  lyric: string;
  targetMidi: number;
  targetNoteName: string;
  expectedStartSec: number;
  expectedEndSec: number;
  actualOnsetSec: number | null;
  actualOffsetSec: number | null;
  /** 正值=拖拍(晚唱)，负值=抢拍(早唱) */
  onsetDeviationMs: number | null;
  offsetDeviationMs: number | null;
  /** 中位数中心音高偏差（cent），正值=偏高，负值=偏低 */
  pitchDeviationCents: number | null;
  /** [P25, P75] 音分置信区间，用于区分持续偏音与颤音/滑音 */
  pitchCentsIQR: [number, number] | null;
  voicedFrameRatio: number;
  flags: NoteAlignmentFlag[];
}

export interface PhraseAlignmentSummary {
  phraseIndex: number;
  barStart: number;
  barEnd: number;
  noteCount: number;
  missingCount: number;
  outOfTuneCount: number;
  timingIssueCount: number;
  meanAbsPitchDeviationCents: number | null;
  meanAbsOnsetDeviationMs: number | null;
}

export interface ScoreAudioAlignmentReport {
  wavPath: string;
  trackIndex: number;
  partIndex: number | "all";
  partsAnalyzed: number[];
  sampleRate: number;
  audioDurationSec: number;
  audioOffsetSec: number;
  thresholds: {
    pitchToleranceCents: number;
    timingToleranceMs: number;
    searchWindowMs: number;
  };
  summary: {
    totalNotes: number;
    matchedNotes: number;
    missingNotes: number;
    sharpNotes: number;
    flatNotes: number;
    rushedNotes: number;
    draggedNotes: number;
    meanAbsPitchDeviationCents: number | null;
    meanAbsOnsetDeviationMs: number | null;
  };
  phrases: PhraseAlignmentSummary[];
  notes: NoteAlignmentMetric[];
}

export interface ScoreAudioAlignOptions {
  trackIndex?: number;
  /** 目标 Part 索引（传入 "all" 或多 Part 轨缺省时，自动跨全轨所有 Part 对齐整曲干声） */
  partIndex?: number | "all";
  /** 音频整体时间偏移补偿（秒，默认 0） */
  audioOffsetSec?: number;
  /** 跑调判定阈值（音分，默认 25 cent） */
  pitchToleranceCents?: number;
  /** 抢拍/拖拍判定阈值（毫秒，默认 60 ms） */
  timingToleranceMs?: number;
  /** 起止时间局部搜索窗口（毫秒，默认 220 ms） */
  searchWindowMs?: number;
  /** 若仅返回异常音符可设 onlyIssues=true 以压缩上下文 */
  onlyIssues?: boolean;
}

/**
 * 执行“乐谱—音频”逐音符 F0 音高偏差与起止时值偏差分析。
 */
export async function analyzeScoreAudioAlignment(
  sequence: VprSequence,
  wavPath: string,
  options?: ScoreAudioAlignOptions,
): Promise<ScoreAudioAlignmentReport> {
  const trackIndex = options?.trackIndex ?? 0;
  const track = sequence.tracks[trackIndex];
  if (!track) {
    throw new BridgeError("TARGET_NOT_FOUND", `找不到轨道 #${trackIndex}`);
  }
  if (track.type === TRACK_TYPE.AUDIO) {
    throw new BridgeError("AUDIO_TRACK_READONLY", `轨道 #${trackIndex} 为音频轨，无法作为乐谱基准。`);
  }
  if (!Array.isArray(track.parts) || track.parts.length === 0) {
    throw new BridgeError("TARGET_NOT_FOUND", `轨道 #${trackIndex} 不包含任何 Part。`);
  }

  let partIndicesToAnalyze: number[];
  let reportPartIndex: number | "all";
  if (options?.partIndex === "all" || (options?.partIndex === undefined && track.parts.length > 1)) {
    partIndicesToAnalyze = track.parts.map((_, idx) => idx);
    reportPartIndex = "all";
  } else {
    const singleIdx = options?.partIndex ?? 0;
    if (!track.parts[singleIdx]) {
      throw new BridgeError("TARGET_NOT_FOUND", `轨道 #${trackIndex} 中找不到 Part #${singleIdx}`);
    }
    partIndicesToAnalyze = [singleIdx];
    reportPartIndex = singleIdx;
  }

  const decoded = await decodeWavPcm(wavPath);
  if (!decoded.supportedPcm) {
    throw new BridgeError(
      "PROJECT_PARSE_ERROR",
      `不支持的 WAV 编码格式 (format=${decoded.audioFormat}, bits=${decoded.bitsPerSample})，请导出 16/24-bit PCM 或 32-bit Float WAV。`,
    );
  }

  const { mono, sampleRate, durationSec } = decoded;
  const a4Hz = sequence.masterTrack?.mainTuning ?? 440;
  const timeSigs = sequence.masterTrack?.timeSig?.events ?? [];
  const audioOffsetSec = options?.audioOffsetSec ?? 0;
  const pitchToleranceCents = options?.pitchToleranceCents ?? 25;
  const timingToleranceMs = options?.timingToleranceMs ?? 60;
  const searchWindowSec = Math.max(0.05, (options?.searchWindowMs ?? 220) / 1000);

  // 预计算 5ms 细粒度 RMS 能量包络（用于精确起止时值定位，误差 <= 5ms）
  const envHop = Math.max(1, Math.round(sampleRate * 0.005));
  const envWin = Math.max(envHop, Math.round(sampleRate * 0.015));
  const envFrameCount = Math.max(1, Math.floor((mono.length - envWin) / envHop) + 1);
  const envRms = new Float64Array(envFrameCount);
  let globalMaxRms = 0;

  for (let i = 0; i < envFrameCount; i++) {
    const s = i * envHop;
    let sumSq = 0;
    for (let j = 0; j < envWin && s + j < mono.length; j++) {
      const v = mono[s + j]!;
      sumSq += v * v;
    }
    const r = Math.sqrt(sumSq / envWin);
    envRms[i] = r;
    if (r > globalMaxRms) globalMaxRms = r;
  }

  const globalActiveThreshold = Math.max(0.008, globalMaxRms * 0.08);
  const envTimeOf = (idx: number) => (idx * envHop) / sampleRate;
  const envIdxOf = (sec: number) =>
    Math.max(0, Math.min(envFrameCount - 1, Math.round((sec * sampleRate) / envHop)));

  // YIN 窗口 ~46ms（支持最低 ~70Hz）与 10ms 步进
  const yinWin = Math.min(mono.length, Math.max(1024, Math.round(sampleRate * 0.046)));
  const yinHop = Math.max(1, Math.round(sampleRate * 0.01));

  const rawNotes: Array<{
    note: NonNullable<VprVocalPart["notes"]>[number];
    noteIndex: number;
    partIndex: number;
    partName: string;
    absStartTick: number;
    absEndTick: number;
  }> = [];

  for (const pi of partIndicesToAnalyze) {
    const p = track.parts[pi] as VprVocalPart | undefined;
    if (!p) continue;
    const pOffset = p.pos ?? 0;
    const pName = typeof p.name === "string" ? p.name : "";
    for (let ni = 0; ni < (p.notes ?? []).length; ni++) {
      const n = p.notes![ni]!;
      rawNotes.push({
        note: n,
        noteIndex: ni,
        partIndex: pi,
        partName: pName,
        absStartTick: pOffset + n.pos,
        absEndTick: pOffset + n.pos + n.duration,
      });
    }
  }
  rawNotes.sort((a, b) => a.absStartTick - b.absStartTick);

  const metrics: NoteAlignmentMetric[] = [];

  for (let i = 0; i < rawNotes.length; i++) {
    const { note, noteIndex, partIndex: curPartIndex, partName, absStartTick, absEndTick } = rawNotes[i]!;
    const expectedStartSec = tickToSeconds(absStartTick, sequence) + audioOffsetSec;
    const expectedEndSec = tickToSeconds(absEndTick, sequence) + audioOffsetSec;
    const expectedDurSec = Math.max(0.02, expectedEndSec - expectedStartSec);
    const bar = tickToBar(absStartTick, timeSigs);
    const targetHz = midiToHz(note.number, a4Hz);

    // 限制搜索窗口不跨入相邻音符中点，防止借邻音能量误报
    const prevEndSec =
      i > 0
        ? tickToSeconds(rawNotes[i - 1]!.absEndTick, sequence) + audioOffsetSec
        : 0;
    const nextStartSec =
      i + 1 < rawNotes.length
        ? tickToSeconds(rawNotes[i + 1]!.absStartTick, sequence) + audioOffsetSec
        : durationSec;

    const leftGap = Math.max(0, expectedStartSec - prevEndSec);
    const rightGap = Math.max(0, nextStartSec - expectedEndSec);
    // 左/右搜索窗口不超过相邻音符间隙中点（0.45 * gap），避免借到前一颗拖拍音符的尾音
    const onsetSearchLeft = Math.max(
      0,
      expectedStartSec - Math.min(searchWindowSec, leftGap > 0.02 ? leftGap * 0.45 : 0.05),
    );
    const onsetSearchRight = Math.min(durationSec, expectedEndSec - expectedDurSec * 0.15);
    const offsetSearchLeft = Math.max(onsetSearchLeft, expectedStartSec + expectedDurSec * 0.15);
    const offsetSearchRight = Math.min(
      durationSec,
      expectedEndSec + Math.min(searchWindowSec, rightGap > 0.02 ? rightGap * 0.45 : 0.05),
    );

    // 1. 局部能量检测：判定漏唱（检查主体预期窗内活跃帧占比）与起止时值
    const bodyStartIdx = envIdxOf(expectedStartSec);
    const bodyEndIdx = envIdxOf(Math.min(durationSec, expectedEndSec));
    let bodyActiveFrames = 0;
    let bodyTotalFrames = 0;
    let localPeakRms = 0;
    for (let k = bodyStartIdx; k <= bodyEndIdx; k++) {
      bodyTotalFrames++;
      const r = envRms[k]!;
      if (r > localPeakRms) localPeakRms = r;
      if (r >= globalActiveThreshold) bodyActiveFrames++;
    }
    const bodyActiveRatio = bodyTotalFrames > 0 ? bodyActiveFrames / bodyTotalFrames : 0;

    const sIdx = envIdxOf(onsetSearchLeft);
    const noteThreshold = Math.max(globalActiveThreshold, localPeakRms * 0.2);

    // 查找实际起音（要求主体窗内确有有效发声，且在搜索窗内首次连续 2 帧跨越门限）
    let actualOnsetSec: number | null = null;
    if (localPeakRms >= globalActiveThreshold && bodyActiveRatio >= 0.15) {
      const rightIdx = envIdxOf(onsetSearchRight);
      for (let k = sIdx; k <= rightIdx; k++) {
        if (envRms[k]! >= noteThreshold && (k + 1 > rightIdx || envRms[k + 1]! >= noteThreshold * 0.8)) {
          actualOnsetSec = Number(envTimeOf(k).toFixed(3));
          break;
        }
      }
    }

    // 查找实际收音（搜索窗口内末次跨越门限）
    let actualOffsetSec: number | null = null;
    if (actualOnsetSec !== null) {
      const lIdx = envIdxOf(Math.max(actualOnsetSec, offsetSearchLeft));
      const rIdx = envIdxOf(offsetSearchRight);
      for (let k = rIdx; k >= lIdx; k--) {
        if (envRms[k]! >= noteThreshold * 0.85) {
          actualOffsetSec = Number(envTimeOf(k).toFixed(3));
          break;
        }
      }
    }

    // 2. 在实际发声段中段 [20%, 80%] 提取 YIN F0 帧，计算音分偏差
    const pitchStartSec =
      actualOnsetSec !== null && actualOffsetSec !== null && actualOffsetSec > actualOnsetSec + 0.04
        ? actualOnsetSec + (actualOffsetSec - actualOnsetSec) * 0.2
        : expectedStartSec + expectedDurSec * 0.2;
    const pitchEndSec =
      actualOnsetSec !== null && actualOffsetSec !== null && actualOffsetSec > actualOnsetSec + 0.04
        ? actualOnsetSec + (actualOffsetSec - actualOnsetSec) * 0.8
        : expectedStartSec + expectedDurSec * 0.8;

    const startSample = Math.max(0, Math.round(pitchStartSec * sampleRate));
    const endSample = Math.min(mono.length - yinWin, Math.round(pitchEndSec * sampleRate));

    const centValues: number[] = [];
    let totalFrames = 0;

    if (endSample >= startSample) {
      for (let pos = startSample; pos <= endSample; pos += yinHop) {
        totalFrames++;
        const est = estimateYinF0(mono, pos, yinWin, sampleRate);
        if (est.f0Hz !== null) {
          const cents = 1200 * Math.log2(est.f0Hz / targetHz);
          // 排除明显八度跳变噪声（超过 ±600 cent 的离群点仅在非持续时忽略）
          if (Number.isFinite(cents) && Math.abs(cents) <= 600) {
            centValues.push(cents);
          }
        }
      }
    }

    const voicedFrameRatio =
      totalFrames > 0 ? Number((centValues.length / totalFrames).toFixed(3)) : 0;

    let pitchDeviationCents: number | null = null;
    let pitchCentsIQR: [number, number] | null = null;
    if (centValues.length > 0) {
      centValues.sort((a, b) => a - b);
      pitchDeviationCents = Number(percentile(centValues, 0.5).toFixed(1));
      pitchCentsIQR = [
        Number(percentile(centValues, 0.25).toFixed(1)),
        Number(percentile(centValues, 0.75).toFixed(1)),
      ];
    }

    const onsetDeviationMs =
      actualOnsetSec !== null
        ? Number(((actualOnsetSec - expectedStartSec) * 1000).toFixed(1))
        : null;
    const offsetDeviationMs =
      actualOffsetSec !== null
        ? Number(((actualOffsetSec - expectedEndSec) * 1000).toFixed(1))
        : null;

    const flags: NoteAlignmentFlag[] = [];
    if (actualOnsetSec === null || localPeakRms < globalActiveThreshold) {
      flags.push("missing");
    } else {
      if (pitchDeviationCents !== null) {
        if (pitchDeviationCents >= pitchToleranceCents) flags.push("sharp");
        else if (pitchDeviationCents <= -pitchToleranceCents) flags.push("flat");
      }
      if (pitchCentsIQR && pitchCentsIQR[1] - pitchCentsIQR[0] > 35) {
        flags.push("vibrato_wide");
      }
      if (onsetDeviationMs !== null) {
        if (onsetDeviationMs <= -timingToleranceMs) flags.push("rushed");
        else if (onsetDeviationMs >= timingToleranceMs) flags.push("dragged");
      }
      if (flags.length === 0) {
        flags.push("ok");
      }
    }

    const metric: NoteAlignmentMetric = {
      partIndex: curPartIndex,
      noteIndex,
      bar,
      lyric: note.lyric,
      targetMidi: note.number,
      targetNoteName: midiToNoteName(note.number),
      expectedStartSec: Number(expectedStartSec.toFixed(3)),
      expectedEndSec: Number(expectedEndSec.toFixed(3)),
      actualOnsetSec,
      actualOffsetSec,
      onsetDeviationMs,
      offsetDeviationMs,
      pitchDeviationCents,
      pitchCentsIQR,
      voicedFrameRatio,
      flags,
    };
    if (partName) {
      metric.partName = partName;
    }
    metrics.push(metric);
  }

  // 逐乐句聚合（间隔 >= 0.5 秒切分新乐句）
  const phrases: PhraseAlignmentSummary[] = [];
  let currentGroup: NoteAlignmentMetric[] = [];
  const flushPhrase = () => {
    if (currentGroup.length === 0) return;
    const pDevs = currentGroup
      .map((m) => m.pitchDeviationCents)
      .filter((v): v is number => v !== null)
      .map((v) => Math.abs(v));
    const tDevs = currentGroup
      .map((m) => m.onsetDeviationMs)
      .filter((v): v is number => v !== null)
      .map((v) => Math.abs(v));

    phrases.push({
      phraseIndex: phrases.length,
      barStart: currentGroup[0]!.bar,
      barEnd: currentGroup[currentGroup.length - 1]!.bar,
      noteCount: currentGroup.length,
      missingCount: currentGroup.filter((m) => m.flags.includes("missing")).length,
      outOfTuneCount: currentGroup.filter(
        (m) => m.flags.includes("sharp") || m.flags.includes("flat"),
      ).length,
      timingIssueCount: currentGroup.filter(
        (m) => m.flags.includes("rushed") || m.flags.includes("dragged"),
      ).length,
      meanAbsPitchDeviationCents:
        pDevs.length > 0
          ? Number((pDevs.reduce((a, b) => a + b, 0) / pDevs.length).toFixed(1))
          : null,
      meanAbsOnsetDeviationMs:
        tDevs.length > 0
          ? Number((tDevs.reduce((a, b) => a + b, 0) / tDevs.length).toFixed(1))
          : null,
    });
    currentGroup = [];
  };

  for (const m of metrics) {
    const prev = currentGroup[currentGroup.length - 1];
    if (prev && m.expectedStartSec - prev.expectedEndSec >= 0.5) {
      flushPhrase();
    }
    currentGroup.push(m);
  }
  flushPhrase();

  const allPitchAbs = metrics
    .map((m) => m.pitchDeviationCents)
    .filter((v): v is number => v !== null)
    .map((v) => Math.abs(v));
  const allOnsetAbs = metrics
    .map((m) => m.onsetDeviationMs)
    .filter((v): v is number => v !== null)
    .map((v) => Math.abs(v));

  const returnedNotes = options?.onlyIssues
    ? metrics.filter((m) => !m.flags.includes("ok"))
    : metrics;

  return {
    wavPath: decoded.absPath,
    trackIndex,
    partIndex: reportPartIndex,
    partsAnalyzed: partIndicesToAnalyze,
    sampleRate,
    audioDurationSec: durationSec,
    audioOffsetSec,
    thresholds: {
      pitchToleranceCents,
      timingToleranceMs,
      searchWindowMs: Math.round(searchWindowSec * 1000),
    },
    summary: {
      totalNotes: metrics.length,
      matchedNotes: metrics.filter((m) => !m.flags.includes("missing")).length,
      missingNotes: metrics.filter((m) => m.flags.includes("missing")).length,
      sharpNotes: metrics.filter((m) => m.flags.includes("sharp")).length,
      flatNotes: metrics.filter((m) => m.flags.includes("flat")).length,
      rushedNotes: metrics.filter((m) => m.flags.includes("rushed")).length,
      draggedNotes: metrics.filter((m) => m.flags.includes("dragged")).length,
      meanAbsPitchDeviationCents:
        allPitchAbs.length > 0
          ? Number((allPitchAbs.reduce((a, b) => a + b, 0) / allPitchAbs.length).toFixed(1))
          : null,
      meanAbsOnsetDeviationMs:
        allOnsetAbs.length > 0
          ? Number((allOnsetAbs.reduce((a, b) => a + b, 0) / allOnsetAbs.length).toFixed(1))
          : null,
    },
    phrases,
    notes: returnedNotes,
  };
}
