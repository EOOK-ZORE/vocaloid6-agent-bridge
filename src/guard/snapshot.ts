import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { BridgeError, type SnapshotRecord } from "../types/protocol.js";
import { computeFileSha256 } from "../vpr/archive.js";

interface SnapshotIndexFile {
  projectPath: string;
  projectHash: string;
  records: SnapshotRecord[];
}

export class SnapshotStore {
  constructor(
    private readonly snapshotsDir: string,
    private readonly maxSnapshotsPerProject: number = 30,
  ) {}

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
   * 写前归档一份完整的 .vpr 原始二进制快照。
   */
  async createSnapshot(params: {
    projectPath: string;
    action: string;
    summary: string;
    beforeSha256: string;
  }): Promise<SnapshotRecord> {
    const absPath = path.resolve(params.projectPath);
    const dir = this.projectDir(absPath);
    await fs.mkdir(dir, { recursive: true });

    const ts = new Date().toISOString().replace(/[:.]/g, "-");
    const rand = crypto.randomBytes(3).toString("hex");
    const snapshotId = `snap_${ts}_${rand}`;
    const snapshotPath = path.join(dir, `${snapshotId}.vpr`);

    await fs.copyFile(absPath, snapshotPath);

    const record: SnapshotRecord = {
      snapshotId,
      projectPath: absPath,
      projectHash: this.projectHash(absPath),
      snapshotPath,
      createdAt: new Date().toISOString(),
      action: params.action,
      summary: params.summary,
      beforeSha256: params.beforeSha256,
    };

    const index = await this.readIndex(absPath);
    index.records.unshift(record);

    // 超出保留上限时清理最旧快照
    if (index.records.length > this.maxSnapshotsPerProject) {
      const removed = index.records.splice(this.maxSnapshotsPerProject);
      for (const old of removed) {
        await fs.rm(old.snapshotPath, { force: true }).catch(() => undefined);
      }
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

    // 回滚前给当前磁盘版本也拍一个安全快照，避免误回滚丢失当前版本
    let safetySnapshot: SnapshotRecord | null = null;
    try {
      const currentSha = await computeFileSha256(absPath);
      if (currentSha !== target.beforeSha256) {
        safetySnapshot = await this.createSnapshot({
          projectPath: absPath,
          action: "pre_rollback_backup",
          summary: `回滚到 ${target.snapshotId} 前的自动保护备份`,
          beforeSha256: currentSha,
        });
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
