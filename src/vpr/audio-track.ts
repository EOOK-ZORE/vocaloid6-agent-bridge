import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { BridgeError } from "../types/protocol.js";
import type { VprAudioPart, VprSequence, VprTrack } from "../types/vpr.js";
import type { PreservedZipEntry } from "./archive.js";
import { TRACK_TYPE, VPR_AUDIO_DIR_ENTRY } from "./constants.js";

export interface ConvertWavOptions {
  /** 目标采样率（缺省 44100 Hz，匹配工程 masterTrack.samplingRate） */
  targetSampleRate?: number;
  /** 是否开启全曲峰值防削波保护（默认 true，防止 32-bit float 超 0 dBFS 硬截断爆音） */
  antiClipping?: boolean;
  /** 防削波上限 dBFS（默认 -0.5 dBFS） */
  normalizeCeilingDb?: number;
}

export interface ConvertedVprWav {
  wavBytes: Uint8Array;
  sourcePath: string;
  originalName: string;
  sourceSampleRate: number;
  targetSampleRate: number;
  sourceBitsPerSample: number;
  sourceAudioFormat: number;
  channels: number;
  frames: number;
  durationMs: number;
  peakBefore: number;
  gainApplied: number;
  antiClippingApplied: boolean;
  resampled: boolean;
}

/**
 * 将 dB 转换为 VPR 6.5.1 轨道音量整数值（实测单位 0.1 dB，如 -6.0 dB -> -60）。
 */
export function dbToVprTrackVolume(db: number): number {
  const clampedDb = Math.max(-89.8, Math.min(6.0, db));
  return Math.round(clampedDb * 10);
}

/**
 * 将 VPR 6.5.1 轨道音量整数值转换为 dB。
 */
export function vprTrackVolumeToDb(rawValue: number): number {
  return Number((rawValue / 10).toFixed(1));
}

