import fs from "node:fs/promises";
import { getEditorStatus } from "../editor/vocaloid6.js";
import { listWatchDirWavs } from "../review/preflight.js";
import { okResult, type BridgeRuntime } from "../runtime.js";
import type { ToolResult } from "../types/protocol.js";
import { discoverVoicebanks } from "../voicebanks/registry.js";
import { computeFileSha256 } from "../vpr/archive.js";

export interface StatusParams {
  includeUnindexedBuiltins?: boolean;
}

export async function handleStatus(
  runtime: BridgeRuntime,
  params: StatusParams = {},
): Promise<ToolResult<Record<string, unknown>>> {
  const [editor, voicebanks, watchWavs] = await Promise.all([
    getEditorStatus(runtime.config.editorExeOverride),
    discoverVoicebanks(runtime.config.voicebankCachePath, {
      includeUnindexedBuiltins: params.includeUnindexedBuiltins ?? true,
    }),
    listWatchDirWavs(runtime.config.watchDir),
  ]);

  let activeProject: Record<string, unknown> | null = null;
  if (runtime.activeProjectPath) {
    try {
      const stat = await fs.stat(runtime.activeProjectPath);
      const sha256 = await computeFileSha256(runtime.activeProjectPath);
      const snapshots = await runtime.snapshotStore.listSnapshots(runtime.activeProjectPath, 5);
      activeProject = {
        path: runtime.activeProjectPath,
        exists: true,
        sizeBytes: stat.size,
        modifiedAt: stat.mtime.toISOString(),
        sha256,
        snapshotCount: snapshots.length,
        latestSnapshotId: snapshots[0]?.snapshotId ?? null,
      };
    } catch {
      activeProject = {
        path: runtime.activeProjectPath,
        exists: false,
      };
    }
  }

  const usableVoicebanks = voicebanks.filter((v) => v.usable);
  return okResult({
    bridge: {
      name: "vocaloid6-agent-bridge",
      version: "1.0.0",
      nodeVersion: process.version,
      stateDir: runtime.config.stateDir,
      snapshotsDir: runtime.config.snapshotsDir,
      watchDir: runtime.config.watchDir,
    },
    composerProvider: {
      defaultEngine: runtime.config.externalComposerUrl ? "external_http (fallback: builtin)" : "builtin",
      externalConfigured: Boolean(runtime.config.externalComposerUrl),
      externalUrl: runtime.config.externalComposerUrl ?? null,
    },
    editor,
    activeProject,
    voicebanks: {
      total: voicebanks.length,
      usableCount: usableVoicebanks.length,
      items: voicebanks,
    },
    watchFolder: {
      dir: runtime.config.watchDir,
      wavCount: watchWavs.length,
      latestWav: watchWavs[0]?.path ?? null,
    },
  });
}
