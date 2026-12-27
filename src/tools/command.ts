import { acquireLock, getProjectLockPath } from "../guard/lock.js";
import fs from "node:fs/promises";
import path from "node:path";
import type { ScaleName, StructureName } from "../compose/generator.js";
import { generateDraftWithProvider } from "../compose/provider.js";
import {
  buildHarmonyAiTrackFromParts,
  type HarmonyIntervalType,
} from "../harmony/generator.js";
import {
  alignLyricUnitsToCount,
  prepareLyricsUnified,
  type LyricLangMode,
  type MelismaMode,
} from "../lyrics/align.js";
import { okResult, type BridgeRuntime } from "../runtime.js";
import { extractScoreTrackToVprNotes } from "../score/index.js";
import { exportSequenceToMidiFile } from "../score/midi-export.js";
import type { MonophonicStrategy } from "../score/types.js";
import {
  applyAiExpressionTuning,
  compileNoteFilter,
  matchesNoteFilter,
  upsertMidiEffect,
  type AiExpressionPresetName,
  type CompiledNoteFilter,
} from "../tuning/ai-params.js";
import { transformPartCurve, type CurveTransformOp } from "../tuning/curves.js";
import {
  BridgeError,
  type ExpectedEffect,
  type ToolResult,
} from "../types/protocol.js";
import type {
  VprAiExp,
  VprController,
  VprNote,
  VprSequence,
  VprTrack,
  VprVocalPart,
} from "../types/vpr.js";
import {
  discoverVoicebanks,
  importVoicebanksFromTemplateVpr,
  readLocalStylePresets,
  resolveVoicebank,
  setVoicebankComfortRange,
} from "../voicebanks/registry.js";
import {
  computeSha256,
  packVprBuffer,
  readVprArchive,
  writePackedVprAtomic,
  writeVprArchiveAtomic,
  type PreservedZipEntry,
} from "../vpr/archive.js";
import {
  buildAudioTrackAndAsset,
  pruneOrphanAudioAssets,
} from "../vpr/audio-track.js";
import { buildVprNote, createVprSequence } from "../vpr/builder.js";
import {
  AI_EXP_KEYS,
  barToTick,
  createDefaultAiExp,
  createDefaultAiMidiEffects,
  getBarDurationTicks,
  LANG_ID,
  SAFE_G2PA_PLACEHOLDER_PHONEME,
  TRACK_TYPE,
} from "../vpr/constants.js";
import {
  assertWritableVocalTrack,
  computeSequenceDiff,
  ensureVoiceDeclared,
  summarizeSequence,
} from "../vpr/model.js";
import {
  applyTrackMix,
  createVocalPartInTrack,
  resolveStylePreset,
  resolveTargetPartIndices,
  splitVocalPartInTrack,
  transposeTrackParts,
} from "../vpr/structure.js";

export interface CommandParams {
  action: string;
  args?: Record<string, unknown>;
  contextId?: string;
  expectedEffect?: ExpectedEffect;
}

const REVERT_HINT =
  "已原子写入 .vpr 并归档本地快照。若 VOCALOID6 已打开该工程，请直接执行 File → Revert（或按 FileRevertCommand 快捷键）1 秒热重载试听。";

async function assertNotExistsUnlessOverwrite(filePath: string, overwrite: boolean): Promise<void> {
  if (overwrite) return;
  try {
    await fs.access(filePath);
    throw new BridgeError(
      "INVALID_ARGS",
      `目标文件已存在: ${filePath}（为防误覆盖，默认禁止覆写；如确认覆盖请传 overwrite=true）`,
      { details: { projectPath: filePath } },
    );
  } catch (err) {
    if (err instanceof BridgeError) throw err;
    // ENOENT 表示文件尚不存在，可继续创建
  }
}

function getTargetPart(
  sequence: VprSequence,
  trackIndex: number,
  partIndex: number,
): { track: VprSequence["tracks"][number]; part: VprVocalPart } {
  const track = sequence.tracks[trackIndex];
  if (!track) {
    throw new BridgeError("TARGET_NOT_FOUND", `找不到轨道 #${trackIndex}`, {
      details: { trackIndex, trackCount: sequence.tracks.length },
    });
  }
  assertWritableVocalTrack(track, trackIndex);
  const part = track.parts[partIndex] as VprVocalPart | undefined;
  if (!part) {
    throw new BridgeError(
      "TARGET_NOT_FOUND",
      `轨道 #${trackIndex} 中找不到 Part #${partIndex}`,
      { details: { trackIndex, partIndex, partCount: track.parts.length } },
    );
  }
  return { track, part };
}

function validateExplicitPhonemeField(value: unknown, label: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new BridgeError(
      "PHONEME_GATE_VIOLATION",
      `${label} 提供的 phoneme 为空/null/非字符串，已拦截以防 VOCALOID6 静默丢弃音符。`,
      {
        recoveryHint:
          '请传入非空 phoneme（如 "a" 且 isProtected=false 触发官方 G2PA，或显式 X-SAMPA 且 isProtected=true）。',
      },
    );
  }
  return value.trim();
}

function clamp01(v: number): number {
  return Math.max(0, Math.min(1, Number(v.toFixed(4))));
}

interface MutationOutcome {
  summary: string;
  warnings?: string[];
  details?: Record<string, unknown>;
}

const GUARDED_MUTATION_ACTIONS = new Set<string>([
  "add_notes",
  "edit_notes",
  "delete_notes",
  "set_lyrics",
  "set_voice",
  "set_style",
  "set_midi_effects",
  "set_controllers",
  "tune_ai_expression",
  "transform_curve",
  "transpose",
  "generate_harmony",
  "add_audio_track",
  "remove_audio_track",
  "set_track_mix",
  "add_track",
  "delete_track",
  "create_part",
  "rename_part",
  "split_part",
  "delete_part",
]);

const MAX_BATCH_OPERATIONS = 50;

const PROJECT_WRITE_LOCK_ACTIONS = new Set<string>([
  "create_project",
  "compose_draft",
  "import_score",
  "rollback",
  "batch",
  ...GUARDED_MUTATION_ACTIONS,
]);

function extractExpectedChangedFields(args: Record<string, unknown>): string[] | undefined {
  if (!Array.isArray(args.expectedChangedFields)) return undefined;
  const list = args.expectedChangedFields
    .filter((x): x is string => typeof x === "string" && x.trim().length > 0)
    .map((x) => x.trim());
  return list.length > 0 ? list : undefined;
}

/**
 * 执行受乐观锁 + 分层自动本地快照 + 单次打包原子写盘保护的已有工程修改。
 * 当 args.dryRun=true（且为 batch / tune_ai_expression）时，仅在内存预览命中与结构化 Diff，不写盘、不建快照、不消费 contextId。
 */
async function executeGuardedMutation(
  runtime: BridgeRuntime,
  params: CommandParams,
  mutate: (
    sequence: VprSequence,
    args: Record<string, unknown>,
    extraEntries: PreservedZipEntry[],
  ) => Promise<MutationOutcome>,
): Promise<ToolResult<Record<string, unknown>>> {
  const args = params.args ?? {};
  const expectedEffect: ExpectedEffect = params.expectedEffect ?? "allowAlreadySatisfied";
  const isDryRun =
    args.dryRun === true && (params.action === "tune_ai_expression" || params.action === "batch");
  const expectedFields = extractExpectedChangedFields(args);
  const diffOpts = expectedFields ? { expectedFields } : undefined;
  const projectPath = runtime.resolveProjectPath(
    typeof args.projectPath === "string" ? args.projectPath : undefined,
  );

  // 1. 先做轻量凭证校验（无需先读盘算大文件哈希），再单次读取 .vpr 并复用其 SHA-256 完成乐观锁核对
  const token = runtime.contextGuard.verifyWriteContextToken(params.contextId, projectPath);
  const archive = await readVprArchive(projectPath);
  await runtime.contextGuard.verifyWriteContext(params.contextId, projectPath, archive.sha256);

  const beforeClone = structuredClone(archive.sequence);
  const beforeExtraEntries = [...archive.extraEntries];

  // 2. 在内存中执行修改（允许安全增删 Project/Audio/* 音频资产）
  const mutationInfo = await mutate(archive.sequence, args, archive.extraEntries);

  // 3. 预览模式（dryRun）：零打包、零快照、零写盘、保留 contextId 供确认后直接复用
  if (isDryRun) {
    const beforeJson = JSON.stringify(beforeClone);
    const afterJson = JSON.stringify(archive.sequence);
    const previewAfterHash =
      beforeJson === afterJson ? archive.sha256 : computeSha256(Buffer.from(afterJson, "utf8"));
    const previewDiff = computeSequenceDiff(
      beforeClone,
      archive.sequence,
      archive.sha256,
      previewAfterHash,
      diffOpts,
    );
    const payload: Record<string, unknown> = {
      action: params.action,
      dryRun: true,
      projectPath: archive.filePath,
      fileSha256: archive.sha256,
      contextIdPreserved: true,
      summary: mutationInfo.summary,
      diff: previewDiff,
    };
    if (mutationInfo.details) {
      payload.details = mutationInfo.details;
    }
    const opts: { warnings?: string[]; nextStepHint: string } = {
      nextStepHint:
        "dryRun 预览完成，未修改磁盘也未消耗 contextId；确认命中范围与 diff 无误后去掉 dryRun=true 即可正式落盘。",
    };
    if (mutationInfo.warnings && mutationInfo.warnings.length > 0) {
      opts.warnings = mutationInfo.warnings;
    }
    return okResult(payload, opts);
  }

  // 4. 仅执行一次打包（内置 phoneme 红线门禁 + 音频 STORE/DEFLATE_FAST 策略），直接复用于落盘
  const packedBuf = await packVprBuffer(archive.sequence, archive.extraEntries, {
    audioCompression: runtime.config.audioZipCompression,
  });
  const packedSha = computeSha256(packedBuf);
  const diff = computeSequenceDiff(beforeClone, archive.sequence, archive.sha256, packedSha, diffOpts);

  if (!diff.changed && expectedEffect === "mustChange") {
    throw new BridgeError(
      "NO_EFFECT_CONFLICT",
      `命令 ${params.action} 未产生任何工程变更，违反 expectedEffect="mustChange"。`,
      { details: { action: params.action, diff } },
    );
  }

  // 5. 写前归档本地分层快照（未改动大音频时仅存轻量 JSON + 哈希索引），再复用 Buffer 原子写盘
  const snapshot = await runtime.snapshotStore.createSnapshot({
    projectPath: archive.filePath,
    action: params.action,
    summary: mutationInfo.summary,
    beforeSha256: archive.sha256,
    beforeArchive: {
      ...archive,
      sequence: beforeClone,
      extraEntries: beforeExtraEntries,
    },
    afterExtraEntries: archive.extraEntries,
  });

  const written = await writePackedVprAtomic(archive.filePath, packedBuf, packedSha, async () => {
    await runtime.contextGuard.verifyWriteContext(params.contextId, projectPath);
  });
  const warnings = [...(mutationInfo.warnings ?? [])];
  await afterCommit(warnings, "吊销写入凭证", () => runtime.contextGuard.consumeContext(token.contextId));
  await afterCommit(warnings, "更新快照索引", () =>
    runtime.snapshotStore.updateSnapshotAfterHash(archive.filePath, snapshot.snapshotId, written.sha256));
  await recordRevision(runtime, written, warnings);

  const finalDiff = computeSequenceDiff(
    beforeClone,
    archive.sequence,
    archive.sha256,
    written.sha256,
    diffOpts,
  );

  const okOpts: { warnings?: string[]; nextStepHint: string } = {
    nextStepHint: REVERT_HINT,
  };
  if (warnings.length) okOpts.warnings = warnings;

  const payload: Record<string, unknown> = {
    action: params.action,
    projectPath: written.filePath,
    fileSha256: written.sha256,
    sizeBytes: written.sizeBytes,
    snapshotId: snapshot.snapshotId,
    snapshotFormat: snapshot.format ?? "full_vpr",
    savedAudioCopyBytes: snapshot.savedAudioCopyBytes ?? 0,
    diff: finalDiff,
  };
  if (mutationInfo.details) {
    payload.details = mutationInfo.details;
  }

  return okResult(payload, okOpts);
}

