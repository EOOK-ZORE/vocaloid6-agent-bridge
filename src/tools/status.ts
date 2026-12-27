import fs from "node:fs/promises";
import { getEditorStatus } from "../editor/vocaloid6.js";
import { listWatchDirWavs } from "../review/preflight.js";
import { okResult, type BridgeRuntime } from "../runtime.js";
import type { ToolResult } from "../types/protocol.js";
import { discoverVoicebanks, readLocalStylePresets } from "../voicebanks/registry.js";
import { computeFileSha256 } from "../vpr/archive.js";
import { listAllStylePresets } from "../vpr/structure.js";
import { BRIDGE_NAME, BRIDGE_VERSION } from "../version.js";

export interface StatusParams {
  includeUnindexedBuiltins?: boolean;
}

export async function handleStatus(
  runtime: BridgeRuntime,
  params: StatusParams = {},
): Promise<ToolResult<Record<string, unknown>>> {
  const [editor, voicebanks, cachedStylePresets, watchWavs] = await Promise.all([
    getEditorStatus(runtime.config.editorExeOverride),
    discoverVoicebanks(runtime.config.voicebankCachePath, {
      includeUnindexedBuiltins: params.includeUnindexedBuiltins ?? true,
    }),
    readLocalStylePresets(runtime.config.voicebankCachePath),
    listWatchDirWavs(runtime.config.watchDir),
  ]);

  const allStyles = listAllStylePresets(cachedStylePresets);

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
      name: BRIDGE_NAME,
      version: BRIDGE_VERSION,
      nodeVersion: process.version,
      stateDir: runtime.config.stateDir,
      snapshotsDir: runtime.config.snapshotsDir,
      watchDir: runtime.config.watchDir,
      audioZipCompression: runtime.config.audioZipCompression,
      tieredSnapshotThresholdBytes: runtime.config.tieredSnapshotThresholdBytes,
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
    stylePresets: {
      total: allStyles.length,
      cachedCount: cachedStylePresets.length,
      items: allStyles.map((s) => ({
        styleName: s.styleName,
        stylePresetID: s.stylePresetID,
        voiceCompID: s.voiceCompID ?? null,
        voiceName: s.voiceName ?? null,
        source: s.source,
        hasMidiEffects: Boolean(s.midiEffects && s.midiEffects.length > 0),
      })),
    },
    watchFolder: {
      dir: runtime.config.watchDir,
      wavCount: watchWavs.length,
      latestWav: watchWavs[0]?.path ?? null,
    },
  });
}