function readWavHeaderAndSamples(raw: Buffer, sourcePath: string): {
  audioFormat: number;
  numChannels: number;
  sampleRate: number;
  bitsPerSample: number;
  interleavedFloat: Float32Array;
  frames: number;
} {
  if (raw.length < 44 || raw.toString("ascii", 0, 4) !== "RIFF" || raw.toString("ascii", 8, 12) !== "WAVE") {
    throw new BridgeError("PROJECT_PARSE_ERROR", `无效的 RIFF/WAVE 音频文件: ${sourcePath}`);
  }

  let offset = 12;
  let audioFormat = 0;
  let numChannels = 0;
  let sampleRate = 0;
  let bitsPerSample = 0;
  let dataOffset = -1;
  let dataSize = 0;

  while (offset + 8 <= raw.length) {
    const id = raw.toString("ascii", offset, offset + 4);
    const size = raw.readUInt32LE(offset + 4);
    const bodyStart = offset + 8;

    if (id === "fmt " && bodyStart + 16 <= raw.length) {
      audioFormat = raw.readUInt16LE(bodyStart);
      numChannels = raw.readUInt16LE(bodyStart + 2);
      sampleRate = raw.readUInt32LE(bodyStart + 4);
      bitsPerSample = raw.readUInt16LE(bodyStart + 14);
      // 兼容 WAVE_FORMAT_EXTENSIBLE (0xFFFE)，从 SubFormat GUID 首 2 字节还原真实格式码 (1=PCM, 3=Float)
      if (audioFormat === 0xfffe && size >= 40 && bodyStart + 26 <= raw.length) {
        audioFormat = raw.readUInt16LE(bodyStart + 24);
      }
    } else if (id === "data") {
      dataOffset = bodyStart;
      dataSize = Math.min(size, raw.length - bodyStart);
      break;
    }

    offset = bodyStart + size + (size % 2);
  }

  if (dataOffset < 0 || numChannels <= 0 || sampleRate <= 0) {
    throw new BridgeError("PROJECT_PARSE_ERROR", `WAV 文件缺少完整的 fmt/data 块: ${sourcePath}`);
  }

  const bytesPerSample = Math.floor(bitsPerSample / 8);
  if (bytesPerSample <= 0) {
    throw new BridgeError("PROJECT_PARSE_ERROR", `WAV 位深非法 (${bitsPerSample}): ${sourcePath}`);
  }

  const frameSize = numChannels * bytesPerSample;
  const frames = Math.floor(dataSize / frameSize);
  const outChannels = Math.min(2, numChannels);
  const interleavedFloat = new Float32Array(frames * outChannels);

  if (audioFormat === 1 && bitsPerSample === 16) {
    for (let f = 0; f < frames; f++) {
      const base = dataOffset + f * frameSize;
      for (let c = 0; c < outChannels; c++) {
        interleavedFloat[f * outChannels + c] = raw.readInt16LE(base + c * 2) / 32768;
      }
    }
  } else if (audioFormat === 1 && bitsPerSample === 24) {
    for (let f = 0; f < frames; f++) {
      const base = dataOffset + f * frameSize;
      for (let c = 0; c < outChannels; c++) {
        const p = base + c * 3;
        let val = raw[p]! | (raw[p + 1]! << 8) | (raw[p + 2]! << 16);
        if (val & 0x800000) val |= ~0xffffff;
        interleavedFloat[f * outChannels + c] = val / 8388608;
      }
    }
  } else if (audioFormat === 1 && bitsPerSample === 32) {
    for (let f = 0; f < frames; f++) {
      const base = dataOffset + f * frameSize;
      for (let c = 0; c < outChannels; c++) {
        interleavedFloat[f * outChannels + c] = raw.readInt32LE(base + c * 4) / 2147483648;
      }
    }
  } else if (audioFormat === 3 && bitsPerSample === 32) {
    for (let f = 0; f < frames; f++) {
      const base = dataOffset + f * frameSize;
      for (let c = 0; c < outChannels; c++) {
        interleavedFloat[f * outChannels + c] = raw.readFloatLE(base + c * 4);
      }
    }
  } else {
    throw new BridgeError(
      "PROJECT_PARSE_ERROR",
      `暂不支持的 WAV 编码格式 (format=${audioFormat}, bits=${bitsPerSample})，支持 16/24/32-bit PCM 与 32-bit IEEE Float WAV。`,
      { details: { sourcePath, audioFormat, bitsPerSample } },
    );
  }

  return {
    audioFormat,
    numChannels: outChannels,
    sampleRate,
    bitsPerSample,
    interleavedFloat,
    frames,
  };
}

function resampleInterleavedLinear(
  src: Float32Array,
  srcFrames: number,
  channels: number,
  srcRate: number,
  dstRate: number,
): { samples: Float32Array; frames: number } {
  if (srcRate === dstRate || srcFrames <= 1) {
    return { samples: src, frames: srcFrames };
  }
  const dstFrames = Math.max(1, Math.round((srcFrames * dstRate) / srcRate));
  const out = new Float32Array(dstFrames * channels);
  const ratio = srcRate / dstRate;

  for (let i = 0; i < dstFrames; i++) {
    const srcPos = i * ratio;
    const i0 = Math.min(srcFrames - 1, Math.floor(srcPos));
    const i1 = Math.min(srcFrames - 1, i0 + 1);
    const frac = srcPos - i0;
    for (let c = 0; c < channels; c++) {
      const v0 = src[i0 * channels + c]!;
      const v1 = src[i1 * channels + c]!;
      out[i * channels + c] = v0 + (v1 - v0) * frac;
    }
  }
  return { samples: out, frames: dstFrames };
}

/**
 * 读取外部 WAV 并转为 VOCALOID6 原生兼容的 16-bit PCM WAV（含峰值扫描防削波保护与按需重采样）。
 */