// Once the archive has been replaced, maintenance failures must not invite replay.
async function afterCommit(warnings: string[], label: string, run: () => unknown): Promise<void> {
  try {
    await run();
  } catch (err) {
    warnings.push(`工程已保存，请勿重复执行。${label}失败: ${String(err)}`);
  }
}

async function recordRevision(
  runtime: BridgeRuntime,
  written: { filePath: string; sha256: string },
  warnings: string[],
): Promise<void> {
  runtime.activeProjectPath = written.filePath;
  await afterCommit(warnings, "记录热文件夹版本", () =>
    runtime.watchStore.recordActiveProjectRevision(written.filePath, written.sha256));
}

export async function handleCommand(
  runtime: BridgeRuntime,
  params: CommandParams,
): Promise<ToolResult<Record<string, unknown>>> {
  const isDryRun =
    params.args?.dryRun === true && (params.action === "tune_ai_expression" || params.action === "batch");
  const explicit = params.args?.projectPath;
  const target = (typeof explicit === "string" && explicit.trim()) || runtime.activeProjectPath;
  if (!target || isDryRun || !PROJECT_WRITE_LOCK_ACTIONS.has(params.action)) {
    return executeCommand(runtime, params);
  }
  const projectPath = path.resolve(target);
  const lockFile = getProjectLockPath(runtime.config.locksDir, projectPath);
  const release = acquireLock(lockFile, {
    metadata: { projectPath, action: params.action },
  });
  try {
    return await executeCommand(runtime, params);
  } finally {
    release();
  }
}

