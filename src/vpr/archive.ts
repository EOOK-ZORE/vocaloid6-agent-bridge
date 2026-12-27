import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import JSZip from "jszip";
import { BridgeError } from "../types/protocol.js";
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

export function computeSha256(buf: Buffer | Uint8Array): string {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

export async function computeFileSha256(filePath: string): Promise<string> {
  const buf = await fs.readFile(filePath);
  return computeSha256(buf);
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
 */
export async function packVprBuffer(
  sequence: VprSequence,
  extraEntries: PreservedZipEntry[] = [],
): Promise<Buffer> {
  // 写前强制红线门禁：绝不允许空串/null/缺失 phoneme 写入 .vpr
  assertValidPhonemeGate(sequence);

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
 * 原子写入 .vpr 文件：先写临时文件 → 回读校验 ZIP 与 JSON → 原子替换目标文件。
 */
export async function writeVprArchiveAtomic(
  filePath: string,
  sequence: VprSequence,
  extraEntries: PreservedZipEntry[] = [],
): Promise<{ filePath: string; sha256: string; sizeBytes: number }> {
  const absPath = path.resolve(filePath);
  const dir = path.dirname(absPath);
  await fs.mkdir(dir, { recursive: true });

  const buffer = await packVprBuffer(sequence, extraEntries);
  const sha256 = computeSha256(buffer);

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