export async function convertWavToVprPcm16(
  wavPath: string,
  options?: ConvertWavOptions,
): Promise<ConvertedVprWav> {
  const absPath = path.resolve(wavPath);
  let raw: Buffer;
  try {
    raw = await fs.readFile(absPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      throw new BridgeError("TARGET_NOT_FOUND", `找不到音频文件: ${absPath}`, {
        details: { wavPath: absPath },
      });
    }
    throw new BridgeError("PROJECT_PARSE_ERROR", `读取音频文件失败: ${(err as Error).message}`, {
      details: { wavPath: absPath },
    });
  }

  const parsed = readWavHeaderAndSamples(raw, absPath);
  const targetSampleRate =
    options?.targetSampleRate && options.targetSampleRate >= 8000
      ? Math.round(options.targetSampleRate)
      : 44100;

  const resampled = parsed.sampleRate !== targetSampleRate;
  const { samples, frames } = resampleInterleavedLinear(
    parsed.interleavedFloat,
    parsed.frames,
    parsed.numChannels,
    parsed.sampleRate,
    targetSampleRate,
  );

  // 全曲峰值扫描，防止 32-bit float (>1.0) 转 16-bit PCM 硬削波失真
  let maxAbs = 0;
  for (let i = 0; i < samples.length; i++) {
    const v = Math.abs(samples[i]!);
    if (v > maxAbs) maxAbs = v;
  }

  const antiClipping = options?.antiClipping !== false;
  const ceilingDb = options?.normalizeCeilingDb ?? -0.5;
  const ceilingLinear = Math.min(0.9999, Math.max(0.1, Math.pow(10, ceilingDb / 20)));
  const antiClippingApplied = antiClipping && maxAbs > ceilingLinear;
  const gain = antiClippingApplied ? ceilingLinear / maxAbs : 1.0;

  const pcmByteLen = samples.length * 2;
  const outBuf = Buffer.allocUnsafe(44 + pcmByteLen);

  outBuf.write("RIFF", 0, "ascii");
  outBuf.writeUInt32LE(36 + pcmByteLen, 4);
  outBuf.write("WAVE", 8, "ascii");
  outBuf.write("fmt ", 12, "ascii");
  outBuf.writeUInt32LE(16, 16);
  outBuf.writeUInt16LE(1, 20); // PCM
  outBuf.writeUInt16LE(parsed.numChannels, 22);
  outBuf.writeUInt32LE(targetSampleRate, 24);
  outBuf.writeUInt32LE(targetSampleRate * parsed.numChannels * 2, 28);
  outBuf.writeUInt16LE(parsed.numChannels * 2, 32);
  outBuf.writeUInt16LE(16, 34);
  outBuf.write("data", 36, "ascii");
  outBuf.writeUInt32LE(pcmByteLen, 40);

  for (let i = 0; i < samples.length; i++) {
    let scaled = samples[i]! * gain;
    if (!Number.isFinite(scaled)) scaled = 0;
    else if (scaled > 1.0) scaled = 1.0;
    else if (scaled < -1.0) scaled = -1.0;
    const s16 = scaled < 0 ? Math.round(scaled * 32768) : Math.round(scaled * 32767);
    outBuf.writeInt16LE(Math.max(-32768, Math.min(32767, s16)), 44 + i * 2);
  }

  return {
    wavBytes: new Uint8Array(outBuf.buffer, outBuf.byteOffset, outBuf.byteLength),
    sourcePath: absPath,
    originalName: path.basename(absPath),
    sourceSampleRate: parsed.sampleRate,
    targetSampleRate,
    sourceBitsPerSample: parsed.bitsPerSample,
    sourceAudioFormat: parsed.audioFormat,
    channels: parsed.numChannels,
    frames,
    durationMs: Number(((frames / targetSampleRate) * 1000).toFixed(4)),
    peakBefore: Number(maxAbs.toFixed(4)),
    gainApplied: Number(gain.toFixed(4)),
    antiClippingApplied,
    resampled,
  };
}