async function executeCommand(
  runtime: BridgeRuntime,
  params: CommandParams,
): Promise<ToolResult<Record<string, unknown>>> {
  const args = params.args ?? {};
  const action = params.action;

  // ── 无需既有工程 contextId 的独立动作 ──

  if (action === "import_template_voicebanks") {
    const rawTarget =
      typeof args.templateVprPath === "string" && args.templateVprPath.trim()
        ? args.templateVprPath.trim()
        : typeof args.templatePath === "string" && args.templatePath.trim()
          ? args.templatePath.trim()
          : typeof args.directoryPath === "string" && args.directoryPath.trim()
            ? args.directoryPath.trim()
            : "";
    if (!rawTarget) {
      throw new BridgeError(
        "INVALID_ARGS",
        "import_template_voicebanks 需要 templateVprPath（单个 .vpr 或工程目录路径）。",
      );
    }
    const scanOpts: { recursive?: boolean; maxDepth?: number } = {};
    if (typeof args.recursive === "boolean") scanOpts.recursive = args.recursive;
    if (typeof args.maxDepth === "number") scanOpts.maxDepth = args.maxDepth;

    const res = await importVoicebanksFromTemplateVpr(
      rawTarget,
      runtime.config.voicebankCachePath,
      scanOpts,
    );
    const warnings =
      res.skippedFiles.length > 0
        ? res.skippedFiles.map((s) => `跳过无效文件 ${s.path}: ${s.reason}`)
        : undefined;
    return okResult(
      {
        action,
        ...res,
      },
      warnings ? { warnings } : undefined,
    );
  }

  if (action === "configure_voicebank") {
    const voice = typeof args.voice === "string" ? args.voice.trim() : "";
    const minPitch =
      typeof args.minPitch === "number" || typeof args.minPitch === "string"
        ? args.minPitch
        : undefined;
    const maxPitch =
      typeof args.maxPitch === "number" || typeof args.maxPitch === "string"
        ? args.maxPitch
        : undefined;
    if (!voice || minPitch === undefined || maxPitch === undefined) {
      throw new BridgeError(
        "INVALID_ARGS",
        "configure_voicebank 需要 voice、minPitch 与 maxPitch 参数（支持 MIDI 整数或音名如 F3 / A5）。",
      );
    }
    const cfgParams: Parameters<typeof setVoicebankComfortRange>[1] = {
      voice,
      minPitch,
      maxPitch,
    };
    if (typeof args.name === "string" && args.name.trim()) {
      cfgParams.name = args.name.trim();
    }
    const res = await setVoicebankComfortRange(runtime.config.voicebankCachePath, cfgParams);
    return okResult({
      action,
      ...res,
    });
  }

  if (action === "rollback") {
    const projectPath = runtime.resolveProjectPath(
      typeof args.projectPath === "string" ? args.projectPath : undefined,
    );
    const snapshotId = typeof args.snapshotId === "string" ? args.snapshotId : undefined;
    const res = await runtime.snapshotStore.rollback(projectPath, snapshotId);
    runtime.activeProjectPath = projectPath;
    return okResult(
      {
        action,
        projectPath,
        restoredSnapshotId: res.restoredSnapshot.snapshotId,
        restoredSha256: res.restoredSha256,
        safetyBackupSnapshotId: res.safetySnapshot?.snapshotId ?? null,
      },
      { nextStepHint: REVERT_HINT },
    );
  }

  if (action === "create_project") {
    const rawPath = typeof args.projectPath === "string" ? args.projectPath.trim() : "";
    if (!rawPath) {
      throw new BridgeError("INVALID_ARGS", "create_project 需要 projectPath 参数。");
    }
    const absPath = path.resolve(rawPath);
    const overwrite = Boolean(args.overwrite);
    await assertNotExistsUnlessOverwrite(absPath, overwrite);

    const voicebanks = await discoverVoicebanks(runtime.config.voicebankCachePath, {
      includeUnindexedBuiltins: false,
    });
    const voice = resolveVoicebank(
      voicebanks,
      typeof args.voice === "string" ? args.voice : undefined,
    );

    const title =
      typeof args.title === "string" && args.title.trim()
        ? args.title.trim()
        : path.basename(absPath, path.extname(absPath));
    const bpm = typeof args.bpm === "number" ? args.bpm : 120;
    const trackType = args.trackType === 0 ? TRACK_TYPE.CLASSIC : TRACK_TYPE.AI;

    const seqOpts: Parameters<typeof createVprSequence>[0] = {
      title,
      bpm,
      trackType,
      voiceCompID: voice.compID,
      voiceName: voice.name,
      langIDs: voice.langIDs,
    };
    if (typeof args.trackName === "string" && args.trackName.trim()) {
      seqOpts.trackName = args.trackName.trim();
    }

    const seq = createVprSequence(seqOpts);
    const written = await writeVprArchiveAtomic(absPath, seq, [], {
      audioCompression: runtime.config.audioZipCompression,
    });
    const warnings: string[] = [];
    await recordRevision(runtime, written, warnings);

    return okResult(
      {
        action,
        projectPath: written.filePath,
        fileSha256: written.sha256,
        sizeBytes: written.sizeBytes,
        voice,
        overview: summarizeSequence(seq),
      },
      { warnings, nextStepHint: "新工程已生成，可使用 v6_editor(operation='open_or_reload') 在 VOCALOID6 中打开。" },
    );
  }

  if (action === "compose_draft") {
    const rawPath = typeof args.projectPath === "string" ? args.projectPath.trim() : "";
    const lyrics = typeof args.lyrics === "string" ? args.lyrics : "";
    if (!rawPath || !lyrics.trim()) {
      throw new BridgeError("INVALID_ARGS", "compose_draft 需要非空的 projectPath 与 lyrics 参数。");
    }
    const absPath = path.resolve(rawPath);
    const overwrite = Boolean(args.overwrite);
    await assertNotExistsUnlessOverwrite(absPath, overwrite);

    const voicebanks = await discoverVoicebanks(runtime.config.voicebankCachePath, {
      includeUnindexedBuiltins: false,
    });
    const voice = resolveVoicebank(
      voicebanks,
      typeof args.voice === "string" ? args.voice : undefined,
    );

    const composeInput: Parameters<typeof generateDraftWithProvider>[0] = {
      lyrics,
    };
    if (
      args.lang === "ja" ||
      args.lang === "en" ||
      args.lang === "zh" ||
      args.lang === "mixed" ||
      args.lang === "auto"
    ) {
      composeInput.lang = args.lang as LyricLangMode;
    }
    if (args.readings && typeof args.readings === "object") {
      composeInput.readings = args.readings as Record<string, string>;
    }
    if (args.customSyllables && typeof args.customSyllables === "object") {
      composeInput.customSyllables = args.customSyllables as Record<string, string[]>;
    }
    if (args.customPinyin && typeof args.customPinyin === "object") {
      composeInput.customPinyin = args.customPinyin as Record<string, string>;
    }
    if (typeof args.key === "string") composeInput.key = args.key;
    if (
      args.scale === "major" ||
      args.scale === "minor" ||
      args.scale === "pentatonic" ||
      args.scale === "minor_penta"
    ) {
      composeInput.scale = args.scale as ScaleName;
    }
    if (typeof args.tempo === "number") composeInput.tempo = args.tempo;
    if (args.structure === "simple" || args.structure === "pop" || args.structure === "ballad") {
      composeInput.structure = args.structure as StructureName;
    }
    if (typeof args.emotion === "string") composeInput.emotion = args.emotion;
    if (typeof args.seed === "number") composeInput.seed = args.seed;

    const providerOpts: Parameters<typeof generateDraftWithProvider>[1] = {};
    if (args.engine === "auto" || args.engine === "builtin" || args.engine === "external") {
      providerOpts.engine = args.engine;
    }
    const extUrl =
      typeof args.providerUrl === "string" && args.providerUrl.trim()
        ? args.providerUrl.trim()
        : runtime.config.externalComposerUrl;
    if (extUrl) providerOpts.externalUrl = extUrl;
    if (runtime.config.externalComposerToken) {
      providerOpts.externalToken = runtime.config.externalComposerToken;
    }
    if (typeof args.fallbackToBuiltin === "boolean") {
      providerOpts.fallbackToBuiltin = args.fallbackToBuiltin;
    }

    const { draft, providerUsed, fallbackApplied } = await generateDraftWithProvider(
      composeInput,
      providerOpts,
    );
    const title =
      typeof args.title === "string" && args.title.trim()
        ? args.title.trim()
        : path.basename(absPath, path.extname(absPath));

    // 确保 AI 轨 Part 级 langIDs 覆盖音符实际使用的全部语种
    const langSet = new Set<number>(voice.langIDs);
    for (const n of draft.notes) {
      if (typeof n.langID === "number") langSet.add(n.langID);
    }

    const seq = createVprSequence({
      title,
      bpm: draft.bpm,
      trackType: TRACK_TYPE.AI,
      voiceCompID: voice.compID,
      voiceName: voice.name,
      langIDs: Array.from(langSet).sort((a, b) => a - b),
      notes: draft.notes,
    });

    const written = await writeVprArchiveAtomic(absPath, seq, [], {
      audioCompression: runtime.config.audioZipCompression,
    });
    const warnings = [...draft.warnings];
    await recordRevision(runtime, written, warnings);

    const opts: { warnings?: string[]; nextStepHint: string } = {
      nextStepHint: "已生成结构化 AI 轨初稿 .vpr，可用 v6_editor(operation='open_or_reload') 打开试听，或调用 v6_review(operation='preflight') 体检。",
    };
    if (warnings.length) opts.warnings = warnings;

    return okResult(
      {
        action,
        projectPath: written.filePath,
        fileSha256: written.sha256,
        sizeBytes: written.sizeBytes,
        voice,
        composeMeta: {
          providerUsed,
          fallbackApplied,
          bpm: draft.bpm,
          key: draft.key,
          scale: draft.scale,
          structure: draft.structure,
          emotion: draft.emotion,
          noteCount: draft.notes.length,
          unconvertedKanji: draft.unconvertedKanji,
        },
      },
      opts,
    );
  }

  if (action === "export_score") {
    const projectPath = runtime.resolveProjectPath(
      typeof args.projectPath === "string" ? args.projectPath : undefined,
    );
    const outPath = typeof args.outPath === "string" ? args.outPath.trim() : "";
    if (!outPath) {
      throw new BridgeError("INVALID_ARGS", "export_score 需要非空的 outPath (.mid) 参数。");
    }
    const archive = await readVprArchive(projectPath);
    const exportOpts: Parameters<typeof exportSequenceToMidiFile>[2] = {};
    if (Array.isArray(args.trackIndices)) {
      exportOpts.trackIndices = args.trackIndices.filter(
        (n): n is number => typeof n === "number" && Number.isInteger(n),
      );
    }
    if (typeof args.includeLyrics === "boolean") {
      exportOpts.includeLyrics = args.includeLyrics;
    }
    const exported = await exportSequenceToMidiFile(archive.sequence, outPath, exportOpts);
    return okResult(
      {
        action,
        sourceProjectPath: archive.filePath,
        sourceFileSha256: archive.sha256,
        ...exported,
      },
      {
        nextStepHint:
          "已导出带歌词与 Tempo 的标准 MIDI，可直接导入 Synthesizer V Studio 2 Pro (synthv-agent-bridge) 或 DAW 继续编曲。",
      },
    );
  }

  if (action === "import_score") {
    const scorePath = typeof args.scorePath === "string" ? args.scorePath.trim() : "";
    const rawProjectPath = typeof args.projectPath === "string" ? args.projectPath.trim() : "";
    if (!scorePath || !rawProjectPath) {
      throw new BridgeError("INVALID_ARGS", "import_score 需要非空的 scorePath 与 projectPath 参数。");
    }
    const absProjectPath = path.resolve(rawProjectPath);
    let fileExists = false;
    try {
      await fs.access(absProjectPath);
      fileExists = true;
    } catch {
      fileExists = false;
    }

    const createNew =
      typeof args.createNew === "boolean" ? args.createNew : !fileExists;

    const extractOpts: Parameters<typeof extractScoreTrackToVprNotes>[1] = {
      isAiTrack: true,
    };
    if (typeof args.sourceTrackIndex === "number") extractOpts.trackIndex = args.sourceTrackIndex;
    if (
      args.monophonicStrategy === "highest" ||
      args.monophonicStrategy === "lowest" ||
      args.monophonicStrategy === "first"
    ) {
      extractOpts.monophonicStrategy = args.monophonicStrategy as MonophonicStrategy;
    }
    if (typeof args.defaultLangID === "number") extractOpts.defaultLangID = args.defaultLangID;
    if (typeof args.preserveExplicitPhonemes === "boolean") {
      extractOpts.preserveExplicitPhonemes = args.preserveExplicitPhonemes;
    }
    if (typeof args.preserveGroups === "boolean") {
      extractOpts.preserveGroups = args.preserveGroups;
    }

    const extracted = await extractScoreTrackToVprNotes(scorePath, extractOpts);
    const voicebanks = await discoverVoicebanks(runtime.config.voicebankCachePath, {
      includeUnindexedBuiltins: false,
    });
    const voice = resolveVoicebank(
      voicebanks,
      typeof args.voice === "string" ? args.voice : undefined,
    );
    const trackName =
      typeof args.trackName === "string" && args.trackName.trim()
        ? args.trackName.trim()
        : extracted.sourceTrackName;

    const cachedStyles = await readLocalStylePresets(runtime.config.voicebankCachePath);
    const style =
      typeof args.styleName === "string" || typeof args.stylePresetID === "string"
        ? resolveStylePreset(
            typeof args.styleName === "string" ? args.styleName : undefined,
            typeof args.stylePresetID === "string" ? args.stylePresetID : undefined,
            { cachedStyles, voiceCompID: voice.compID },
          )
        : {
            styleName: "No Effect",
            stylePresetID: "0c29827a-4289-495d-94d2-e23602d346c6",
            source: "builtin" as const,
          };

    const applyStyleEffects = Boolean(args.applyMidiEffects);
    const buildImportedParts = (): VprVocalPart[] =>
      extracted.parts.map((pt) => ({
        name: pt.name,
        pos: pt.pos,
        duration: pt.duration,
        styleName: style.styleName,
        stylePresetID: style.stylePresetID,
        aiVoice: {
          compID: voice.compID,
          langIDs: voice.langIDs.map((langID) => ({ langID })),
        },
        midiEffects:
          applyStyleEffects && style.midiEffects && style.midiEffects.length > 0
            ? structuredClone(style.midiEffects)
            : createDefaultAiMidiEffects(),
        notes: pt.notes,
      }));

    // 若 .svp 携带关联音频轨且调用方开启 importAudioTracks=true，自动安全转码并构建音频轨
    const importAudioTracks = Boolean(args.importAudioTracks);
    const collectImportedAudio = async (
      targetSampleRate: number,
    ): Promise<{
      tracks: VprTrack[];
      assets: PreservedZipEntry[];
      importedSummaries: Array<Record<string, unknown>>;
      warnings: string[];
    }> => {
      const tracks: VprTrack[] = [];
      const assets: PreservedZipEntry[] = [];
      const importedSummaries: Array<Record<string, unknown>> = [];
      const warnings: string[] = [];

      if (!importAudioTracks || !extracted.score.audioTracks?.length) {
        return { tracks, assets, importedSummaries, warnings };
      }

      const anyAudioSolo = extracted.score.audioTracks.some((a) => a.solo);
      for (const aTrack of extracted.score.audioTracks) {
        try {
          await fs.access(aTrack.resolvedPath);
        } catch {
          warnings.push(`关联音频文件未找到，已跳过导入: ${aTrack.resolvedPath}`);
          continue;
        }
        // 若源工程中有部分音轨处于 solo 状态，则未 solo 的参考轨默认静音，贴合原工程监听意图
        const shouldMute = aTrack.mute || (anyAudioSolo && !aTrack.solo);
        const built = await buildAudioTrackAndAsset(aTrack.resolvedPath, {
          trackName: aTrack.name,
          pos: aTrack.pos,
          volumeDb: aTrack.gainDecibel,
          isMuted: shouldMute,
          targetSampleRate,
        });
        tracks.push(built.track);
        assets.push(built.assetEntry);
        importedSummaries.push({
          trackName: built.track.name,
          originalName: built.audioInfo.originalName,
          durationMs: built.audioInfo.durationMs,
          antiClippingApplied: built.audioInfo.antiClippingApplied,
          gainApplied: built.audioInfo.gainApplied,
          isMuted: built.track.isMuted,
        });
      }
      return { tracks, assets, importedSummaries, warnings };
    };

    if (createNew) {
      await assertNotExistsUnlessOverwrite(absProjectPath, Boolean(args.overwrite));
      const seq = createVprSequence({
        title:
          typeof args.title === "string" && args.title.trim()
            ? args.title.trim()
            : extracted.score.title,
        bpm: extracted.score.bpm,
        timeSigNumer: extracted.score.timeSigNumer,
        timeSigDenom: extracted.score.timeSigDenom,
        trackType: TRACK_TYPE.AI,
        trackName,
        voiceCompID: voice.compID,
        voiceName: voice.name,
        langIDs: voice.langIDs,
        notes: [],
      });
      seq.tracks[0]!.parts = buildImportedParts();

      const audioImport = await collectImportedAudio(seq.masterTrack.samplingRate ?? 44100);
      for (const t of audioImport.tracks) {
        seq.tracks.push(t);
      }

      const written = await writeVprArchiveAtomic(absProjectPath, seq, audioImport.assets, {
        audioCompression: runtime.config.audioZipCompression,
      });
      const warnings: string[] = [...audioImport.warnings];
      await recordRevision(runtime, written, warnings);
      if (extracted.skippedIncompatiblePhonemeCount > 0) {
        warnings.push(
          `有 ${extracted.skippedIncompatiblePhonemeCount} 处非标准自定义音素已回退交由 V6 原生 G2PA 重算。`,
        );
      }

      const okOpts: { warnings?: string[]; nextStepHint: string } = {
        nextStepHint: "曲谱已清洗并生成 AI 轨 .vpr，可用 v6_review(preflight) 体检或打开 V6 试听。",
      };
      if (warnings.length > 0) okOpts.warnings = warnings;

      return okResult(
        {
          action,
          mode: "create_new",
          projectPath: written.filePath,
          fileSha256: written.sha256,
          importedTrack: {
            sourceFormat: extracted.score.format,
            sourceTrackIndex: extracted.sourceTrackIndex,
            sourceTrackName: extracted.sourceTrackName,
            partCount: extracted.parts.length,
            partNames: extracted.parts.map((p) => p.name),
            noteCount: extracted.notes.length,
            preservedPhonemeCount: extracted.preservedPhonemeCount,
            droppedPolyphonyCount: extracted.droppedPolyphonyCount,
            trimmedOverlapCount: extracted.trimmedOverlapCount,
          },
          importedAudioTracks: audioImport.importedSummaries,
          voice,
          style,
        },
        okOpts,
      );
    }

    // 追加到既有 .vpr：严格走乐观锁 + 本地快照保护，且默认不篡改原曲速
    return executeGuardedMutation(runtime, params, async (seq, a, extraEntries) => {
      ensureVoiceDeclared(seq, voice.compID, voice.name);

      seq.tracks.push({
        type: TRACK_TYPE.AI,
        name: trackName,
        color: seq.tracks.length % 8,
        busNo: 0,
        isFolded: false,
        height: 0.0,
        volume: { isFolded: false, height: 0.0, events: [{ pos: 0, value: 0 }] },
        panpot: { isFolded: false, height: 0.0, events: [{ pos: 0, value: 0 }] },
        isMuted: false,
        isSoloMode: false,
        lastScrollPositionNoteNumber: 64,
        parts: buildImportedParts(),
      });

      const audioImport = await collectImportedAudio(seq.masterTrack.samplingRate ?? 44100);
      for (const t of audioImport.tracks) {
        seq.tracks.push(t);
      }
      for (const asset of audioImport.assets) {
        extraEntries.push(asset);
      }

      if (a.applyTempo === true && extracted.score.bpm > 20 && extracted.score.bpm < 300) {
        const tempoVal = Math.round(extracted.score.bpm * 100);
        seq.masterTrack.tempo.global.value = tempoVal;
        seq.masterTrack.tempo.events = [{ pos: 0, value: tempoVal }];
      }

      const warnings: string[] = [...audioImport.warnings];
      if (extracted.droppedPolyphonyCount > 0) {
        warnings.push(`单声部清洗移除了 ${extracted.droppedPolyphonyCount} 个同拍复音和弦音符。`);
      }
      if (extracted.trimmedOverlapCount > 0) {
        warnings.push(`单声部清洗截断消除了 ${extracted.trimmedOverlapCount} 处跨音符重叠。`);
      }
      if (extracted.skippedIncompatiblePhonemeCount > 0) {
        warnings.push(
          `有 ${extracted.skippedIncompatiblePhonemeCount} 处非标准自定义音素已回退交由 V6 原生 G2PA 重算。`,
        );
      }

      return {
        summary: `从 ${extracted.score.format} 导入轨「${trackName}」(${extracted.parts.length} Part, ${extracted.notes.length} 音符${audioImport.tracks.length > 0 ? `, +${audioImport.tracks.length} 音频轨` : ""})`,
        warnings,
        details: {
          partCount: extracted.parts.length,
          partNames: extracted.parts.map((p) => p.name),
          preservedPhonemeCount: extracted.preservedPhonemeCount,
          importedAudioTracks: audioImport.importedSummaries,
        },
      };
    });
  }

  // ── P1-1：单 contextId 原子复合批处理事务 ──

  if (action === "batch") {
    return executeGuardedMutation(runtime, params, async (seq, a, extraEntries) => {
      if (!Array.isArray(a.operations) || a.operations.length === 0) {
        throw new BridgeError(
          "INVALID_ARGS",
          "batch 需要非空的 operations 数组（每项为 { action, args }）。",
        );
      }
      if (a.operations.length > MAX_BATCH_OPERATIONS) {
        throw new BridgeError(
          "INVALID_ARGS",
          `batch 单次最多允许 ${MAX_BATCH_OPERATIONS} 项操作（当前传入 ${a.operations.length} 项）。`,
        );
      }

      const stepResults: Array<{
        stepIndex: number;
        action: string;
        summary: string;
        details?: Record<string, unknown>;
        warnings?: string[];
      }> = [];
      const mergedWarnings: string[] = [];
      const seenWarnings = new Set<string>();

      for (let i = 0; i < a.operations.length; i++) {
        const rawOp = a.operations[i] as Record<string, unknown> | null | undefined;
        const opAction =
          rawOp && typeof rawOp.action === "string" ? rawOp.action.trim() : "";
        if (!opAction) {
          throw new BridgeError(
            "INVALID_ARGS",
            `batch operations[${i}] 缺少非空 action 字段。`,
            { details: { batchStepIndex: i } },
          );
        }
        if (opAction === "batch" || !GUARDED_MUTATION_ACTIONS.has(opAction)) {
          throw new BridgeError(
            "INVALID_ARGS",
            `batch operations[${i}] 不支持在事务内执行动作 "${opAction}"。`,
            {
              details: {
                batchStepIndex: i,
                batchAction: opAction,
                supportedBatchActions: Array.from(GUARDED_MUTATION_ACTIONS),
              },
            },
          );
        }

        const opArgs =
          rawOp && rawOp.args && typeof rawOp.args === "object"
            ? (rawOp.args as Record<string, unknown>)
            : {};

        try {
          const outcome = await applyInMemoryMutation(runtime, opAction, seq, opArgs, extraEntries);
          const item: {
            stepIndex: number;
            action: string;
            summary: string;
            details?: Record<string, unknown>;
            warnings?: string[];
          } = {
            stepIndex: i,
            action: opAction,
            summary: outcome.summary,
          };
          if (outcome.details) item.details = outcome.details;
          if (outcome.warnings && outcome.warnings.length > 0) {
            item.warnings = outcome.warnings;
            for (const w of outcome.warnings) {
              if (!seenWarnings.has(w)) {
                seenWarnings.add(w);
                mergedWarnings.push(w);
              }
            }
          }
          stepResults.push(item);
        } catch (err) {
          if (err instanceof BridgeError) {
            const errOpts: { details: Record<string, unknown>; recoveryHint?: string } = {
              details: {
                ...(err.details ?? {}),
                batchStepIndex: i,
                batchAction: opAction,
                abortedAtomically: true,
              },
            };
            if (err.recoveryHint !== undefined) {
              errOpts.recoveryHint = err.recoveryHint;
            }
            throw new BridgeError(
              err.code,
              `batch 第 ${i + 1} 步 (${opAction}) 失败，整批变更已原子中止（磁盘未修改）: ${err.message}`,
              errOpts,
            );
          }
          throw err;
        }
      }

      const summaryPreview = stepResults.map((s) => s.action).join(" → ");
      const res: MutationOutcome = {
        summary: `batch(${stepResults.length} 步): ${summaryPreview}`,
        details: {
          stepCount: stepResults.length,
          steps: stepResults,
        },
      };
      if (mergedWarnings.length > 0) {
        res.warnings = mergedWarnings;
      }
      return res;
    });
  }

  // ── 需要 writeIntent 乐观锁保护的既有工程单项修改动作 ──

  if (GUARDED_MUTATION_ACTIONS.has(action)) {
    return executeGuardedMutation(runtime, params, (seq, a, extraEntries) =>
      applyInMemoryMutation(runtime, action, seq, a, extraEntries),
    );
  }

  throw new BridgeError("INVALID_ARGS", `v6_command 不支持 action: ${action}`, {
    details: {
      supportedActions: [
        "create_project",
        "compose_draft",
        "batch",
        ...Array.from(GUARDED_MUTATION_ACTIONS),
        "import_score",
        "export_score",
        "import_template_voicebanks",
        "configure_voicebank",
        "rollback",
      ],
    },
  });
}

