import crypto from "node:crypto";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import JSZip from "jszip";
import type { AudioZipCompressionMode } from "../config.js";
import { BridgeError, type SnapshotAssetRef } from "../types/protocol.js";
import type { VprSequence } from "../types/vpr.js";
import { VPR_AUDIO_DIR_ENTRY, VPR_SEQUENCE_ENTRY } from "./constants.js";
import { assertValidPhonemeGate } from "./model.js";

export interface PreservedZipEntry {
  name: string;
  dir: boolean;
  data: Uint8Array;
}

export interface LoadedVprArchive {
  filePath: string;
  sha256: string;
  sizeBytes: number;
  sequence: VprSequence;
  /** 除 Project/sequence.json 外的全部原始 ZIP 条目（含 Project/Audio/*），写回时原样保留 */
  extraEntries: PreservedZipEntry[];
}

export interface PackVprOptions {
  /** 音频条目 ZIP 压缩策略：STORE（默认，零重压缩开销）或 DEFLATE_FAST（level 1） */
  audioCompression?: AudioZipCompressionMode;
}

export interface ExtraEntriesManifest {
  assets: SnapshotAssetRef[];
  aggregateHash: string;
  totalBytes: number;
}

export function isAudioAssetEntryName(name: string): boolean {
  const lower = name.toLowerCase();
  return (
    (lower.startsWith(VPR_AUDIO_DIR_ENTRY.toLowerCase()) && !lower.endsWith("/")) ||
    /\.(wav|flac|mp3|ogg|aif|aiff)$/i.test(lower)
  );
}

/**
 * 计算 extraEntries（含 Project/Audio/*）的确定性内容清单与聚合哈希，用于分层快照判定。
 */
export function computeExtraEntriesManifest(extraEntries: PreservedZipEntry[]): ExtraEntriesManifest {
  const sorted = [...extraEntries].sort((a, b) => a.name.localeCompare(b.name));
  const assets: SnapshotAssetRef[] = [];
  let totalBytes = 0;

  for (const item of sorted) {
    if (item.dir) {
      assets.push({
        name: item.name,
        dir: true,
        sha256: "",
        sizeBytes: 0,
      });
    } else {
      const sha256 = computeSha256(item.data);
      const sizeBytes = item.data.byteLength;
      totalBytes += sizeBytes;
      assets.push({
        name: item.name,
        dir: false,
        sha256,
        sizeBytes,
      });
    }
  }

  const aggregateHash = crypto
    .createHash("sha256")
    .update(JSON.stringify(assets))
    .digest("hex");

  return { assets, aggregateHash, totalBytes };
}

export function computeSha256(buf: Buffer | Uint8Array): string {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

/**
 * 流式计算磁盘文件 SHA-256，避免对数百 MB 含伴奏 .vpr 整块读入内存。
 */
export async function computeFileSha256(filePath: string): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const hash = crypto.createHash("sha256");
    const stream = fsSync.createReadStream(filePath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", () => resolve(hash.digest("hex")));
  });
}

/**
 * 无损读取 .vpr ZIP 归档：解析 Project/sequence.json 并保留全部其余条目。
 */
export async function readVprArchive(filePath: string): Promise<LoadedVprArchive> {
  const absPath = path.resolve(filePath);
  let raw: Buffer;
  try {
    raw = await fs.readFile(absPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      throw new BridgeError("PROJECT_NOT_FOUND", `VPR 文件不存在: ${absPath}`, {
        details: { projectPath: absPath },
        recoveryHint: "请检查工程路径是否正确，或先使用 v6_command(create_project / compose_draft) 创建新工程。",
      });
    }
    throw new BridgeError("PROJECT_PARSE_ERROR", `读取 VPR 文件失败: ${(err as Error).message}`, {
      details: { projectPath: absPath },
    });
  }

  let zip: JSZip;
  try {
    zip = await JSZip.loadAsync(raw);
  } catch (err) {
    throw new BridgeError("PROJECT_PARSE_ERROR", `无效的 .vpr ZIP 归档: ${(err as Error).message}`, {
      details: { projectPath: absPath },
    });
  }

  const seqEntry = zip.file(VPR_SEQUENCE_ENTRY);
  if (!seqEntry) {
    throw new BridgeError("PROJECT_PARSE_ERROR", `VPR 缺少核心条目 ${VPR_SEQUENCE_ENTRY}`, {
      details: { projectPath: absPath, entries: Object.keys(zip.files) },
    });
  }

  let sequence: VprSequence;
  try {
    const text = await seqEntry.async("string");
    sequence = JSON.parse(text) as VprSequence;
  } catch (err) {
    throw new BridgeError(
      "PROJECT_PARSE_ERROR",
      `解析 ${VPR_SEQUENCE_ENTRY} JSON 失败: ${(err as Error).message}`,
      { details: { projectPath: absPath } },
    );
  }

  if (!sequence || typeof sequence !== "object" || !Array.isArray(sequence.tracks)) {
    throw new BridgeError("PROJECT_PARSE_ERROR", "VPR sequence.json 顶层结构缺少 tracks 数组", {
      details: { projectPath: absPath },
    });
  }

  const extraEntries: PreservedZipEntry[] = [];
  for (const [name, entry] of Object.entries(zip.files)) {
    if (name === VPR_SEQUENCE_ENTRY) {
      continue;
    }
    if (entry.dir) {
      extraEntries.push({ name, dir: true, data: new Uint8Array(0) });
    } else {
      const data = await entry.async("uint8array");
      extraEntries.push({ name, dir: false, data });
    }
  }

  return {
    filePath: absPath,
    sha256: computeSha256(raw),
    sizeBytes: raw.byteLength,
    sequence,
    extraEntries,
  };
}

