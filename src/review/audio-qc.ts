import fs from "node:fs/promises";
import path from "node:path";
import { computeSha256 } from "../vpr/archive.js";

/**
 * 纯 TypeScript 轻量版客观音频质检引擎（ITU-R BS.1770-4 K-weighting LUFS/LRA + 静音/削波/声道平衡）。
 * 零外部 FFmpeg 依赖，支持 16-bit / 24-bit PCM 与 32-bit IEEE Float WAV 干声。
 */

interface BiquadCoeffs {
  b0: number;
  b1: number;
  b2: number;
  a1: number;
  a2: number;
}

/**
 * 计算 ITU-R BS.1770-4 K-Weighting 两级双二阶滤波器系数（支持任意采样率如 44.1k / 48k / 96k）。
 */
function buildKWeightingFilters(sampleRate: number): [BiquadCoeffs, BiquadCoeffs] {
  // Stage 1: High-shelf filter (+4 dB @ ~1681.97 Hz, Q = 0.7071752369554196)
  const db = 3.999843853973347;
  const f0 = 1681.974450955533;
  const q1 = 0.7071752369554196;
  const k1 = Math.tan((Math.PI * f0) / sampleRate);
  const vh = Math.pow(10, db / 20);
  const vb = Math.pow(vh, 0.4996667741545416);
  const a0_1 = 1 + k1 / q1 + k1 * k1;
  const stage1: BiquadCoeffs = {
    b0: (vh + (vb * k1) / q1 + k1 * k1) / a0_1,
    b1: (2 * (k1 * k1 - vh)) / a0_1,
    b2: (vh - (vb * k1) / q1 + k1 * k1) / a0_1,
    a1: (2 * (k1 * k1 - 1)) / a0_1,
    a2: (1 - k1 / q1 + k1 * k1) / a0_1,
  };

  // Stage 2: RLB High-pass filter (~38.135 Hz, Q = 0.5003270373238773)
  const f2 = 38.13547087602444;
  const q2 = 0.5003270373238773;
  const k2 = Math.tan((Math.PI * f2) / sampleRate);
  const a0_2 = 1 + k2 / q2 + k2 * k2;
  const stage2: BiquadCoeffs = {
    b0: 1 / a0_2,
    b1: -2 / a0_2,
    b2: 1 / a0_2,
    a1: (2 * (k2 * k2 - 1)) / a0_2,
    a2: (1 - k2 / q2 + k2 * k2) / a0_2,
  };

  return [stage1, stage2];
}

function applyBiquad(input: Float64Array, c: BiquadCoeffs): Float64Array {
  const out = new Float64Array(input.length);
  let x1 = 0;
  let x2 = 0;
  let y1 = 0;
  let y2 = 0;
  for (let i = 0; i < input.length; i++) {
    const x0 = input[i]!;
    const y0 = c.b0 * x0 + c.b1 * x1 + c.b2 * x2 - c.a1 * y1 - c.a2 * y2;
    out[i] = y0;
    x2 = x1;
    x1 = x0;
    y2 = y1;
    y1 = y0;
  }
  return out;
}

