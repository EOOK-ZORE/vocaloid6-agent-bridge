import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type { AudioZipCompressionMode } from "../config.js";
import { BridgeError, type SnapshotAssetRef, type SnapshotRecord } from "../types/protocol.js";
import type { VprSequence } from "../types/vpr.js";
import {
  computeExtraEntriesManifest,
  computeFileSha256,
  computeSha256,
  readVprArchive,
  writeVprArchiveAtomic,
  type LoadedVprArchive,
  type PreservedZipEntry,
} from "../vpr/archive.js";

interface SnapshotIndexFile {
  projectPath: string;
  projectHash: string;
  records: SnapshotRecord[];
}

export interface SnapshotStoreOptions {
  /** 触发轻量 JSON 分层快照的附属资产总字节数阈值（默认 64 KiB） */
  tieredSnapshotThresholdBytes?: number;
  /** 回滚重建 .vpr 时音频条目的 ZIP 压缩策略 */
  audioZipCompression?: AudioZipCompressionMode;
}

export class SnapshotStore {
  private readonly tieredSnapshotThresholdBytes: number;
  private readonly audioZipCompression: AudioZipCompressionMode;

  constructor(
    private readonly snapshotsDir: string,
    private readonly maxSnapshotsPerProject: number = 30,
    options?: SnapshotStoreOptions,
  ) {
    this.tieredSnapshotThresholdBytes =
      options?.tieredSnapshotThresholdBytes !== undefined
        ? Math.max(0, options.tieredSnapshotThresholdBytes)
        : 64 * 1024;
    this.audioZipCompression = options?.audioZipCompression ?? "STORE";
  }

  private projectHash(projectPath: string): string {
    return crypto
      .createHash("sha256")
      .update(path.resolve(projectPath).toLowerCase())
      .digest("hex")
      .slice(0, 12);
  }

  private projectDir(projectPath: string): string {
    return path.join(this.snapshotsDir, this.projectHash(projectPath));
  }

  private blobsDir(projectPath: string): string {
    return path.join(this.projectDir(projectPath), "blobs");
  }

  private blobPath(projectPath: string, sha256: string): string {
    return path.join(this.blobsDir(projectPath), `${sha256}.bin`);
  }

  private indexPath(projectPath: string): string {
    return path.join(this.projectDir(projectPath), "index.json");
  }

  private async readIndex(projectPath: string): Promise<SnapshotIndexFile> {
    const absPath = path.resolve(projectPath);
    const pHash = this.projectHash(absPath);
    try {
      const raw = await fs.readFile(this.indexPath(absPath), "utf8");
      const parsed = JSON.parse(raw) as SnapshotIndexFile;
      if (Array.isArray(parsed.records)) {
        return parsed;
      }
    } catch {
      // 首次无索引时返回空结构
    }
    return {
      projectPath: absPath,
      projectHash: pHash,
      records: [],
    };
  }

  private async writeIndex(projectPath: string, index: SnapshotIndexFile): Promise<void> {
    const dir = this.projectDir(projectPath);
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(this.indexPath(projectPath), JSON.stringify(index, null, 2), "utf8");
  }

