import {
  analyzeWavBasic,
  runStaticPreflight,
} from "../review/preflight.js";
import { analyzeScoreAudioAlignment } from "../review/score-audio-align.js";
import { okResult, type BridgeRuntime } from "../runtime.js";
import { BridgeError, type ToolResult } from "../types/protocol.js";
import { discoverVoicebanks, parsePitchInput } from "../voicebanks/registry.js";
import { computeFileSha256, readVprArchive } from "../vpr/archive.js";

export interface ReviewParams {
  operation: "preflight" | "wav_basic" | "watch_folder" | "score_audio_align";
  args?: Record<string, unknown>;
}

export async function handleReview(
  runtime: BridgeRuntime,
  params: ReviewParams,
): Promise<ToolResult<Record<string, unknown>>> {
  const args = params.args ?? {};

  if (params.operation === "watch_folder") {
    const activeVprPath =
      typeof args.projectPath === "string" && args.projectPath.trim()
        ? args.projectPath.trim()
        : runtime.activeProjectPath;
    let activeSha: string | null = null;
    if (activeVprPath) {
      try {
        activeSha = await computeFileSha256(activeVprPath);
      } catch {
        activeSha = null;
      }
    }

    const scanned = await runtime.watchStore.scanAndBind({
      projectPath: activeVprPath,
      projectSha256: activeSha,
    });
    return okResult({
      operation: "watch_folder",
      watchDir: scanned.watchDir,
      count: scanned.files.length,
      newlyLinkedCount: scanned.newlyLinkedCount,
      files: scanned.files,
    });
  }

  if (params.operation === "wav_basic") {
    const activeVprPath =
      typeof args.projectPath === "string" && args.projectPath.trim()
        ? args.projectPath.trim()
        : runtime.activeProjectPath;
    let activeSha: string | null = null;
    if (activeVprPath) {
      try {
        activeSha = await computeFileSha256(activeVprPath);
      } catch {
        activeSha = null;
      }
    }

    let wavPath = typeof args.wavPath === "string" ? args.wavPath.trim() : "";
    let vprBinding;

    if (!wavPath) {
      const scanned = await runtime.watchStore.scanAndBind({
        projectPath: activeVprPath,
        projectSha256: activeSha,
      });
      const latest = scanned.files[0];
      if (!latest) {
        throw new BridgeError(
          "TARGET_NOT_FOUND",
          `热文件夹 (${runtime.config.watchDir}) 中尚无 WAV 文件，且未指定 wavPath。`,
          {
            recoveryHint: "请在 VOCALOID6 中手动导出干声 WAV 到热文件夹，或显式传入 wavPath。",
          },
        );
      }
      wavPath = latest.wavPath;
      vprBinding = latest;
    } else {
      vprBinding = await runtime.watchStore.getOrLinkWav(wavPath, {
        projectPath: activeVprPath,
        projectSha256: activeSha,
      });
    }

    const report = await analyzeWavBasic(wavPath);
    return okResult(
      {
        operation: "wav_basic",
        qcStage: "lightweight_bs1770",
        vprBinding,
        report,
      },
      { warnings: report.warnings },
    );
  }

  if (params.operation === "preflight") {
    const projectPath = runtime.resolveProjectPath(
      typeof args.projectPath === "string" ? args.projectPath : undefined,
    );
    const [archive, voicebanks] = await Promise.all([
      readVprArchive(projectPath),
      discoverVoicebanks(runtime.config.voicebankCachePath, { includeUnindexedBuiltins: false }),
    ]);

    const preflightOpts: Parameters<typeof runStaticPreflight>[2] = {};
    if (typeof args.minPitch === "number" || typeof args.minPitch === "string") {
      preflightOpts.minPitch = parsePitchInput(args.minPitch, "minPitch");
    }
    if (typeof args.maxPitch === "number" || typeof args.maxPitch === "string") {
      preflightOpts.maxPitch = parsePitchInput(args.maxPitch, "maxPitch");
    }
    if (typeof args.minNoteMs === "number") preflightOpts.minNoteMs = args.minNoteMs;
    if (typeof args.enableJaPronunciationHints === "boolean") {
      preflightOpts.enableJaPronunciationHints = args.enableJaPronunciationHints;
    }

    const report = runStaticPreflight(archive.sequence, voicebanks, preflightOpts);
    return okResult({
      operation: "preflight",
      projectPath: archive.filePath,
      fileSha256: archive.sha256,
      report,
    });
  }

  if (params.operation === "score_audio_align") {
    const projectPath = runtime.resolveProjectPath(
      typeof args.projectPath === "string" ? args.projectPath : undefined,
    );
    const archive = await readVprArchive(projectPath);

    let wavPath = typeof args.wavPath === "string" ? args.wavPath.trim() : "";
    let vprBinding;
    if (!wavPath) {
      const scanned = await runtime.watchStore.scanAndBind({
        projectPath: archive.filePath,
        projectSha256: archive.sha256,
      });
      const latest = scanned.files[0];
      if (!latest) {
        throw new BridgeError(
          "TARGET_NOT_FOUND",
          `热文件夹 (${runtime.config.watchDir}) 中尚无 WAV 文件，且未指定 wavPath。`,
          {
            recoveryHint: "请先从 VOCALOID6 导出纯干声 WAV 到热文件夹，或显式传入 wavPath。",
          },
        );
      }
      wavPath = latest.wavPath;
      vprBinding = latest;
    } else {
      vprBinding = await runtime.watchStore.getOrLinkWav(wavPath, {
        projectPath: archive.filePath,
        projectSha256: archive.sha256,
      });
    }

    const alignOpts: Parameters<typeof analyzeScoreAudioAlignment>[2] = {};
    if (typeof args.trackIndex === "number") alignOpts.trackIndex = args.trackIndex;
    if (typeof args.partIndex === "number" || args.partIndex === "all") {
      alignOpts.partIndex = args.partIndex;
    }
    if (typeof args.audioOffsetSec === "number") alignOpts.audioOffsetSec = args.audioOffsetSec;
    if (typeof args.pitchToleranceCents === "number") {
      alignOpts.pitchToleranceCents = args.pitchToleranceCents;
    }
    if (typeof args.timingToleranceMs === "number") {
      alignOpts.timingToleranceMs = args.timingToleranceMs;
    }
    if (typeof args.searchWindowMs === "number") alignOpts.searchWindowMs = args.searchWindowMs;
    if (typeof args.onlyIssues === "boolean") alignOpts.onlyIssues = args.onlyIssues;

    const alignment = await analyzeScoreAudioAlignment(archive.sequence, wavPath, alignOpts);
    return okResult({
      operation: "score_audio_align",
      qcStage: "deep_score_audio_alignment",
      projectPath: archive.filePath,
      fileSha256: archive.sha256,
      vprBinding,
      alignment,
    });
  }

  throw new BridgeError("INVALID_ARGS", `v6_review 不支持 operation: ${String(params.operation)}`);
}