function computeLoudnessMetrics(
  channelData: Float64Array[],
  sampleRate: number,
): { integratedLufs: number | null; lraLu: number | null } {
  const numChannels = channelData.length;
  const totalFrames = channelData[0]?.length ?? 0;
  if (numChannels === 0 || totalFrames === 0 || sampleRate <= 0) {
    return { integratedLufs: null, lraLu: null };
  }

  const [s1, s2] = buildKWeightingFilters(sampleRate);
  const filtered = channelData.map((ch) => applyBiquad(applyBiquad(ch, s1), s2));

  // BS.1770 声道权重（前 3 声道 1.0，环绕 1.41，单声道直接 1.0）
  const weights = channelData.map((_, idx) => (idx >= 3 && idx <= 4 ? 1.41 : 1.0));

  // 1) Integrated Loudness (400ms block, 100ms hop)
  const blockSamples = Math.max(1, Math.round(sampleRate * 0.4));
  const hopSamples = Math.max(1, Math.round(sampleRate * 0.1));
  const blockPowers: number[] = [];

  if (totalFrames < blockSamples) {
    // 音频短于 400ms 时回退到全段 K-weighted 能量
    let weightedSum = 0;
    for (let ch = 0; ch < numChannels; ch++) {
      const arr = filtered[ch]!;
      let sumSq = 0;
      for (let i = 0; i < totalFrames; i++) {
        sumSq += arr[i]! * arr[i]!;
      }
      weightedSum += weights[ch]! * (sumSq / totalFrames);
    }
    const lufs = weightedSum > 1e-12 ? Number((-0.691 + 10 * Math.log10(weightedSum)).toFixed(2)) : null;
    return { integratedLufs: lufs, lraLu: lufs !== null ? 0 : null };
  }

  for (let start = 0; start + blockSamples <= totalFrames; start += hopSamples) {
    let z = 0;
    for (let ch = 0; ch < numChannels; ch++) {
      const arr = filtered[ch]!;
      let sumSq = 0;
      for (let i = start; i < start + blockSamples; i++) {
        const v = arr[i]!;
        sumSq += v * v;
      }
      z += weights[ch]! * (sumSq / blockSamples);
    }
    blockPowers.push(z);
  }

  // Absolute gate (-70 LKFS)
  const absGatePower = Math.pow(10, (-70 + 0.691) / 10);
  const aboveAbs = blockPowers.filter((p) => p > absGatePower);
  if (aboveAbs.length === 0) {
    return { integratedLufs: null, lraLu: null };
  }

  const meanAbs = aboveAbs.reduce((s, v) => s + v, 0) / aboveAbs.length;
  const ungatedLufs = -0.691 + 10 * Math.log10(meanAbs);
  const relGateLufs = ungatedLufs - 10;
  const relGatePower = Math.pow(10, (relGateLufs + 0.691) / 10);

  const aboveRel = aboveAbs.filter((p) => p > relGatePower);
  const finalMean =
    aboveRel.length > 0
      ? aboveRel.reduce((s, v) => s + v, 0) / aboveRel.length
      : meanAbs;
  const integratedLufs = Number((-0.691 + 10 * Math.log10(finalMean)).toFixed(2));

  // 2) Loudness Range LRA (EBU R128: 3s window, 1s hop, -70 abs gate, -20 rel gate, P95 - P10)
  const shortWin = Math.max(1, Math.round(sampleRate * 3.0));
  const shortHop = Math.max(1, Math.round(sampleRate * 1.0));
  const shortLufs: number[] = [];

  if (totalFrames >= shortWin) {
    for (let start = 0; start + shortWin <= totalFrames; start += shortHop) {
      let z = 0;
      for (let ch = 0; ch < numChannels; ch++) {
        const arr = filtered[ch]!;
        let sumSq = 0;
        for (let i = start; i < start + shortWin; i++) {
          const v = arr[i]!;
          sumSq += v * v;
        }
        z += weights[ch]! * (sumSq / shortWin);
      }
      if (z > absGatePower) {
        shortLufs.push(-0.691 + 10 * Math.log10(z));
      }
    }
  } else {
    // 音频在 0.4s ~ 3.0s 之间时，使用 400ms 块分布估算近似动态范围
    for (const p of aboveAbs) {
      shortLufs.push(-0.691 + 10 * Math.log10(p));
    }
  }

  let lraLu: number | null = null;
  if (shortLufs.length >= 2) {
    const shortMeanPower =
      shortLufs.reduce((s, l) => s + Math.pow(10, (l + 0.691) / 10), 0) / shortLufs.length;
    const shortMeanLufs = -0.691 + 10 * Math.log10(shortMeanPower);
    const gatedShort = shortLufs.filter((l) => l >= shortMeanLufs - 20).sort((a, b) => a - b);
    if (gatedShort.length >= 2) {
      const p10 = gatedShort[Math.floor((gatedShort.length - 1) * 0.1)]!;
      const p95 = gatedShort[Math.floor((gatedShort.length - 1) * 0.95)]!;
      lraLu = Number(Math.max(0, p95 - p10).toFixed(2));
    } else {
      lraLu = 0;
    }
  } else if (shortLufs.length === 1) {
    lraLu = 0;
  }

  return { integratedLufs, lraLu };
}