  /**
   * 将指定资产按 SHA-256 写入去重 CAS blob 仓库（若已存在则跳过拷贝）。
   */
  private async archiveBlobIfNeeded(
    projectPath: string,
    sha256: string,
    data: Uint8Array,
  ): Promise<void> {
    const targetPath = this.blobPath(projectPath, sha256);
    try {
      await fs.access(targetPath);
      return;
    } catch {
      // 尚未归档，写入 blob
    }
    await fs.mkdir(this.blobsDir(projectPath), { recursive: true });
    const tmpPath = `${targetPath}.tmp-${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
    await fs.writeFile(tmpPath, data);
    try {
      await fs.rename(tmpPath, targetPath);
    } catch {
      await fs.rm(tmpPath, { force: true }).catch(() => undefined);
    }
  }

  /**
   * 清理已不再被 index.json 任何现存快照引用的孤立 blob 文件。
   */
  private async gcUnusedBlobs(projectPath: string, index: SnapshotIndexFile): Promise<void> {
    const bDir = this.blobsDir(projectPath);
    let files: string[];
    try {
      files = await fs.readdir(bDir);
    } catch {
      return;
    }

    const liveHashes = new Set<string>();
    for (const rec of index.records) {
      for (const asset of rec.extraAssets ?? []) {
        if (!asset.dir && asset.sha256) {
          liveHashes.add(asset.sha256);
        }
      }
    }

    for (const fname of files) {
      if (!fname.endsWith(".bin")) continue;
      const hash = fname.slice(0, -4);
      if (!liveHashes.has(hash)) {
        await fs.rm(path.join(bDir, fname), { force: true }).catch(() => undefined);
      }
    }
  }

  /**
   * 写前归档分层快照：
   * - 若附属音频资产体积 >= 阈值且传入了 beforeArchive：采用轻量 JSON 快照 + 音频哈希索引；
   *   仅将本次写入中将被删除或修改的旧音频存入去重 CAS blobs/，未改动音频零拷贝！
   * - 其余小工程 / 纯人声工程：保留完整 .vpr 快照（保证字节级 100% 还原）。
   */
  async createSnapshot(params: {
    projectPath: string;
    action: string;
    summary: string;
    beforeSha256: string;
    /** 写前内存已解析的完整归档，传入即可启用分层快照判断 */
    beforeArchive?: LoadedVprArchive;
    /** 写后即将落盘的附属条目列表（缺省视作与写前一致） */
    afterExtraEntries?: PreservedZipEntry[];
    /** 写前 sequence 快照副本（当 beforeArchive.sequence 已被原地修改时传入） */
    beforeSequence?: VprSequence;
  }): Promise<SnapshotRecord> {
    const absPath = path.resolve(params.projectPath);
    const dir = this.projectDir(absPath);
    await fs.mkdir(dir, { recursive: true });

    const ts = new Date().toISOString().replace(/[:.]/g, "-");
    const rand = crypto.randomBytes(3).toString("hex");
    const snapshotId = `snap_${ts}_${rand}`;

    let record: SnapshotRecord;

    const beforeExtra = params.beforeArchive?.extraEntries;
    const beforeManifest = beforeExtra ? computeExtraEntriesManifest(beforeExtra) : null;
    const useTieredJsonDelta =
      Boolean(params.beforeArchive) &&
      beforeManifest !== null &&
      beforeManifest.totalBytes >= this.tieredSnapshotThresholdBytes;

    if (useTieredJsonDelta && params.beforeArchive && beforeManifest) {
      const seqToSave = params.beforeSequence ?? params.beforeArchive.sequence;
      const snapshotPath = path.join(dir, `${snapshotId}.sequence.json`);
      const seqJson = JSON.stringify(seqToSave);
      await fs.writeFile(snapshotPath, seqJson, "utf8");

      // 计算哪些写前资产在写后仍会留在磁盘 .vpr 中（按 sha256 匹配即可无损找回）
      const afterExtra = params.afterExtraEntries ?? beforeExtra!;
      const afterHashes = new Set<string>();
      for (const item of afterExtra) {
        if (!item.dir) {
          afterHashes.add(computeSha256(item.data));
        }
      }

      // 仅归档即将从磁盘 .vpr 消失或被替换的音频/附属资产到 CAS blobs/
      let copiedBlobBytes = 0;
      const beforeDataByName = new Map<string, Uint8Array>();
      for (const item of beforeExtra!) {
        if (!item.dir) {
          beforeDataByName.set(item.name, item.data);
        }
      }
      for (const asset of beforeManifest.assets) {
        if (asset.dir || !asset.sha256) continue;
        if (!afterHashes.has(asset.sha256)) {
          const data = beforeDataByName.get(asset.name);
          if (data) {
            await this.archiveBlobIfNeeded(absPath, asset.sha256, data);
            copiedBlobBytes += asset.sizeBytes;
          }
        }
      }

      const savedAudioCopyBytes = Math.max(0, beforeManifest.totalBytes - copiedBlobBytes);

      record = {
        snapshotId,
        projectPath: absPath,
        projectHash: this.projectHash(absPath),
        snapshotPath,
        createdAt: new Date().toISOString(),
        action: params.action,
        summary: params.summary,
        beforeSha256: params.beforeSha256,
        format: "json_delta",
        audioEntriesHash: beforeManifest.aggregateHash,
        extraAssets: beforeManifest.assets,
        snapshotSizeBytes: Buffer.byteLength(seqJson, "utf8"),
        savedAudioCopyBytes,
      };
    } else {
      const snapshotPath = path.join(dir, `${snapshotId}.vpr`);
      await fs.copyFile(absPath, snapshotPath);
      const stat = await fs.stat(snapshotPath);

      record = {
        snapshotId,
        projectPath: absPath,
        projectHash: this.projectHash(absPath),
        snapshotPath,
        createdAt: new Date().toISOString(),
        action: params.action,
        summary: params.summary,
        beforeSha256: params.beforeSha256,
        format: "full_vpr",
        snapshotSizeBytes: stat.size,
        savedAudioCopyBytes: 0,
      };
      if (beforeManifest) {
        record.audioEntriesHash = beforeManifest.aggregateHash;
      }
    }

    const index = await this.readIndex(absPath);
    index.records.unshift(record);

    // 超出保留上限时清理最旧快照并回收无引用 blob
    if (index.records.length > this.maxSnapshotsPerProject) {
      const removed = index.records.splice(this.maxSnapshotsPerProject);
      for (const old of removed) {
        await fs.rm(old.snapshotPath, { force: true }).catch(() => undefined);
      }
      await this.gcUnusedBlobs(absPath, index);
    }

    await this.writeIndex(absPath, index);
    return record;
  }

  async updateSnapshotAfterHash(
    projectPath: string,
    snapshotId: string,
    afterSha256: string,
  ): Promise<void> {
    const index = await this.readIndex(projectPath);
    const rec = index.records.find((r) => r.snapshotId === snapshotId);
    if (rec) {
      rec.afterSha256 = afterSha256;
      await this.writeIndex(projectPath, index);
    }
  }

  async listSnapshots(projectPath: string, limit: number = 20): Promise<SnapshotRecord[]> {
    const index = await this.readIndex(projectPath);
    return index.records.slice(0, Math.max(1, limit));
  }

  /**
   * 依据 json_delta 快照的 extraAssets 清单，从当前磁盘归档与 CAS blobs/ 无损组装回全部 extraEntries。
   */
  private async reconstructExtraEntries(
    projectPath: string,
    assets: SnapshotAssetRef[],
    currentArchive: LoadedVprArchive | null,
  ): Promise<PreservedZipEntry[]> {
    const currentBySha = new Map<string, Uint8Array>();
    if (currentArchive) {
      for (const item of currentArchive.extraEntries) {
        if (!item.dir) {
          currentBySha.set(computeSha256(item.data), item.data);
        }
      }
    }

    const restored: PreservedZipEntry[] = [];
    for (const asset of assets) {
      if (asset.dir) {
        restored.push({ name: asset.name, dir: true, data: new Uint8Array(0) });
        continue;
      }

      // 优先复用当前 .vpr 中仍存在的同哈希音频（零磁盘读取开销）
      const liveData = currentBySha.get(asset.sha256);
      if (liveData) {
        restored.push({ name: asset.name, dir: false, data: liveData });
        continue;
      }

      // 回退从 CAS blobs/<sha256>.bin 读取并校验哈希完整性
      const bPath = this.blobPath(projectPath, asset.sha256);
      let blobBuf: Buffer;
      try {
        blobBuf = await fs.readFile(bPath);
      } catch {
        throw new BridgeError(
          "SNAPSHOT_NOT_FOUND",
          `分层快照重建失败：缺失音频资产 ${asset.name} (sha256=${asset.sha256.slice(0, 12)})，既不在当前工程也不在本地 blobs 仓库中。`,
          {
            details: { projectPath, assetName: asset.name, sha256: asset.sha256 },
            recoveryHint: "可能目标工程在外部手动删除了原音频轨，请检查外部备份或改选更早的 full_vpr 快照。",
          },
        );
      }
      const actualSha = computeSha256(blobBuf);
      if (actualSha !== asset.sha256) {
        throw new BridgeError(
          "INTERNAL_ERROR",
          `本地快照音频块校验失败 (${asset.name})，期望 ${asset.sha256.slice(0, 12)} 实际 ${actualSha.slice(0, 12)}。`,
          { details: { blobPath: bPath } },
        );
      }
      restored.push({
        name: asset.name,
        dir: false,
        data: new Uint8Array(blobBuf.buffer, blobBuf.byteOffset, blobBuf.byteLength),
      });
    }

    return restored;
  }

  /**
   * 将目标 .vpr 原子回滚到指定 snapshotId（缺省则回滚到最近一次快照），并先备份当前状态以支持二次反悔。
   */
  async rollback(
    projectPath: string,
    snapshotId?: string,
  ): Promise<{
    restoredSnapshot: SnapshotRecord;
    safetySnapshot: SnapshotRecord | null;
    restoredSha256: string;
  }> {
    const absPath = path.resolve(projectPath);
    const index = await this.readIndex(absPath);

    const target = snapshotId
      ? index.records.find((r) => r.snapshotId === snapshotId)
      : index.records[0];

    if (!target) {
      throw new BridgeError(
        "SNAPSHOT_NOT_FOUND",
        snapshotId ? `找不到快照 ${snapshotId}` : "该工程暂无可回滚的本地快照。",
        { details: { projectPath: absPath, snapshotId } },
      );
    }

    // 检查快照文件是否存在
    try {
      await fs.access(target.snapshotPath);
    } catch {
      throw new BridgeError("SNAPSHOT_NOT_FOUND", `快照文件已丢失: ${target.snapshotPath}`, {
        details: { snapshotId: target.snapshotId, snapshotPath: target.snapshotPath },
      });
    }

    const format = target.format ?? (target.snapshotPath.endsWith(".sequence.json") ? "json_delta" : "full_vpr");

    // 尝试读取当前磁盘工程（用于安全备份与 json_delta 资产复用）
    let currentArchive: LoadedVprArchive | null = null;
    try {
      currentArchive = await readVprArchive(absPath);
    } catch {
      currentArchive = null;
    }

    if (format === "json_delta") {
      const rawSeq = await fs.readFile(target.snapshotPath, "utf8");
      const restoredSequence = JSON.parse(rawSeq) as VprSequence;
      const restoredExtraEntries = await this.reconstructExtraEntries(
        absPath,
        target.extraAssets ?? [],
        currentArchive,
      );

      // 回滚前给当前磁盘版本也拍一个轻量安全快照（若当前有回滚后会消失的音频，自动归档至 blobs/）
      let safetySnapshot: SnapshotRecord | null = null;
      if (currentArchive && currentArchive.sha256 !== target.beforeSha256) {
        safetySnapshot = await this.createSnapshot({
          projectPath: absPath,
          action: "pre_rollback_backup",
          summary: `回滚到 ${target.snapshotId} 前的自动保护备份`,
          beforeSha256: currentArchive.sha256,
          beforeArchive: currentArchive,
          afterExtraEntries: restoredExtraEntries,
        });
      }

      const written = await writeVprArchiveAtomic(absPath, restoredSequence, restoredExtraEntries, {
        audioCompression: this.audioZipCompression,
      });

      return {
        restoredSnapshot: target,
        safetySnapshot,
        restoredSha256: written.sha256,
      };
    }

    // full_vpr 快照：字节级原样恢复
    let safetySnapshot: SnapshotRecord | null = null;
    try {
      const currentSha = currentArchive ? currentArchive.sha256 : await computeFileSha256(absPath);
      if (currentSha !== target.beforeSha256) {
        if (currentArchive) {
          const targetArchive = await readVprArchive(target.snapshotPath).catch(() => null);
          const snapOpts: Parameters<SnapshotStore["createSnapshot"]>[0] = {
            projectPath: absPath,
            action: "pre_rollback_backup",
            summary: `回滚到 ${target.snapshotId} 前的自动保护备份`,
            beforeSha256: currentSha,
            beforeArchive: currentArchive,
          };
          if (targetArchive) {
            snapOpts.afterExtraEntries = targetArchive.extraEntries;
          }
          safetySnapshot = await this.createSnapshot(snapOpts);
        } else {
          safetySnapshot = await this.createSnapshot({
            projectPath: absPath,
            action: "pre_rollback_backup",
            summary: `回滚到 ${target.snapshotId} 前的自动保护备份`,
            beforeSha256: currentSha,
          });
        }
      }
    } catch {
      // 当前文件可能已不存在，继续恢复
    }

    // 原子覆盖恢复
    const dir = path.dirname(absPath);
    await fs.mkdir(dir, { recursive: true });
    const tmpPath = path.join(
      dir,
      `.${path.basename(absPath)}.restore-${process.pid}-${crypto.randomBytes(4).toString("hex")}`,
    );
    await fs.copyFile(target.snapshotPath, tmpPath);
    await fs.rename(tmpPath, absPath);

    const restoredSha256 = await computeFileSha256(absPath);
    return {
      restoredSnapshot: target,
      safetySnapshot,
      restoredSha256,
    };
  }
}
