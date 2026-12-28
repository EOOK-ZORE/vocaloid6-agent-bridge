import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BridgeError } from "../types/protocol.js";

export interface LockMetadata {
  pid: number;
  startedAt: string;
  host: string;
  projectPath?: string;
  action?: string;
}

export interface AcquireLockOptions {
  waitMs?: number;
  metadata?: Partial<Omit<LockMetadata, "pid" | "startedAt" | "host">>;
}

export interface LockInspectionItem {
  lockFile: string;
  metadata: LockMetadata | null;
  alive: boolean | null;
  stale: boolean;
  sameHost: boolean | null;
}

export interface CleanStaleLocksResult {
  inspected: LockInspectionItem[];
  removed: string[];
  keptActive: string[];
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * 判断本机 PID 是否仍存活。
 * - ESRCH 表示进程已退出（确认死亡）；
 * - EPERM 表示进程存在但无权发信号（视为存活）；
 * - 其他异常保守视为存活，绝不误杀活锁。
 */
export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ESRCH") return false;
    return true;
  }
}

export function getProjectLockPath(locksDir: string, projectPath: string): string {
  const resolved = path.resolve(projectPath);
  const key = process.platform === "win32" ? resolved.toLowerCase() : resolved;
  const hash = crypto.createHash("sha256").update(key).digest("hex").slice(0, 16);
  return path.join(path.resolve(locksDir), `proj_${hash}.lock`);
}

export function readLockMetadata(file: string): LockMetadata | null {
  try {
    const raw = fs.readFileSync(file, "utf8").trim();
    if (!raw) return null;
    if (/^\d+$/.test(raw)) {
      const pid = Number.parseInt(raw, 10);
      return Number.isInteger(pid) && pid > 0
        ? { pid, startedAt: "", host: os.hostname() }
        : null;
    }
    const parsed = JSON.parse(raw) as Partial<LockMetadata>;
    if (!parsed || typeof parsed.pid !== "number" || !Number.isInteger(parsed.pid) || parsed.pid <= 0) {
      return null;
    }
    const meta: LockMetadata = {
      pid: parsed.pid,
      startedAt: typeof parsed.startedAt === "string" ? parsed.startedAt : "",
      host: typeof parsed.host === "string" ? parsed.host : "",
    };
    if (typeof parsed.projectPath === "string") meta.projectPath = parsed.projectPath;
    if (typeof parsed.action === "string") meta.action = parsed.action;
    return meta;
  } catch {
    return null;
  }
}

/**
 * 仅在确认锁由本机已退出进程遗留时，执行两步原子回收（rename → unlink），
 * 防止并发回收误删其他进程刚刚新建的有效锁。
 */
function tryReclaimStaleLock(file: string): boolean {
  const meta = readLockMetadata(file);
  if (!meta) return false;
  const sameHost = !meta.host || meta.host === os.hostname();
  if (!sameHost || isProcessAlive(meta.pid)) return false;

  const reclaimPath = `${file}.reclaim-${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
  try {
    fs.renameSync(file, reclaimPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === "ENOENT";
  }
  try {
    fs.unlinkSync(reclaimPath);
  } catch {
    // 忽略临时名清理失败，原锁槽位已释放
  }
  return true;
}

/**
 * 跨进程互斥锁（基于 O_EXCL / flag:"wx"）。
 * 绝不按锁龄超时强抢活锁（大伴奏打包可能耗时较久），仅在确认持有 PID 已退出时自动安全回收。
 */
export function acquireLock(
  file: string,
  waitOrOptions: number | AcquireLockOptions = 0,
): () => void {
  const opts: AcquireLockOptions =
    typeof waitOrOptions === "number" ? { waitMs: waitOrOptions } : waitOrOptions;
  const waitMs = opts.waitMs ?? 0;

  fs.mkdirSync(path.dirname(file), { recursive: true });
  const payload: LockMetadata = {
    pid: process.pid,
    startedAt: new Date().toISOString(),
    host: os.hostname(),
    ...(opts.metadata?.projectPath ? { projectPath: path.resolve(opts.metadata.projectPath) } : {}),
    ...(opts.metadata?.action ? { action: opts.metadata.action } : {}),
  };
  const serialized = JSON.stringify(payload);
  const deadline = Date.now() + waitMs;

  for (;;) {
    try {
      fs.writeFileSync(file, serialized, { flag: "wx" });
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;

      // 确认原进程已死则原子回收后立刻重抢
      if (tryReclaimStaleLock(file)) {
        continue;
      }

      if (Date.now() >= deadline) {
        const owner = readLockMetadata(file);
        const ownerDesc = owner
          ? ` (PID ${owner.pid}${owner.action ? `, action=${owner.action}` : ""}${owner.startedAt ? `, startedAt=${owner.startedAt}` : ""})`
          : "";
        throw new BridgeError("BRIDGE_BUSY", `Bridge 正在写入，锁文件已被占用: ${file}${ownerDesc}`, {
          details: {
            lockFile: file,
            owner,
          },
          recoveryHint:
            "请等待正在进行的写入完成后重新查询。若确认持有进程已异常退出，可运行 `vocaloid6-agent-bridge doctor --clean-locks` 安全清理残留死锁。",
        });
      }
      sleepSync(10);
    }
  }

  return () => {
    try {
      fs.unlinkSync(file);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        console.error(`无法释放锁 ${file}: ${String(err)}`);
      }
    }
  };
}

function collectLockFiles(stateDir: string, locksDir: string): string[] {
  const files: string[] = [];
  const resolvedLocks = path.resolve(locksDir);
  try {
    for (const entry of fs.readdirSync(resolvedLocks, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith(".lock")) {
        files.push(path.join(resolvedLocks, entry.name));
      }
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }

  const ctxLock = path.join(path.resolve(stateDir), "contexts.json.lock");
  try {
    if (fs.statSync(ctxLock).isFile()) {
      files.push(ctxLock);
    }
  } catch {
    // 不存在则跳过
  }

  return files;
}

export function inspectLocks(stateDir: string, locksDir: string): LockInspectionItem[] {
  const files = collectLockFiles(stateDir, locksDir);
  const currentHost = os.hostname();
  return files.map((lockFile) => {
    const metadata = readLockMetadata(lockFile);
    if (!metadata) {
      return { lockFile, metadata: null, alive: null, stale: false, sameHost: null };
    }
    const sameHost = !metadata.host || metadata.host === currentHost;
    const alive = sameHost ? isProcessAlive(metadata.pid) : null;
    const stale = sameHost && alive === false;
    return { lockFile, metadata, alive, stale, sameHost };
  });
}

export function cleanStaleLocks(stateDir: string, locksDir: string): CleanStaleLocksResult {
  const inspected = inspectLocks(stateDir, locksDir);
  const removed: string[] = [];
  const keptActive: string[] = [];

  for (const item of inspected) {
    if (item.stale && tryReclaimStaleLock(item.lockFile)) {
      removed.push(item.lockFile);
    } else {
      keptActive.push(item.lockFile);
    }
  }

  return { inspected, removed, keptActive };
}