export interface SilenceSegment {
  startSec: number;
  endSec: number;
  durationSec: number;
}

export interface WavBasicQcReport {
  wavPath: string;
  wavSha256: string;
  sizeBytes: number;
  modifiedAt: string;
  sampleRate: number;
  channels: number;
  bitsPerSample: number;
  durationSec: number;
  activeDurationSec: number;
  leadingSilenceSec: number;
  trailingSilenceSec: number;
  peakDbfs: number | null;
  rmsDbfs: number | null;
  integratedLufs: number | null;
  lraLu: number | null;
  channelRmsDbfs: number[];
  /** 立体声左右声道 RMS 差值 (Right - Left, dB)；单声道为 null */
  channelBalanceDb: number | null;
  clippingSamples: number;
  silenceRatio: number | null;
  longSilenceSegments: SilenceSegment[];
  warnings: string[];
}

export interface DecodedWavPcm {
  absPath: string;
  wavSha256: string;
  sizeBytes: number;
  modifiedAt: string;
  audioFormat: number;
  sampleRate: number;
  channels: number;
  bitsPerSample: number;
  frameCount: number;
  durationSec: number;
  supportedPcm: boolean;
  /** 各声道归一化浮点采样 [-1, 1] */
  channelData: Float64Array[];
  /** 单声道下混浮点采样 [-1, 1]，供基频与起止包络分析 */
  mono: Float64Array;
}

/**
 * 解析 RIFF/WAV 为浮点采样数组（支持 16-bit / 24-bit PCM 与 32-bit IEEE Float）。
 */