/**
 * 打包 VprSequence + 保留条目为 .vpr Buffer（内置 phoneme 红线门禁）。
 * 音频条目（Project/Audio/* 及常见音频扩展名）默认采用 STORE 避免大体积 PCM 重复压缩开销，
 * 也支持通过 options.audioCompression="DEFLATE_FAST" 切换为 DEFLATE level 1。
 */
export async function packVprBuffer(
  sequence: VprSequence,
  extraEntries: PreservedZipEntry[] = [],
  options?: PackVprOptions,
): Promise<Buffer> {
  // 写前强制红线门禁：绝不允许空串/null/缺失 phoneme 写入 .vpr
  assertValidPhonemeGate(sequence);

  const audioCompression: AudioZipCompressionMode = options?.audioCompression ?? "STORE";
  const zip = new JSZip();
  let hasAudioDir = false;

  for (const item of extraEntries) {
    if (item.name === VPR_SEQUENCE_ENTRY) {
      continue;
    }
    if (item.name === VPR_AUDIO_DIR_ENTRY) {
      hasAudioDir = true;
    }
    if (item.dir) {
      zip.folder(item.name.replace(/\/+$/, ""));
    } else if (isAudioAssetEntryName(item.name)) {
      if (audioCompression === "STORE") {
        // 大体积音频条目使用 STORE 零压缩，显著提升改盘速度且 100% 符合标准 ZIP / V6 规范
        zip.file(item.name, item.data, { compression: "STORE" });
      } else {
        zip.file(item.name, item.data, {
          compression: "DEFLATE",
          compressionOptions: { level: 1 },
        });
      }
    } else {
      zip.file(item.name, item.data);
    }
  }

  if (!hasAudioDir) {
    zip.folder("Project/Audio");
  }

  const seqJson = JSON.stringify(sequence, null, 2);
  zip.file(VPR_SEQUENCE_ENTRY, seqJson, {
    compression: "DEFLATE",
    compressionOptions: { level: 6 },
  });

  return zip.generateAsync({
    type: "nodebuffer",
    compression: "DEFLATE",
    compressionOptions: { level: 6 },
  });
}

/**
 * 将已打包好的 .vpr Buffer 原子写入磁盘：写临时文件 → 回读校验 ZIP 与 sequence.json → 原子替换目标文件。
 * 供上层复用预打包 Buffer，避免对含大伴奏的工程执行两次 ZIP 打包。
 */
export async function writePackedVprAtomic(
  filePath: string,
  buffer: Buffer,
  precomputedSha256?: string,
  beforeReplace?: () => Promise<void>,
): Promise<{ filePath: string; sha256: string; sizeBytes: number }> {
  const absPath = path.resolve(filePath);
  const dir = path.dirname(absPath);
  await fs.mkdir(dir, { recursive: true });

  const sha256 = precomputedSha256 ?? computeSha256(buffer);
  const tmpName = `.${path.basename(absPath)}.tmp-${process.pid}-${crypto.randomBytes(6).toString("hex")}`;
  const tmpPath = path.join(dir, tmpName);

  try {
    await fs.writeFile(tmpPath, buffer);

    // 写后回读校验：确保临时 ZIP 可正确打开且 sequence.json 为合法 JSON
    const verifyRaw = await fs.readFile(tmpPath);
    const verifyZip = await JSZip.loadAsync(verifyRaw);
    const verifySeqEntry = verifyZip.file(VPR_SEQUENCE_ENTRY);
    if (!verifySeqEntry) {
      throw new Error("写后校验失败：临时归档中缺失 Project/sequence.json");
    }
    JSON.parse(await verifySeqEntry.async("string"));

    // Windows 原子替换（若偶发瞬间文件占用，短暂重试）
    let replaced = false;
    let lastErr: unknown;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        await beforeReplace?.();
        await fs.rename(tmpPath, absPath);
        replaced = true;
        break;
      } catch (err) {
        lastErr = err;
        const code = (err as NodeJS.ErrnoException).code;
        if (code === "EPERM" || code === "EBUSY" || code === "EACCES") {
          await new Promise((r) => setTimeout(r, 80 * (attempt + 1)));
          continue;
        }
        throw err;
      }
    }

    if (!replaced) {
      throw lastErr;
    }

    return {
      filePath: absPath,
      sha256,
      sizeBytes: buffer.byteLength,
    };
  } catch (err) {
    await fs.rm(tmpPath, { force: true }).catch(() => undefined);
    if (err instanceof BridgeError) {
      throw err;
    }
    throw new BridgeError("INTERNAL_ERROR", `原子写入 VPR 失败: ${(err as Error).message}`, {
      details: { projectPath: absPath },
      recoveryHint: "请确认 VOCALOID6 未处于正在保存瞬间或目标目录具备写权限。",
    });
  }
}

/**
 * 原子写入 .vpr 文件：打包 → 写临时文件 → 回读校验 ZIP 与 JSON → 原子替换目标文件。
 */
export async function writeVprArchiveAtomic(
  filePath: string,
  sequence: VprSequence,
  extraEntries: PreservedZipEntry[] = [],
  options?: PackVprOptions,
): Promise<{ filePath: string; sha256: string; sizeBytes: number }> {
  const buffer = await packVprBuffer(sequence, extraEntries, options);
  return writePackedVprAtomic(filePath, buffer);
}