/**
 * 工程内单项内存修改核心调度器（供单项受保护命令与 batch 事务共享，零重复实现）。
 */
async function applyInMemoryMutation(
  runtime: BridgeRuntime,
  action: string,
  seq: VprSequence,
  a: Record<string, unknown>,
  extraEntries: PreservedZipEntry[],
): Promise<MutationOutcome> {
  if (action === "add_notes") {
      if (typeof a.trackIndex !== "number" || !Array.isArray(a.notes) || a.notes.length === 0) {
        throw new BridgeError("INVALID_ARGS", "add_notes 需要 trackIndex 与非空 notes 数组。");
      }
      const partIndex = typeof a.partIndex === "number" ? a.partIndex : 0;
      const { track, part } = getTargetPart(seq, a.trackIndex, partIndex);
      const isAi = track.type === TRACK_TYPE.AI;
      if (!Array.isArray(part.notes)) part.notes = [];

      let added = 0;
      for (let i = 0; i < a.notes.length; i++) {
        const raw = a.notes[i] as Record<string, unknown>;
        if (
          typeof raw.pos !== "number" ||
          typeof raw.duration !== "number" ||
          typeof raw.number !== "number"
        ) {
          throw new BridgeError("INVALID_ARGS", `notes[${i}] 必须包含数字类型的 pos、duration、number。`);
        }
        // 若调用方显式传了 phoneme 字段，必须校验不为空/null
        let phoneme = SAFE_G2PA_PLACEHOLDER_PHONEME;
        if ("phoneme" in raw && raw.phoneme !== undefined) {
          phoneme = validateExplicitPhonemeField(raw.phoneme, `notes[${i}]`);
        }

        const noteInput: Parameters<typeof buildVprNote>[0] = {
          pos: raw.pos,
          duration: raw.duration,
          number: raw.number,
          lyric: typeof raw.lyric === "string" && raw.lyric.length > 0 ? raw.lyric : "あ",
          phoneme,
          isAiTrack: isAi,
        };
        if (typeof raw.isProtected === "boolean") noteInput.isProtected = raw.isProtected;
        if (typeof raw.langID === "number") noteInput.langID = raw.langID;
        if (typeof raw.velocity === "number") noteInput.velocity = raw.velocity;
        if (typeof raw.isAiVibratoEnabled === "boolean") {
          noteInput.isAiVibratoEnabled = raw.isAiVibratoEnabled;
        }
        if (raw.aiExp && typeof raw.aiExp === "object") {
          noteInput.aiExp = raw.aiExp as Partial<VprAiExp>;
        }

        part.notes.push(buildVprNote(noteInput));
        added++;
      }

      part.notes.sort((x, y) => x.pos - y.pos);
      const maxEnd = part.notes.reduce((m, n) => Math.max(m, n.pos + n.duration), 0);
      if (maxEnd > part.duration) {
        part.duration = maxEnd + 1920;
      }

      return { summary: `track#${a.trackIndex}/part#${partIndex} 追加 ${added} 个音符` };
  }

  if (action === "edit_notes") {
      if (typeof a.trackIndex !== "number" || !Array.isArray(a.edits) || a.edits.length === 0) {
        throw new BridgeError("INVALID_ARGS", "edit_notes 需要 trackIndex 与非空 edits 数组。");
      }
      const partIndex = typeof a.partIndex === "number" ? a.partIndex : 0;
      const { track, part } = getTargetPart(seq, a.trackIndex, partIndex);
      const notes = part.notes ?? [];

      for (let i = 0; i < a.edits.length; i++) {
        const edit = a.edits[i] as Record<string, unknown>;
        const noteIndex = edit.noteIndex;
        if (typeof noteIndex !== "number" || !Number.isInteger(noteIndex) || !notes[noteIndex]) {
          throw new BridgeError("TARGET_NOT_FOUND", `edits[${i}] 指向无效 noteIndex: ${String(noteIndex)}`);
        }
        const target: VprNote = notes[noteIndex]!;

        if (typeof edit.pos === "number") target.pos = Math.max(0, Math.round(edit.pos));
        if (typeof edit.duration === "number") target.duration = Math.max(60, Math.round(edit.duration));
        if (typeof edit.number === "number") target.number = Math.max(0, Math.min(127, Math.round(edit.number)));
        if (typeof edit.velocity === "number") target.velocity = Math.max(1, Math.min(127, Math.round(edit.velocity)));
        if (typeof edit.lyric === "string") target.lyric = edit.lyric;
        if ("phoneme" in edit) {
          target.phoneme = validateExplicitPhonemeField(edit.phoneme, `edits[${i}](note#${noteIndex})`);
        }
        if (typeof edit.isProtected === "boolean") target.isProtected = edit.isProtected;
        if (typeof edit.langID === "number" && track.type === TRACK_TYPE.AI) {
          target.langID = edit.langID;
        }
        if (typeof edit.isAiVibratoEnabled === "boolean" && track.type === TRACK_TYPE.AI) {
          target.isAiVibratoEnabled = edit.isAiVibratoEnabled;
        }
        if (edit.aiExp && typeof edit.aiExp === "object" && track.type === TRACK_TYPE.AI) {
          const baseAiExp = target.aiExp ?? createDefaultAiExp();
          const patch = edit.aiExp as Record<string, unknown>;
          for (const key of AI_EXP_KEYS) {
            const val = patch[key];
            if (typeof val === "number" && Number.isFinite(val)) {
              baseAiExp[key] = clamp01(val);
            }
          }
          target.aiExp = baseAiExp;
        }
      }

      notes.sort((x, y) => x.pos - y.pos);
      return { summary: `track#${a.trackIndex}/part#${partIndex} 编辑 ${a.edits.length} 个音符` };
  }

  if (action === "delete_notes") {
      if (typeof a.trackIndex !== "number") {
        throw new BridgeError("INVALID_ARGS", "delete_notes 需要 trackIndex 参数。");
      }
      const partIndex = typeof a.partIndex === "number" ? a.partIndex : 0;
      const { part } = getTargetPart(seq, a.trackIndex, partIndex);
      const notes = part.notes ?? [];
      const beforeCount = notes.length;

      if (Array.isArray(a.noteIndices) && a.noteIndices.length > 0) {
        const toDelete = new Set<number>(
          a.noteIndices.filter((n): n is number => typeof n === "number" && Number.isInteger(n)),
        );
        part.notes = notes.filter((_, idx) => !toDelete.has(idx));
      } else if (typeof a.barStart === "number" || typeof a.barEnd === "number") {
        const timeSigs = seq.masterTrack?.timeSig?.events ?? [];
        const startTick = typeof a.barStart === "number" ? barToTick(a.barStart, timeSigs) : 0;
        const endTick =
          typeof a.barEnd === "number" ? barToTick(a.barEnd + 1, timeSigs) : Number.MAX_SAFE_INTEGER;
        const partOffset = part.pos ?? 0;
        part.notes = notes.filter((n) => {
          const absPos = partOffset + n.pos;
          return !(absPos >= startTick && absPos < endTick);
        });
      } else {
        throw new BridgeError("INVALID_ARGS", "delete_notes 需要提供 noteIndices 或 barStart/barEnd。");
      }

      const removed = beforeCount - part.notes.length;
      return { summary: `track#${a.trackIndex}/part#${partIndex} 删除 ${removed} 个音符` };
  }

  if (action === "set_lyrics") {
      if (typeof a.trackIndex !== "number" || typeof a.text !== "string" || !a.text.trim()) {
        throw new BridgeError("INVALID_ARGS", "set_lyrics 需要 trackIndex 与非空 text 参数。");
      }
      const partIndex = typeof a.partIndex === "number" ? a.partIndex : 0;
      const startNoteIndex = typeof a.startNoteIndex === "number" ? Math.max(0, Math.floor(a.startNoteIndex)) : 0;
      const { track, part } = getTargetPart(seq, a.trackIndex, partIndex);
      const notes = part.notes ?? [];

      const prepOpts: Parameters<typeof prepareLyricsUnified>[1] = {};
      if (
        a.lang === "ja" ||
        a.lang === "en" ||
        a.lang === "zh" ||
        a.lang === "mixed" ||
        a.lang === "auto"
      ) {
        prepOpts.lang = a.lang as LyricLangMode;
      }
      if (a.readings && typeof a.readings === "object") {
        prepOpts.readings = a.readings as Record<string, string>;
      }
      if (a.customSyllables && typeof a.customSyllables === "object") {
        prepOpts.customSyllables = a.customSyllables as Record<string, string[]>;
      }
      if (a.customPinyin && typeof a.customPinyin === "object") {
        prepOpts.customPinyin = a.customPinyin as Record<string, string>;
      }
      if (a.explicitPhonemes && typeof a.explicitPhonemes === "object") {
        prepOpts.explicitPhonemes = a.explicitPhonemes as Record<string, string>;
      }
      if (a.phonemeOverridesByIndex && typeof a.phonemeOverridesByIndex === "object") {
        const byIdx: Record<number, string> = {};
        for (const [k, v] of Object.entries(a.phonemeOverridesByIndex as Record<string, unknown>)) {
          const idx = Number.parseInt(k, 10);
          if (Number.isInteger(idx) && typeof v === "string") byIdx[idx] = v;
        }
        prepOpts.phonemeOverridesByIndex = byIdx;
      }
      if (a.sokuonPolicy === "skip" || a.sokuonPolicy === "keep" || a.sokuonPolicy === "sil_note") {
        prepOpts.sokuonPolicy = a.sokuonPolicy;
      }
      if (typeof a.lockNPhoneme === "boolean") {
        prepOpts.lockNPhoneme = a.lockNPhoneme;
      }

      const prep = prepareLyricsUnified(a.text, prepOpts);
      const melismaMode: MelismaMode = a.melismaMode === "extend_tail" ? "extend_tail" : "none";
      const remainingNotes = Math.max(0, notes.length - startNoteIndex);
      const aligned = alignLyricUnitsToCount(prep.units, remainingNotes, melismaMode);

      for (let i = 0; i < aligned.length; i++) {
        const note = notes[startNoteIndex + i]!;
        const unit = aligned[i]!;
        note.lyric = unit.lyric;
        note.phoneme = unit.phoneme;
        note.isProtected = unit.isProtected;
        if (track.type === TRACK_TYPE.AI) {
          note.langID = unit.langID;
        }
      }

      // 若为 AI 轨且填入新语种，自动补齐 Part 级 aiVoice.langIDs 以支持多语种混唱
      if (track.type === TRACK_TYPE.AI && part.aiVoice) {
        const langSet = new Set(part.aiVoice.langIDs.map((l) => l.langID));
        for (const unit of aligned) {
          langSet.add(unit.langID);
        }
        part.aiVoice.langIDs = Array.from(langSet)
          .sort((x, y) => x - y)
          .map((langID) => ({ langID }));
      }

      const warnings = [...prep.warnings];
      if (prep.units.length > remainingNotes) {
        warnings.push(
          `歌词共 ${prep.units.length} 拍，但从 note#${startNoteIndex} 起仅剩 ${remainingNotes} 个音符，已截断填入前 ${aligned.length} 拍。`,
        );
      }

      return {
        summary: `track#${a.trackIndex}/part#${partIndex} 更新 ${aligned.length} 个音符歌词 (${prep.detectedLang})`,
        warnings,
      };
  }

  if (action === "set_voice") {
      if (typeof a.trackIndex !== "number" || typeof a.voice !== "string" || !a.voice.trim()) {
        throw new BridgeError("INVALID_ARGS", "set_voice 需要 trackIndex 与 voice 参数。");
      }
      const track = seq.tracks[a.trackIndex];
      if (!track) {
        throw new BridgeError("TARGET_NOT_FOUND", `找不到轨道 #${a.trackIndex}`);
      }
      assertWritableVocalTrack(track, a.trackIndex);

      const voicebanks = await discoverVoicebanks(runtime.config.voicebankCachePath, {
        includeUnindexedBuiltins: false,
      });
      const resolved = resolveVoicebank(voicebanks, a.voice);
      const langIDs =
        Array.isArray(a.langIDs) && a.langIDs.length > 0
          ? a.langIDs.filter((n): n is number => typeof n === "number")
          : resolved.langIDs;

      ensureVoiceDeclared(seq, resolved.compID, resolved.name);

      const targetPartIndices =
        typeof a.partIndex === "number"
          ? [a.partIndex]
          : track.parts.map((_, idx) => idx);

      for (const pi of targetPartIndices) {
        const part = track.parts[pi] as VprVocalPart | undefined;
        if (!part) {
          throw new BridgeError("TARGET_NOT_FOUND", `轨道 #${a.trackIndex} 中找不到 Part #${pi}`);
        }
        if (track.type === TRACK_TYPE.AI) {
          part.aiVoice = {
            compID: resolved.compID,
            langIDs: (langIDs.length > 0 ? langIDs : [LANG_ID.JAPANESE]).map((langID) => ({
              langID,
            })),
          };
        } else {
          part.voice = {
            compID: resolved.compID,
            langID: langIDs[0] ?? LANG_ID.JAPANESE,
          };
        }
      }

      return {
        summary: `track#${a.trackIndex} 切换声库为 ${resolved.name} (${resolved.compID})`,
      };
  }

  if (action === "set_midi_effects") {
      if (typeof a.trackIndex !== "number" || !Array.isArray(a.effects) || a.effects.length === 0) {
        throw new BridgeError("INVALID_ARGS", "set_midi_effects 需要 trackIndex 与非空 effects 数组。");
      }
      const track = seq.tracks[a.trackIndex];
      if (!track) {
        throw new BridgeError("TARGET_NOT_FOUND", `找不到轨道 #${a.trackIndex}`);
      }
      assertWritableVocalTrack(track, a.trackIndex);

      const targetPartIndices = resolveTargetPartIndices(track, a.trackIndex, a.partIndex, false);
      for (const pi of targetPartIndices) {
        const part = track.parts[pi] as VprVocalPart;
        for (const rawEff of a.effects) {
          const effInput = rawEff as {
            id?: unknown;
            isBypassed?: unknown;
            parameters?: Record<string, number | string>;
          };
          if (typeof effInput.id !== "string" || !effInput.id.trim()) {
            throw new BridgeError("INVALID_ARGS", "每个 effect 项必须提供非空 id（如 VoiceColor / Take / Breath / SingingSkill / RobotVoice）。");
          }
          const patch: { isBypassed?: boolean; parameters?: Record<string, number | string> } = {};
          if (typeof effInput.isBypassed === "boolean") patch.isBypassed = effInput.isBypassed;
          if (effInput.parameters && typeof effInput.parameters === "object") {
            patch.parameters = effInput.parameters;
          }
          upsertMidiEffect(part, effInput.id.trim(), patch);
        }
      }

      return {
        summary: `track#${a.trackIndex} (${targetPartIndices.length} Part) 更新 ${a.effects.length} 项 midiEffects`,
        details: { affectedPartIndices: targetPartIndices },
      };
  }

  if (action === "tune_ai_expression") {
      if (typeof a.trackIndex !== "number") {
        throw new BridgeError("INVALID_ARGS", "tune_ai_expression 需要 trackIndex 参数。");
      }
      const track = seq.tracks[a.trackIndex];
      if (!track) {
        throw new BridgeError("TARGET_NOT_FOUND", `找不到轨道 #${a.trackIndex}`);
      }
      assertWritableVocalTrack(track, a.trackIndex);
      if (track.type !== TRACK_TYPE.AI) {
        throw new BridgeError("INVALID_ARGS", `轨道 #${a.trackIndex} 不是 VOCALOID:AI 轨 (type=2)，不支持 aiExp 调教。`);
      }

      const hasBarRange = typeof a.barStart === "number" || typeof a.barEnd === "number";
      const targetPartIndices = resolveTargetPartIndices(track, a.trackIndex, a.partIndex, hasBarRange);
      const timeSigs = seq.masterTrack?.timeSig?.events ?? [];
      const startTick = typeof a.barStart === "number" ? barToTick(a.barStart, timeSigs) : 0;
      const endTick =
        typeof a.barEnd === "number" ? barToTick(a.barEnd + 1, timeSigs) : Number.MAX_SAFE_INTEGER;
      const noteFilter: CompiledNoteFilter | null =
        a.where !== undefined ? compileNoteFilter(a.where) : null;

      const tuneOpts: Parameters<typeof applyAiExpressionTuning>[2] = {};
      if (typeof a.preset === "string") tuneOpts.preset = a.preset as AiExpressionPresetName;
      if (a.aiExpSet && typeof a.aiExpSet === "object") tuneOpts.aiExpSet = a.aiExpSet as Partial<VprAiExp>;
      if (a.aiExpDelta && typeof a.aiExpDelta === "object") tuneOpts.aiExpDelta = a.aiExpDelta as Partial<VprAiExp>;
      if (typeof a.isAiVibratoEnabled === "boolean") tuneOpts.isAiVibratoEnabled = a.isAiVibratoEnabled;
      if (typeof a.longNoteVibratoFollowingDepth === "number") {
        tuneOpts.longNoteVibratoFollowingDepth = a.longNoteVibratoFollowingDepth;
      }
      if (typeof a.longNoteMinDurationTicks === "number") {
        tuneOpts.longNoteMinDurationTicks = a.longNoteMinDurationTicks;
      }
      if (typeof a.applyPartEffectsFromPreset === "boolean") {
        tuneOpts.applyPartEffectsFromPreset = a.applyPartEffectsFromPreset;
      }

      let totalModified = 0;
      let presetApplied: string | null = null;
      const touchedParts: number[] = [];
      const matchedByPart: Array<{ partIndex: number; count: number; sampleNoteIndices: number[] }> = [];

      for (const pi of targetPartIndices) {
        const part = track.parts[pi] as VprVocalPart;
        const allNotes = part.notes ?? [];
        const partOffset = part.pos ?? 0;

        let candidates: Array<{ index: number; note: VprNote }>;
        if (Array.isArray(a.noteIndices) && a.noteIndices.length > 0 && targetPartIndices.length === 1) {
          candidates = [];
          for (const rawIdx of a.noteIndices) {
            if (typeof rawIdx === "number" && Number.isInteger(rawIdx) && allNotes[rawIdx]) {
              candidates.push({ index: rawIdx, note: allNotes[rawIdx]! });
            }
          }
        } else {
          candidates = [];
          for (let ni = 0; ni < allNotes.length; ni++) {
            const n = allNotes[ni];
            if (!n) continue;
            const absPos = partOffset + n.pos;
            if (absPos >= startTick && absPos < endTick) {
              candidates.push({ index: ni, note: n });
            }
          }
        }

        const matched = noteFilter
          ? candidates.filter(({ note }) => matchesNoteFilter(note, noteFilter))
          : candidates;

        if (matched.length === 0 && (targetPartIndices.length > 1 || noteFilter !== null)) {
          continue;
        }
        const res = applyAiExpressionTuning(
          part,
          matched.map((m) => m.note),
          tuneOpts,
        );
        totalModified += res.modifiedNoteCount;
        if (res.presetApplied) presetApplied = res.presetApplied;
        touchedParts.push(pi);
        matchedByPart.push({
          partIndex: pi,
          count: matched.length,
          sampleNoteIndices: matched.slice(0, 20).map((m) => m.index),
        });
      }

      return {
        summary: `track#${a.trackIndex} (${touchedParts.length} Part) AI 表现力调教 ${totalModified} 个音符${presetApplied ? ` (preset=${presetApplied})` : ""}`,
        details: {
          affectedPartIndices: touchedParts,
          modifiedNoteCount: totalModified,
          matchedCount: totalModified,
          matchedByPart,
          presetApplied,
        },
      };
  }

  if (action === "transform_curve") {
      if (
        typeof a.trackIndex !== "number" ||
        typeof a.controllerName !== "string" ||
        !a.controllerName.trim() ||
        typeof a.mode !== "string"
      ) {
        throw new BridgeError("INVALID_ARGS", "transform_curve 需要 trackIndex、controllerName 与 mode 参数。");
      }
      const partIndex = typeof a.partIndex === "number" ? a.partIndex : 0;
      const { part } = getTargetPart(seq, a.trackIndex, partIndex);

      const timeSigs = seq.masterTrack?.timeSig?.events ?? [];
      const partOffset = part.pos ?? 0;
      const rangeStart =
        typeof a.rangeStartTick === "number"
          ? a.rangeStartTick
          : typeof a.barStart === "number"
            ? Math.max(0, barToTick(a.barStart, timeSigs) - partOffset)
            : 0;
      const rangeEnd =
        typeof a.rangeEndTick === "number"
          ? a.rangeEndTick
          : typeof a.barEnd === "number"
            ? Math.max(rangeStart, barToTick(a.barEnd + 1, timeSigs) - partOffset)
            : part.duration;

      let op: CurveTransformOp;
      if (a.mode === "clear") {
        op = { mode: "clear" };
      } else if (a.mode === "replace") {
        if (!Array.isArray(a.events)) {
          throw new BridgeError("INVALID_ARGS", "transform_curve(mode='replace') 需要 events 数组。");
        }
        op = {
          mode: "replace",
          events: a.events.filter(
            (e): e is { pos: number; value: number } =>
              Boolean(e) &&
              typeof (e as Record<string, unknown>).pos === "number" &&
              typeof (e as Record<string, unknown>).value === "number",
          ),
        };
      } else if (a.mode === "ramp") {
        if (typeof a.startValue !== "number" || typeof a.endValue !== "number") {
          throw new BridgeError("INVALID_ARGS", "transform_curve(mode='ramp') 需要数字 startValue 与 endValue。");
        }
        const rampOp: Extract<CurveTransformOp, { mode: "ramp" }> = {
          mode: "ramp",
          startValue: a.startValue,
          endValue: a.endValue,
        };
        if (typeof a.stepTicks === "number") rampOp.stepTicks = a.stepTicks;
        if (a.curveShape === "linear" || a.curveShape === "ease_in_out" || a.curveShape === "exp") {
          rampOp.curveShape = a.curveShape;
        }
        op = rampOp;
      } else if (a.mode === "offset") {
        const offsetOp: Extract<CurveTransformOp, { mode: "offset" }> = { mode: "offset" };
        if (typeof a.delta === "number") offsetOp.delta = a.delta;
        if (typeof a.scale === "number") offsetOp.scale = a.scale;
        op = offsetOp;
      } else if (a.mode === "smooth") {
        const smoothOp: Extract<CurveTransformOp, { mode: "smooth" }> = { mode: "smooth" };
        if (typeof a.windowSize === "number") smoothOp.windowSize = a.windowSize;
        if (typeof a.simplifyTolerance === "number") smoothOp.simplifyTolerance = a.simplifyTolerance;
        op = smoothOp;
      } else {
        throw new BridgeError("INVALID_ARGS", `transform_curve 不支持 mode: ${a.mode}`);
      }

      const res = transformPartCurve(part, a.controllerName.trim(), rangeStart, rangeEnd, op);
      return {
        summary: `track#${a.trackIndex}/part#${partIndex} 曲线 ${a.controllerName.trim()} (${a.mode}) [${rangeStart}, ${rangeEnd}]: ${res.beforeInRange}→${res.afterInRange} 点`,
      };
  }

  if (action === "generate_harmony") {
      if (
        typeof a.sourceTrackIndex !== "number" ||
        typeof a.key !== "string" ||
        !a.key.trim() ||
        typeof a.interval !== "string"
      ) {
        throw new BridgeError("INVALID_ARGS", "generate_harmony 需要 sourceTrackIndex、key 与 interval 参数。");
      }
      const srcTrack = seq.tracks[a.sourceTrackIndex];
      if (!srcTrack) {
        throw new BridgeError("TARGET_NOT_FOUND", `找不到轨道 #${a.sourceTrackIndex}`);
      }
      assertWritableVocalTrack(srcTrack, a.sourceTrackIndex);

      const hasBarRange = typeof a.barStart === "number" || typeof a.barEnd === "number";
      const sourcePartIndices = resolveTargetPartIndices(
        srcTrack,
        a.sourceTrackIndex,
        a.sourcePartIndex,
        hasBarRange,
      );
      const sourceParts = sourcePartIndices.map((pi) => srcTrack.parts[pi] as VprVocalPart);
      const primarySourcePart = sourceParts[0]!;

      let voiceCompID = primarySourcePart.aiVoice?.compID ?? primarySourcePart.voice?.compID ?? "";
      let voiceName =
        seq.voices.find((v) => v.compID === voiceCompID)?.name || voiceCompID;
      let langIDs =
        primarySourcePart.aiVoice?.langIDs.map((l) => l.langID) ?? [LANG_ID.JAPANESE, LANG_ID.ENGLISH, LANG_ID.CHINESE];

      if (typeof a.voice === "string" && a.voice.trim()) {
        const voicebanks = await discoverVoicebanks(runtime.config.voicebankCachePath, {
          includeUnindexedBuiltins: false,
        });
        const resolved = resolveVoicebank(voicebanks, a.voice);
        voiceCompID = resolved.compID;
        voiceName = resolved.name;
        langIDs = resolved.langIDs;
      }

      if (!voiceCompID) {
        throw new BridgeError("VOICEBANK_NOT_FOUND", "无法确定和声轨声库 compID，请通过 voice 参数指定。");
      }
      ensureVoiceDeclared(seq, voiceCompID, voiceName);

      const timeSigs = seq.masterTrack?.timeSig?.events ?? [];
      const hOpts: Parameters<typeof buildHarmonyAiTrackFromParts>[0] = {
        sourceParts,
        key: a.key.trim(),
        interval: a.interval as HarmonyIntervalType,
        voiceCompID,
        langIDs,
      };
      if (a.scale === "major" || a.scale === "minor") hOpts.scale = a.scale;
      if (typeof a.trackName === "string" && a.trackName.trim()) hOpts.trackName = a.trackName.trim();
      if (typeof a.barStart === "number") hOpts.rangeStartTick = barToTick(a.barStart, timeSigs);
      if (typeof a.barEnd === "number") hOpts.rangeEndTick = barToTick(a.barEnd + 1, timeSigs);
      if (typeof a.velocityScale === "number") hOpts.velocityScale = a.velocityScale;

      const built = buildHarmonyAiTrackFromParts(hOpts);
      seq.tracks.push(built.track);

      return {
        summary: `基于 track#${a.sourceTrackIndex} 生成和声 AI 轨「${built.track.name}」(${built.partCount} Part, ${built.noteCount} 音符, ${a.key} ${built.scaleUsed})`,
        details: {
          newTrackIndex: seq.tracks.length - 1,
          partCount: built.partCount,
          noteCount: built.noteCount,
          scaleUsed: built.scaleUsed,
        },
      };
  }

  // ── P0-1：音频轨导入、删除清理与轨道混音控制 ──

  if (action === "add_audio_track") {
      const wavPath = typeof a.wavPath === "string" ? a.wavPath.trim() : "";
      if (!wavPath) {
        throw new BridgeError("INVALID_ARGS", "add_audio_track 需要非空的 wavPath 参数。");
      }
      const timeSigs = seq.masterTrack?.timeSig?.events ?? [];
      const pos =
        typeof a.pos === "number"
          ? Math.max(0, Math.round(a.pos))
          : typeof a.barStart === "number"
            ? barToTick(a.barStart, timeSigs)
            : 0;

      const buildOpts: Parameters<typeof buildAudioTrackAndAsset>[1] = {
        pos,
        targetSampleRate:
          typeof a.targetSampleRate === "number"
            ? a.targetSampleRate
            : seq.masterTrack?.samplingRate ?? 44100,
      };
      if (typeof a.trackName === "string" && a.trackName.trim()) buildOpts.trackName = a.trackName.trim();
      if (typeof a.partName === "string" && a.partName.trim()) buildOpts.partName = a.partName.trim();
      if (typeof a.volumeDb === "number") buildOpts.volumeDb = a.volumeDb;
      if (typeof a.volumeRaw === "number") buildOpts.volumeRaw = a.volumeRaw;
      if (typeof a.panpot === "number") buildOpts.panpot = a.panpot;
      if (typeof a.isMuted === "boolean") buildOpts.isMuted = a.isMuted;
      if (typeof a.isSoloMode === "boolean") buildOpts.isSoloMode = a.isSoloMode;
      if (typeof a.antiClipping === "boolean") buildOpts.antiClipping = a.antiClipping;
      if (typeof a.normalizeCeilingDb === "number") buildOpts.normalizeCeilingDb = a.normalizeCeilingDb;

      const built = await buildAudioTrackAndAsset(wavPath, buildOpts);
      seq.tracks.push(built.track);
      extraEntries.push(built.assetEntry);

      const warnings: string[] = [];
      if (built.audioInfo.antiClippingApplied) {
        warnings.push(
          `源音频峰值达 ${built.audioInfo.peakBefore} (>0 dBFS)，已自动执行防削波缩放 (gain=${built.audioInfo.gainApplied}) 转为 16-bit PCM。`,
        );
      }
      if (built.audioInfo.resampled) {
        warnings.push(
          `源采样率 ${built.audioInfo.sourceSampleRate} Hz 已重采样对齐至工程 ${built.audioInfo.targetSampleRate} Hz。`,
        );
      }

      return {
        summary: `新增音频轨 #${seq.tracks.length - 1}「${built.track.name}」(${built.audioInfo.originalName}, ${(built.audioInfo.durationMs / 1000).toFixed(2)}s)`,
        warnings,
        details: {
          newTrackIndex: seq.tracks.length - 1,
          assetPath: built.assetEntry.name,
          audioInfo: built.audioInfo,
        },
      };
  }

  if (action === "remove_audio_track") {
      if (typeof a.trackIndex !== "number" || !Number.isInteger(a.trackIndex)) {
        throw new BridgeError("INVALID_ARGS", "remove_audio_track 需要整数 trackIndex 参数。");
      }
      const track = seq.tracks[a.trackIndex];
      if (!track) {
        throw new BridgeError("TARGET_NOT_FOUND", `找不到轨道 #${a.trackIndex}`);
      }
      if (track.type !== TRACK_TYPE.AUDIO) {
        throw new BridgeError(
          "INVALID_ARGS",
          `轨道 #${a.trackIndex} (${track.name}) 不是音频轨 (type=1)；如需删除人声轨请使用 delete_track。`,
        );
      }
      const removedName = track.name;
      seq.tracks.splice(a.trackIndex, 1);
      const prunedAssets = pruneOrphanAudioAssets(seq, extraEntries);

      return {
        summary: `删除音频轨 #${a.trackIndex}「${removedName}」并清理 ${prunedAssets.length} 个孤立音频文件`,
        details: {
          removedTrackIndex: a.trackIndex,
          removedTrackName: removedName,
          prunedAssets,
        },
      };
  }

  if (action === "set_track_mix") {
      if (typeof a.trackIndex !== "number" || !Number.isInteger(a.trackIndex)) {
        throw new BridgeError("INVALID_ARGS", "set_track_mix 需要整数 trackIndex 参数。");
      }
      const track = seq.tracks[a.trackIndex];
      if (!track) {
        throw new BridgeError("TARGET_NOT_FOUND", `找不到轨道 #${a.trackIndex}`);
      }
      const patch: Parameters<typeof applyTrackMix>[1] = {};
      if (typeof a.volumeDb === "number") patch.volumeDb = a.volumeDb;
      if (typeof a.volumeRaw === "number") patch.volumeRaw = a.volumeRaw;
      if (typeof a.panpot === "number") patch.panpot = a.panpot;
      if (typeof a.isMuted === "boolean") patch.isMuted = a.isMuted;
      if (typeof a.isSoloMode === "boolean") patch.isSoloMode = a.isSoloMode;
      if (typeof a.name === "string") patch.name = a.name;

      if (Object.keys(patch).length === 0) {
        throw new BridgeError(
          "INVALID_ARGS",
          "set_track_mix 至少需要提供 volumeDb / volumeRaw / panpot / isMuted / isSoloMode / name 之一。",
        );
      }

      const applied = applyTrackMix(track, patch);
      return {
        summary: `更新轨道 #${a.trackIndex}「${applied.name}」混音状态 (vol=${applied.volumeDb}dB, pan=${applied.panpot}, mute=${applied.isMuted}, solo=${applied.isSoloMode})`,
        details: { trackIndex: a.trackIndex, mix: applied },
      };
  }

  // ── P0-3：轨道 / Part / Style / 移调结构级管理 ──

  if (action === "add_track") {
      const trackType = a.trackType === 0 ? TRACK_TYPE.CLASSIC : TRACK_TYPE.AI;
      const voicebanks = await discoverVoicebanks(runtime.config.voicebankCachePath, {
        includeUnindexedBuiltins: false,
      });
      const resolved = resolveVoicebank(
        voicebanks,
        typeof a.voice === "string" ? a.voice : seq.voices?.[0]?.compID,
      );
      const langIDs =
        Array.isArray(a.langIDs) && a.langIDs.length > 0
          ? a.langIDs.filter((n): n is number => typeof n === "number")
          : resolved.langIDs;

      ensureVoiceDeclared(seq, resolved.compID, resolved.name);

      const cachedStyles = await readLocalStylePresets(runtime.config.voicebankCachePath);
      const style =
        typeof a.styleName === "string" || typeof a.stylePresetID === "string"
          ? resolveStylePreset(
              typeof a.styleName === "string" ? a.styleName : undefined,
              typeof a.stylePresetID === "string" ? a.stylePresetID : undefined,
              { cachedStyles, voiceCompID: resolved.compID },
            )
          : {
              styleName: "No Effect",
              stylePresetID: "0c29827a-4289-495d-94d2-e23602d346c6",
              source: "builtin" as const,
            };

      const timeSigs = seq.masterTrack?.timeSig?.events ?? [];
      const barTicks = getBarDurationTicks(timeSigs[0]?.numer ?? 4, timeSigs[0]?.denom ?? 4);
      const partDuration =
        typeof a.partDurationBars === "number"
          ? Math.max(barTicks, Math.round(a.partDurationBars * barTicks))
          : barTicks * 8;

      const trackName =
        typeof a.trackName === "string" && a.trackName.trim()
          ? a.trackName.trim()
          : trackType === TRACK_TYPE.AI
            ? `AI Vocal ${seq.tracks.length + 1}`
            : `Vocal ${seq.tracks.length + 1}`;

      const part: VprVocalPart =
        trackType === TRACK_TYPE.AI
          ? {
              name: typeof a.partName === "string" && a.partName.trim() ? a.partName.trim() : "Part 1",
              pos: 0,
              duration: partDuration,
              styleName: style.styleName,
              stylePresetID: style.stylePresetID,
              aiVoice: {
                compID: resolved.compID,
                langIDs: langIDs.map((langID) => ({ langID })),
              },
              midiEffects:
                Boolean(a.applyMidiEffects) && style.midiEffects && style.midiEffects.length > 0
                  ? structuredClone(style.midiEffects)
                  : createDefaultAiMidiEffects(),
              notes: [],
            }
          : {
              name: typeof a.partName === "string" && a.partName.trim() ? a.partName.trim() : "Part 1",
              pos: 0,
              duration: partDuration,
              styleName: style.styleName,
              voice: {
                compID: resolved.compID,
                langID: langIDs[0] ?? LANG_ID.JAPANESE,
              },
              midiEffects: [],
              controllers: [],
              notes: [],
            };

      seq.tracks.push({
        type: trackType,
        name: trackName,
        color: seq.tracks.length % 8,
        busNo: 0,
        isFolded: false,
        height: 0.0,
        volume: { isFolded: true, height: 40.0, events: [{ pos: 0, value: 0 }] },
        panpot: { isFolded: true, height: 40.0, events: [{ pos: 0, value: 0 }] },
        isMuted: false,
        isSoloMode: false,
        lastScrollPositionNoteNumber: 64,
        parts: [part],
      });

      return {
        summary: `新增人声轨 #${seq.tracks.length - 1}「${trackName}」(type=${trackType}, voice=${resolved.name})`,
        details: {
          newTrackIndex: seq.tracks.length - 1,
          trackName,
          trackType,
          voice: resolved,
          style,
        },
      };
  }

  if (action === "delete_track") {
      if (typeof a.trackIndex !== "number" || !Number.isInteger(a.trackIndex)) {
        throw new BridgeError("INVALID_ARGS", "delete_track 需要整数 trackIndex 参数。");
      }
      const track = seq.tracks[a.trackIndex];
      if (!track) {
        throw new BridgeError("TARGET_NOT_FOUND", `找不到轨道 #${a.trackIndex}`);
      }
      if (seq.tracks.length <= 1) {
        throw new BridgeError("INVALID_ARGS", "工程至少需保留 1 条轨道，不能删除最后一条轨道。");
      }
      const removedName = track.name;
      const removedType = track.type;
      seq.tracks.splice(a.trackIndex, 1);
      const prunedAssets =
        removedType === TRACK_TYPE.AUDIO ? pruneOrphanAudioAssets(seq, extraEntries) : [];

      return {
        summary: `删除轨道 #${a.trackIndex}「${removedName}」(type=${removedType})${prunedAssets.length > 0 ? ` 并清理 ${prunedAssets.length} 个孤立音频` : ""}`,
        details: {
          removedTrackIndex: a.trackIndex,
          removedTrackName: removedName,
          removedTrackType: removedType,
          prunedAssets,
        },
      };
  }

  if (action === "create_part") {
      if (typeof a.trackIndex !== "number" || !Number.isInteger(a.trackIndex)) {
        throw new BridgeError("INVALID_ARGS", "create_part 需要整数 trackIndex 参数。");
      }
      const track = seq.tracks[a.trackIndex];
      if (!track) {
        throw new BridgeError("TARGET_NOT_FOUND", `找不到轨道 #${a.trackIndex}`);
      }
      const opts: Parameters<typeof createVocalPartInTrack>[3] = {
        cachedStyles: await readLocalStylePresets(runtime.config.voicebankCachePath),
      };
      if (typeof a.name === "string") opts.name = a.name;
      if (typeof a.pos === "number") opts.pos = a.pos;
      if (typeof a.barStart === "number") opts.barStart = a.barStart;
      if (typeof a.duration === "number") opts.duration = a.duration;
      if (typeof a.durationBars === "number") opts.durationBars = a.durationBars;
      if (typeof a.styleName === "string") opts.styleName = a.styleName;
      if (typeof a.stylePresetID === "string") opts.stylePresetID = a.stylePresetID;
      if (typeof a.applyMidiEffects === "boolean") opts.applyStyleMidiEffects = a.applyMidiEffects;
      if (typeof a.voice === "string" && a.voice.trim()) {
        const vbs = await discoverVoicebanks(runtime.config.voicebankCachePath, {
          includeUnindexedBuiltins: false,
        });
        const resolved = resolveVoicebank(vbs, a.voice);
        ensureVoiceDeclared(seq, resolved.compID, resolved.name);
        opts.voiceCompID = resolved.compID;
        opts.langIDs = resolved.langIDs;
      }

      const created = createVocalPartInTrack(seq, track, a.trackIndex, opts);
      return {
        summary: `track#${a.trackIndex} 新建 Part #${created.partIndex}「${created.part.name ?? ""}」[${created.part.pos}, ${created.part.pos + created.part.duration})`,
        details: {
          trackIndex: a.trackIndex,
          partIndex: created.partIndex,
          name: created.part.name ?? "",
          pos: created.part.pos,
          duration: created.part.duration,
        },
      };
  }

  if (action === "rename_part") {
      if (
        typeof a.trackIndex !== "number" ||
        !Number.isInteger(a.trackIndex) ||
        typeof a.partIndex !== "number" ||
        !Number.isInteger(a.partIndex) ||
        typeof a.name !== "string" ||
        !a.name.trim()
      ) {
        throw new BridgeError("INVALID_ARGS", "rename_part 需要整数 trackIndex、partIndex 与非空 name 参数。");
      }
      const track = seq.tracks[a.trackIndex];
      if (!track) {
        throw new BridgeError("TARGET_NOT_FOUND", `找不到轨道 #${a.trackIndex}`);
      }
      const part = track.parts[a.partIndex];
      if (!part) {
        throw new BridgeError("TARGET_NOT_FOUND", `轨道 #${a.trackIndex} 中找不到 Part #${a.partIndex}`);
      }
      const oldName = typeof part.name === "string" ? part.name : "";
      part.name = a.name.trim();
      return {
        summary: `track#${a.trackIndex}/part#${a.partIndex} 重命名「${oldName}」→「${part.name}」`,
        details: { trackIndex: a.trackIndex, partIndex: a.partIndex, oldName, newName: part.name },
      };
  }

  if (action === "split_part") {
      if (typeof a.trackIndex !== "number" || !Number.isInteger(a.trackIndex)) {
        throw new BridgeError("INVALID_ARGS", "split_part 需要整数 trackIndex 参数。");
      }
      const track = seq.tracks[a.trackIndex];
      if (!track) {
        throw new BridgeError("TARGET_NOT_FOUND", `找不到轨道 #${a.trackIndex}`);
      }
      const partIndex = typeof a.partIndex === "number" ? a.partIndex : 0;
      const splitOpts: Parameters<typeof splitVocalPartInTrack>[4] = {};
      if (typeof a.splitTick === "number") splitOpts.splitTick = a.splitTick;
      if (typeof a.splitBar === "number") splitOpts.splitBar = a.splitBar;
      if (typeof a.leftName === "string") splitOpts.leftName = a.leftName;
      if (typeof a.rightName === "string") splitOpts.rightName = a.rightName;
      if (typeof a.trimCrossingNotes === "boolean") splitOpts.trimCrossingNotes = a.trimCrossingNotes;

      const res = splitVocalPartInTrack(seq, track, a.trackIndex, partIndex, splitOpts);
      return {
        summary: `track#${a.trackIndex}/part#${partIndex} 于 tick ${res.splitAbsTick} 拆分为 #${res.leftPartIndex}(${res.leftNoteCount} 音符) 与 #${res.rightPartIndex}(${res.rightNoteCount} 音符)`,
        details: res,
      };
  }

  if (action === "delete_part") {
      if (
        typeof a.trackIndex !== "number" ||
        !Number.isInteger(a.trackIndex) ||
        typeof a.partIndex !== "number" ||
        !Number.isInteger(a.partIndex)
      ) {
        throw new BridgeError("INVALID_ARGS", "delete_part 需要整数 trackIndex 与 partIndex 参数。");
      }
      const track = seq.tracks[a.trackIndex];
      if (!track) {
        throw new BridgeError("TARGET_NOT_FOUND", `找不到轨道 #${a.trackIndex}`);
      }
      assertWritableVocalTrack(track, a.trackIndex);
      const part = track.parts[a.partIndex];
      if (!part) {
        throw new BridgeError("TARGET_NOT_FOUND", `轨道 #${a.trackIndex} 中找不到 Part #${a.partIndex}`);
      }
      const removedName = typeof part.name === "string" ? part.name : "";
      track.parts.splice(a.partIndex, 1);
      return {
        summary: `track#${a.trackIndex} 删除 Part #${a.partIndex}「${removedName}」`,
        details: { trackIndex: a.trackIndex, removedPartIndex: a.partIndex, removedName },
      };
  }

  if (action === "set_style") {
      if (typeof a.trackIndex !== "number" || !Number.isInteger(a.trackIndex)) {
        throw new BridgeError("INVALID_ARGS", "set_style 需要整数 trackIndex 参数。");
      }
      const track = seq.tracks[a.trackIndex];
      if (!track) {
        throw new BridgeError("TARGET_NOT_FOUND", `找不到轨道 #${a.trackIndex}`);
      }
      assertWritableVocalTrack(track, a.trackIndex);

      // 省略 partIndex 时默认应用到该轨全部 Part
      const partIndexArg = a.partIndex === undefined ? "all" : a.partIndex;
      const targetPartIndices = resolveTargetPartIndices(track, a.trackIndex, partIndexArg, false);
      const firstPart = track.parts[targetPartIndices[0]!] as VprVocalPart | undefined;
      const trackVoiceCompID = firstPart?.aiVoice?.compID ?? firstPart?.voice?.compID;
      const cachedStyles = await readLocalStylePresets(runtime.config.voicebankCachePath);

      const resolveOpts: Parameters<typeof resolveStylePreset>[2] = { cachedStyles };
      if (trackVoiceCompID) resolveOpts.voiceCompID = trackVoiceCompID;

      const resolvedStyle = resolveStylePreset(
        typeof a.styleName === "string" ? a.styleName : undefined,
        typeof a.stylePresetID === "string" ? a.stylePresetID : undefined,
        resolveOpts,
      );
      const applyMidiEffects = Boolean(a.applyMidiEffects);
      const hasCachedMidiEffects = Boolean(
        resolvedStyle.midiEffects && resolvedStyle.midiEffects.length > 0,
      );
      const midiEffectsApplied = applyMidiEffects && hasCachedMidiEffects;

      for (const pi of targetPartIndices) {
        const part = track.parts[pi] as VprVocalPart;
        part.styleName = resolvedStyle.styleName;
        part.stylePresetID = resolvedStyle.stylePresetID;
        if (midiEffectsApplied && resolvedStyle.midiEffects) {
          part.midiEffects = structuredClone(resolvedStyle.midiEffects);
        }
      }

      return {
        summary: `track#${a.trackIndex} (${targetPartIndices.length} Part) 切换 Style 为「${resolvedStyle.styleName}」${midiEffectsApplied ? "（同步套用 midiEffects）" : ""}`,
        details: {
          trackIndex: a.trackIndex,
          affectedPartIndices: targetPartIndices,
          style: {
            styleName: resolvedStyle.styleName,
            stylePresetID: resolvedStyle.stylePresetID,
            source: resolvedStyle.source,
          },
          hasCachedMidiEffects,
          midiEffectsApplied,
        },
      };
  }

  if (action === "transpose") {
      if (typeof a.trackIndex !== "number" || !Number.isInteger(a.trackIndex) || typeof a.semitones !== "number") {
        throw new BridgeError("INVALID_ARGS", "transpose 需要整数 trackIndex 与非零数字 semitones 参数。");
      }
      const track = seq.tracks[a.trackIndex];
      if (!track) {
        throw new BridgeError("TARGET_NOT_FOUND", `找不到轨道 #${a.trackIndex}`);
      }
      assertWritableVocalTrack(track, a.trackIndex);

      const hasBarRange = typeof a.barStart === "number" || typeof a.barEnd === "number";
      // 省略 partIndex 且无 noteIndices 时默认作用于整轨全部 Part，方便整首歌一键移调
      const partIndexArg =
        a.partIndex !== undefined
          ? a.partIndex
          : Array.isArray(a.noteIndices) && a.noteIndices.length > 0
            ? 0
            : "all";
      const targetPartIndices = resolveTargetPartIndices(track, a.trackIndex, partIndexArg, hasBarRange);

      const tOpts: Parameters<typeof transposeTrackParts>[3] = {
        semitones: a.semitones,
      };
      if (typeof a.barStart === "number") tOpts.barStart = a.barStart;
      if (typeof a.barEnd === "number") tOpts.barEnd = a.barEnd;
      if (Array.isArray(a.noteIndices)) {
        tOpts.noteIndices = a.noteIndices.filter(
          (n): n is number => typeof n === "number" && Number.isInteger(n),
        );
      }

      const res = transposeTrackParts(seq, track, targetPartIndices, tOpts);
      const sign = res.semitones > 0 ? `+${res.semitones}` : `${res.semitones}`;
      return {
        summary: `track#${a.trackIndex} 移调 ${sign} 半音 (${res.modifiedNoteCount} 音符, ${res.beforeRange ?? "-"} → ${res.afterRange ?? "-"})`,
        details: { ...res },
      };
  }

  if (action === "set_controllers") {
      if (
        typeof a.trackIndex !== "number" ||
        typeof a.controllerName !== "string" ||
        !a.controllerName.trim() ||
        !Array.isArray(a.events)
      ) {
        throw new BridgeError(
          "INVALID_ARGS",
          "set_controllers 需要 trackIndex、controllerName 与 events 数组。",
        );
      }
      const partIndex = typeof a.partIndex === "number" ? a.partIndex : 0;
      const { part } = getTargetPart(seq, a.trackIndex, partIndex);
      if (!Array.isArray(part.controllers)) {
        part.controllers = [];
      }

      const name = a.controllerName.trim();
      let ctrl: VprController | undefined = part.controllers.find((c) => c.name === name);
      if (!ctrl) {
        ctrl = { name, events: [] };
        part.controllers.push(ctrl);
      }

      const newEvents = a.events
        .filter(
          (e): e is { pos: number; value: number } =>
            Boolean(e) &&
            typeof (e as Record<string, unknown>).pos === "number" &&
            typeof (e as Record<string, unknown>).value === "number",
        )
        .map((e) => ({ pos: Math.max(0, Math.round(e.pos)), value: e.value }));

      const rangeStart =
        typeof a.rangeStartTick === "number"
          ? a.rangeStartTick
          : newEvents.length > 0
            ? Math.min(...newEvents.map((e) => e.pos))
            : 0;
      const rangeEnd =
        typeof a.rangeEndTick === "number"
          ? a.rangeEndTick
          : newEvents.length > 0
            ? Math.max(...newEvents.map((e) => e.pos))
            : Number.MAX_SAFE_INTEGER;

      // 仅替换 [rangeStart, rangeEnd] 区间内事件，保留区间外全部手调点
      const preserved = ctrl.events.filter((ev) => ev.pos < rangeStart || ev.pos > rangeEnd);
      ctrl.events = [...preserved, ...newEvents].sort((x, y) => x.pos - y.pos);

      return {
        summary: `track#${a.trackIndex}/part#${partIndex} 局部更新控制器 ${name} [${rangeStart}, ${rangeEnd}]`,
      };
  }

  throw new BridgeError("INVALID_ARGS", `不支持的工程内修改动作: ${action}`);
}