export async function decodeWavPcm(wavPath: string): Promise<DecodedWavPcm> {
  const absPath = path.resolve(wavPath);
  const stat = await fs.stat(absPath);
  const buf = await fs.readFile(absPath);
  const wavSha256 = computeSha256(buf);

  if (
    buf.length < 44 ||
    buf.toString("ascii", 0, 4) !== "RIFF" ||
    buf.toString("ascii", 8, 12) !== "WAVE"
  ) {
    throw new Error(`不是标准 RIFF/WAVE 文件: ${absPath}`);
  }

  let audioFormat = 1;
  let channels = 0;
  let sampleRate = 0;
  let bitsPerSample = 0;
  let dataOffset = -1;
  let dataSize = 0;

  let offset = 12;
  while (offset + 8 <= buf.length) {
    const chunkId = buf.toString("ascii", offset, offset + 4);
    const chunkSize = buf.readUInt32LE(offset + 4);
    const bodyStart = offset + 8;

    if (chunkId === "fmt " && bodyStart + 16 <= buf.length) {
      audioFormat = buf.readUInt16LE(bodyStart);
      channels = buf.readUInt16LE(bodyStart + 2);
      sampleRate = buf.readUInt32LE(bodyStart + 4);
      bitsPerSample = buf.readUInt16LE(bodyStart + 14);
    } else if (chunkId === "data") {
      dataOffset = bodyStart;
      dataSize = Math.min(chunkSize, buf.length - bodyStart);
      break;
    }

    offset = bodyStart + chunkSize + (chunkSize % 2);
  }

  const bytesPerSample = Math.max(1, bitsPerSample / 8);
  const frameCount =
    channels > 0 && bitsPerSample > 0 ? Math.floor(dataSize / (channels * bytesPerSample)) : 0;
  const durationSec = sampleRate > 0 ? Number((frameCount / sampleRate).toFixed(3)) : 0;

  const supportedPcm =
    dataOffset >= 0 &&
    frameCount > 0 &&
    ((audioFormat === 1 && (bitsPerSample === 16 || bitsPerSample === 24)) ||
      (audioFormat === 3 && bitsPerSample === 32));

  const channelData = supportedPcm
    ? Array.from({ length: channels }, () => new Float64Array(frameCount))
    : [];
  const mono = supportedPcm ? new Float64Array(frameCount) : new Float64Array(0);

  if (supportedPcm) {
    for (let f = 0; f < frameCount; f++) {
      let sum = 0;
      for (let ch = 0; ch < channels; ch++) {
        const pos = dataOffset + (f * channels + ch) * bytesPerSample;
        let sample = 0;
        if (audioFormat === 1 && bitsPerSample === 16) {
          sample = buf.readInt16LE(pos) / 32768;
        } else if (audioFormat === 1 && bitsPerSample === 24) {
          const b0 = buf[pos] ?? 0;
          const b1 = buf[pos + 1] ?? 0;
          const b2 = buf[pos + 2] ?? 0;
          let v = (b2 << 16) | (b1 << 8) | b0;
          if (v & 0x800000) v |= ~0xffffff;
          sample = v / 8388608;
        } else if (audioFormat === 3 && bitsPerSample === 32) {
          sample = buf.readFloatLE(pos);
        }
        channelData[ch]![f] = sample;
        sum += sample;
      }
      mono[f] = sum / channels;
    }
  }

  return {
    absPath,
    wavSha256,
    sizeBytes: stat.size,
    modifiedAt: stat.mtime.toISOString(),
    audioFormat,
    sampleRate,
    channels,
    bitsPerSample,
    frameCount,
    durationSec,
    supportedPcm,
    channelData,
    mono,
  };
}