export interface BuildAudioTrackOptions extends ConvertWavOptions {
  trackName?: string;
  partName?: string;
  pos?: number;
  volumeDb?: number;
  volumeRaw?: number;
  panpot?: number;
  isMuted?: boolean;
  isSoloMode?: boolean;
  color?: number;
}

/**
 * 构建 VPR 6.5.1 原生音频轨 (type=1) 及其对应的 Project/Audio/<uuid>.wav ZIP 条目。
 */
export async function buildAudioTrackAndAsset(
  wavPath: string,
  options?: BuildAudioTrackOptions,
): Promise<{
  track: VprTrack;
  assetEntry: PreservedZipEntry;
  assetUuidName: string;
  audioInfo: Omit<ConvertedVprWav, "wavBytes">;
}> {
  const converted = await convertWavToVprPcm16(wavPath, options);
  const assetUuidName = `${crypto.randomUUID()}.wav`;
  const baseNameNoExt = path.basename(converted.originalName, path.extname(converted.originalName));

  const volumeRaw =
    typeof options?.volumeRaw === "number"
      ? Math.max(-898, Math.min(60, Math.round(options.volumeRaw)))
      : typeof options?.volumeDb === "number"
        ? dbToVprTrackVolume(options.volumeDb)
        : 0;
  const panpotVal =
    typeof options?.panpot === "number"
      ? Math.max(-64, Math.min(64, Math.round(options.panpot)))
      : 0;

  const part: VprAudioPart = {
    name: options?.partName?.trim() || baseNameNoExt,
    pos: Math.max(0, Math.round(options?.pos ?? 0)),
    wav: {
      name: assetUuidName,
      originalName: converted.originalName,
    },
    region: {
      begin: 0,
      end: converted.durationMs,
    },
  };

  const track: VprTrack = {
    type: TRACK_TYPE.AUDIO,
    name: options?.trackName?.trim() || "Audio",
    color: options?.color ?? 1,
    busNo: 0,
    isFolded: false,
    height: 0.0,
    volume: {
      isFolded: true,
      height: 40.0,
      events: [{ pos: 0, value: volumeRaw }],
    },
    panpot: {
      isFolded: true,
      height: 40.0,
      events: [{ pos: 0, value: panpotVal }],
    },
    isMuted: Boolean(options?.isMuted),
    isSoloMode: Boolean(options?.isSoloMode),
    parts: [part],
  };

  const assetEntry: PreservedZipEntry = {
    name: `${VPR_AUDIO_DIR_ENTRY}${assetUuidName}`,
    dir: false,
    data: converted.wavBytes,
  };

  const { wavBytes: _omit, ...audioInfo } = converted;
  return {
    track,
    assetEntry,
    assetUuidName,
    audioInfo,
  };
}

/**
 * 清理 extraEntries 中不再被任何 Audio 轨引用的孤立 Project/Audio/*.wav 文件。
 */
export function pruneOrphanAudioAssets(
  sequence: VprSequence,
  extraEntries: PreservedZipEntry[],
): string[] {
  const referenced = new Set<string>();
  for (const track of sequence.tracks) {
    if (track.type !== TRACK_TYPE.AUDIO) continue;
    for (const rawPart of track.parts ?? []) {
      const part = rawPart as VprAudioPart;
      const wavObj = part.wav as { name?: unknown } | undefined;
      if (wavObj && typeof wavObj.name === "string" && wavObj.name.trim().length > 0) {
        referenced.add(`${VPR_AUDIO_DIR_ENTRY}${wavObj.name.trim()}`);
      }
    }
  }

  const removed: string[] = [];
  for (let i = extraEntries.length - 1; i >= 0; i--) {
    const entry = extraEntries[i]!;
    if (
      !entry.dir &&
      entry.name.startsWith(VPR_AUDIO_DIR_ENTRY) &&
      entry.name.toLowerCase().endsWith(".wav") &&
      !referenced.has(entry.name)
    ) {
      removed.push(entry.name);
      extraEntries.splice(i, 1);
    }
  }
  return removed;
}
