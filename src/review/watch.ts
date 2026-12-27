import fs from "node:fs/promises";
import path from "node:path";
import { computeFileSha256 } from "../vpr/archive.js";

/**
 * 热文件夹 WAV 监听与 .vpr 版本哈希自动绑定仓库。
 * 当用户在 VOCALOID6 手动导出干声 WAV 到热文件夹时，自动关联到当前活跃 .vpr 的 SHA-256，
 * 并持久化绑定记录以便多轮调教对比追踪。
 */

export interface WatchWavBinding {
  wavPath: string;
  wavFileName: string;
  wavSha256: string;
  wavSizeBytes: number;
  wavModifiedAt: string;
  boundVprPath: string | null;
  boundVprSha256: string | null;
  linkedAt: string;
}

interface WatchBindingsFile {
  updatedAt: string;
  lastProjectPath: string | null;
  lastProjectSha256: string | null;
  bindings: WatchWavBinding[];
}

export class WatchFolderStore {
  private readonly storePath: string;

  constructor(
    public readonly watchDir: string,
    stateDir: string,
  ) {
    this.storePath = path.join(stateDir, "watch-bindings.json");
  }

  private async readStore(): Promise<WatchBindingsFile> {
    try {
      const raw = await fs.readFile(this.storePath, "utf8");
      const parsed = JSON.parse(raw) as WatchBindingsFile;
      if (Array.isArray(parsed.bindings)) {
        return parsed;
      }
    } catch {
      // 首次初始化
    }
    return {
      updatedAt: new Date().toISOString(),
      lastProjectPath: null,
      lastProjectSha256: null,
      bindings: [],
    };
  }

  private async writeStore(data: WatchBindingsFile): Promise<void> {
    await fs.mkdir(path.dirname(this.storePath), { recursive: true });
    data.updatedAt = new Date().toISOString();
    await fs.writeFile(this.storePath, JSON.stringify(data, null, 2), "utf8");
  }

  /** 记录当前活跃 .vpr 的最新版本哈希，供后续新导出的 WAV 自动绑定 */
  async recordActiveProjectRevision(projectPath: string, sha256: string): Promise<void> {
    const store = await this.readStore();
    store.lastProjectPath = path.resolve(projectPath);
    store.lastProjectSha256 = sha256;
    await this.writeStore(store);
  }

  /**
   * 扫描热文件夹中的所有 .wav 文件：
   * - 对新出现或内容哈希更新的 WAV，自动绑定到当前活跃 .vpr 版本哈希；
   * - 已绑定且哈希未变的 WAV 保持其原始版本绑定记录。
   */
  async scanAndBind(activeContext?: {
    projectPath?: string | null;
    projectSha256?: string | null;
  }): Promise<{
    watchDir: string;
    newlyLinkedCount: number;
    files: WatchWavBinding[];
  }> {
    const store = await this.readStore();

    // 确定用于新导出 WAV 的目标 .vpr 版本哈希
    let targetVprPath = activeContext?.projectPath
      ? path.resolve(activeContext.projectPath)
      : store.lastProjectPath;
    let targetVprSha = activeContext?.projectSha256 ?? store.lastProjectSha256;

    if (targetVprPath && !targetVprSha) {
      try {
        targetVprSha = await computeFileSha256(targetVprPath);
      } catch {
        targetVprSha = null;
      }
    }

    let entries: Array<{ path: string; name: string; mtimeMs: number; sizeBytes: number }> = [];
    try {
      const dirEntries = await fs.readdir(this.watchDir, { withFileTypes: true });
      for (const ent of dirEntries) {
        if (!ent.isFile() || !ent.name.toLowerCase().endsWith(".wav")) continue;
        const full = path.join(this.watchDir, ent.name);
        const st = await fs.stat(full);
        entries.push({
          path: path.resolve(full),
          name: ent.name,
          mtimeMs: st.mtimeMs,
          sizeBytes: st.size,
        });
      }
      entries = entries.sort((a, b) => b.mtimeMs - a.mtimeMs);
    } catch {
      entries = [];
    }

    const existingByPathAndHash = new Map<string, WatchWavBinding>();
    for (const b of store.bindings) {
      existingByPathAndHash.set(`${b.wavPath.toLowerCase()}::${b.wavSha256}`, b);
    }

    let newlyLinkedCount = 0;
    const currentFiles: WatchWavBinding[] = [];

    for (const item of entries) {
      const wavSha256 = await computeFileSha256(item.path);
      const cacheKey = `${item.path.toLowerCase()}::${wavSha256}`;
      const existing = existingByPathAndHash.get(cacheKey);
      if (existing) {
        currentFiles.push(existing);
      } else {
        const binding: WatchWavBinding = {
          wavPath: item.path,
          wavFileName: item.name,
          wavSha256,
          wavSizeBytes: item.sizeBytes,
          wavModifiedAt: new Date(item.mtimeMs).toISOString(),
          boundVprPath: targetVprPath ?? null,
          boundVprSha256: targetVprSha ?? null,
          linkedAt: new Date().toISOString(),
        };
        store.bindings.unshift(binding);
        existingByPathAndHash.set(cacheKey, binding);
        currentFiles.push(binding);
        newlyLinkedCount++;
      }
    }

    if (newlyLinkedCount > 0) {
      // 最多保留最近 100 条绑定历史
      store.bindings = store.bindings.slice(0, 100);
      await this.writeStore(store);
    }

    return {
      watchDir: this.watchDir,
      newlyLinkedCount,
      files: currentFiles,
    };
  }

  /** 为单个显式指定或热文件夹 WAV 查回或创建绑定记录 */
  async getOrLinkWav(
    wavPath: string,
    activeContext?: { projectPath?: string | null; projectSha256?: string | null },
  ): Promise<WatchWavBinding> {
    const absWav = path.resolve(wavPath);
    const stat = await fs.stat(absWav);
    const wavSha256 = await computeFileSha256(absWav);
    const store = await this.readStore();

    const existing = store.bindings.find(
      (b) => b.wavPath.toLowerCase() === absWav.toLowerCase() && b.wavSha256 === wavSha256,
    );
    if (existing) {
      return existing;
    }

    let targetVprPath = activeContext?.projectPath
      ? path.resolve(activeContext.projectPath)
      : store.lastProjectPath;
    let targetVprSha = activeContext?.projectSha256 ?? store.lastProjectSha256;
    if (targetVprPath && !targetVprSha) {
      try {
        targetVprSha = await computeFileSha256(targetVprPath);
      } catch {
        targetVprSha = null;
      }
    }

    const binding: WatchWavBinding = {
      wavPath: absWav,
      wavFileName: path.basename(absWav),
      wavSha256,
      wavSizeBytes: stat.size,
      wavModifiedAt: stat.mtime.toISOString(),
      boundVprPath: targetVprPath ?? null,
      boundVprSha256: targetVprSha ?? null,
      linkedAt: new Date().toISOString(),
    };
    store.bindings.unshift(binding);
    store.bindings = store.bindings.slice(0, 100);
    await this.writeStore(store);
    return binding;
  }
}
