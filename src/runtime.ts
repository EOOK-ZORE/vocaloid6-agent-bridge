import path from "node:path";
import { loadBridgeConfig, type BridgeConfig } from "./config.js";
import { ContextGuard } from "./guard/context.js";
import { SnapshotStore } from "./guard/snapshot.js";
import { WatchFolderStore } from "./review/watch.js";
import { BridgeError, type ToolFailure, type ToolResult, type ToolSuccess } from "./types/protocol.js";

export class BridgeRuntime {
  public readonly config: BridgeConfig;
  public readonly contextGuard: ContextGuard;
  public readonly snapshotStore: SnapshotStore;
  public readonly watchStore: WatchFolderStore;
  public activeProjectPath: string | null;

  constructor(config?: Partial<BridgeConfig>) {
    const base = loadBridgeConfig();
    const resolvedStateDir = config?.stateDir ? path.resolve(config.stateDir) : base.stateDir;
    const derivedFromState: Partial<BridgeConfig> = config?.stateDir
      ? {
          stateDir: resolvedStateDir,
          snapshotsDir: path.join(resolvedStateDir, "snapshots"),
          locksDir: path.join(resolvedStateDir, "locks"),
          voicebankCachePath: path.join(resolvedStateDir, "voicebanks.local.json"),
          watchDir: path.join(resolvedStateDir, "watch"),
        }
      : {};
    this.config = {
      ...base,
      ...derivedFromState,
      ...config,
      stateDir: resolvedStateDir,
    };
    this.contextGuard = new ContextGuard(
      this.config.persistContexts
        ? {
            persistPath: path.join(this.config.stateDir, "contexts.json"),
            persistTtlMs: this.config.contextTtlMinutes * 60 * 1000,
          }
        : {},
    );
    this.snapshotStore = new SnapshotStore(
      this.config.snapshotsDir,
      this.config.maxSnapshotsPerProject,
      {
        tieredSnapshotThresholdBytes: this.config.tieredSnapshotThresholdBytes,
        audioZipCompression: this.config.audioZipCompression,
      },
    );
    this.watchStore = new WatchFolderStore(this.config.watchDir, this.config.stateDir);
    this.activeProjectPath = this.config.defaultProjectPath ?? null;
  }

  resolveProjectPath(explicitPath?: string): string {
    const target = explicitPath?.trim() || this.activeProjectPath;
    if (!target) {
      throw new BridgeError(
        "INVALID_ARGS",
        "未指定 projectPath，且当前尚未绑定活动工程。",
        {
          recoveryHint:
            "请传入 projectPath 参数（CLI 可用 --project），或先调用 v6_editor(operation='bind_project') / v6_command(action='create_project') 绑定一个 .vpr 文件。",
        },
      );
    }
    return path.resolve(target);
  }
}

export function stringifyPayload(payload: unknown, pretty: boolean): string {
  return pretty ? JSON.stringify(payload, null, 2) : JSON.stringify(payload);
}

export function okResult<T extends Record<string, unknown>>(
  data: T,
  options?: { warnings?: string[]; nextStepHint?: string },
): ToolSuccess<T> {
  const res: ToolSuccess<T> = { ok: true, data };
  if (options?.warnings && options.warnings.length > 0) {
    res.warnings = options.warnings;
  }
  if (options?.nextStepHint) {
    res.nextStepHint = options.nextStepHint;
  }
  return res;
}

export function toFailureResult(err: unknown): ToolFailure {
  if (err instanceof BridgeError) {
    const failure: ToolFailure = {
      ok: false,
      error: {
        code: err.code,
        message: err.message,
      },
    };
    if (err.details) {
      failure.error.details = err.details;
    }
    if (err.recoveryHint) {
      failure.error.recoveryHint = err.recoveryHint;
    }
    return failure;
  }
  return {
    ok: false,
    error: {
      code: "INTERNAL_ERROR",
      message: err instanceof Error ? err.message : String(err),
    },
  };
}

export async function runToolSafely<T extends Record<string, unknown>>(
  fn: () => Promise<ToolResult<T>>,
): Promise<ToolResult<T>> {
  try {
    return await fn();
  } catch (err) {
    return toFailureResult(err);
  }
}