export async function analyzeWavBasic(wavPath: string): Promise<WavBasicQcReport> {
  const decoded = await decodeWavPcm(wavPath);
  const {
    absPath,
    wavSha256,
    sizeBytes,
    modifiedAt,
    audioFormat,
    sampleRate,
    channels,
    bitsPerSample,
    frameCount,
    durationSec,
    supportedPcm,
    channelData,
  } = decoded;

  const warnings: string[] = [];
  let peakDbfs: number | null = null;
  let rmsDbfs: number | null = null;
  let integratedLufs: number | null = null;
  let lraLu: number | null = null;
  let clippingSamples = 0;
  let silenceRatio: number | null = null;
  let leadingSilenceSec = 0;
  let trailingSilenceSec = 0;
  let activeDurationSec = 0;
  const channelRmsDbfs: number[] = [];
  let channelBalanceDb: number | null = null;
  const longSilenceSegments: SilenceSegment[] = [];

  if (supportedPcm) {
    const channelSumSq = new Float64Array(channels);
    let peak = 0;
    let totalSumSq = 0;
    let silentFrames = 0;
    let firstActiveFrame = -1;
    let lastActiveFrame = -1;
    const silenceThreshold = 1e-3; // 约 -60 dBFS

    let currentSilenceStart = -1;
    const minLongSilenceFrames = Math.round(sampleRate * 2.0);

    for (let f = 0; f < frameCount; f++) {
      let frameMax = 0;
      for (let ch = 0; ch < channels; ch++) {
        const sample = channelData[ch]![f]!;
        const absVal = Math.abs(sample);
        if (absVal >= 0.999) clippingSamples++;
        if (absVal > peak) peak = absVal;
        if (absVal > frameMax) frameMax = absVal;
        const sq = sample * sample;
        channelSumSq[ch]! += sq;
        totalSumSq += sq;
      }

      if (frameMax < silenceThreshold) {
        silentFrames++;
        if (currentSilenceStart === -1) currentSilenceStart = f;
      } else {
        if (firstActiveFrame === -1) firstActiveFrame = f;
        lastActiveFrame = f;
        if (currentSilenceStart !== -1) {
          const segLen = f - currentSilenceStart;
          if (segLen >= minLongSilenceFrames && firstActiveFrame < currentSilenceStart) {
            longSilenceSegments.push({
              startSec: Number((currentSilenceStart / sampleRate).toFixed(2)),
              endSec: Number((f / sampleRate).toFixed(2)),
              durationSec: Number((segLen / sampleRate).toFixed(2)),
            });
          }
          currentSilenceStart = -1;
        }
      }
    }

    peakDbfs = peak > 0 ? Number((20 * Math.log10(peak)).toFixed(2)) : -Infinity;
    const totalSamples = frameCount * channels;
    const rms = Math.sqrt(totalSumSq / Math.max(1, totalSamples));
    rmsDbfs = rms > 0 ? Number((20 * Math.log10(rms)).toFixed(2)) : -Infinity;
    silenceRatio = Number((silentFrames / frameCount).toFixed(4));

    if (firstActiveFrame >= 0 && lastActiveFrame >= firstActiveFrame) {
      leadingSilenceSec = Number((firstActiveFrame / sampleRate).toFixed(3));
      trailingSilenceSec = Number(((frameCount - 1 - lastActiveFrame) / sampleRate).toFixed(3));
      activeDurationSec = Number(
        ((lastActiveFrame - firstActiveFrame + 1) / sampleRate).toFixed(3),
      );
    }

    for (let ch = 0; ch < channels; ch++) {
      const chRms = Math.sqrt(channelSumSq[ch]! / frameCount);
      channelRmsDbfs.push(chRms > 0 ? Number((20 * Math.log10(chRms)).toFixed(2)) : -Infinity);
    }
    if (channels === 2 && Number.isFinite(channelRmsDbfs[0]) && Number.isFinite(channelRmsDbfs[1])) {
      channelBalanceDb = Number((channelRmsDbfs[1]! - channelRmsDbfs[0]!).toFixed(2));
      if (Math.abs(channelBalanceDb) > 1.5) {
        warnings.push(
          `立体声左右声道不平衡（右-左 = ${channelBalanceDb > 0 ? "+" : ""}${channelBalanceDb} dB），请检查轨道 Pan 设置。`,
        );
      }
    }

    const loudness = computeLoudnessMetrics(channelData, sampleRate);
    integratedLufs = loudness.integratedLufs;
    lraLu = loudness.lraLu;

    if (clippingSamples > 0) {
      warnings.push(
        `检测到 ${clippingSamples} 个削波样本（>= -0.01 dBFS），建议降低轨道或主总线增益。`,
      );
    }
    if (silenceRatio > 0.95) {
      warnings.push(
        `静音占比高达 ${(silenceRatio * 100).toFixed(1)}%，请检查是否静音轨或声库未正常发声。`,
      );
    }
    if (integratedLufs !== null && integratedLufs > -8) {
      warnings.push(`综合响度偏高（${integratedLufs} LUFS），干声建议保留足够动态余量。`);
    }
    if (integratedLufs !== null && integratedLufs < -36) {
      warnings.push(`综合响度偏低（${integratedLufs} LUFS），建议检查轨道音量或表情动态。`);
    }
  } else {
    warnings.push(
      `音频编码格式 (format=${audioFormat}, bits=${bitsPerSample}) 暂仅输出基础头信息。`,
    );
  }

  return {
    wavPath: absPath,
    wavSha256,
    sizeBytes,
    modifiedAt,
    sampleRate,
    channels,
    bitsPerSample,
    durationSec,
    activeDurationSec,
    leadingSilenceSec,
    trailingSilenceSec,
    peakDbfs,
    rmsDbfs,
    integratedLufs,
    lraLu,
    channelRmsDbfs,
    channelBalanceDb,
    clippingSamples,
    silenceRatio,
    longSilenceSegments,
    warnings,
  };
}
