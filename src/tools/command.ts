import fs from "node:fs/promises";
import path from "node:path";
import type { ScaleName, StructureName } from "../compose/generator.js";
import { generateDraftWithProvider } from "../compose/provider.js";
import { buildHarmonyAiTrack, type HarmonyIntervalType } from "../harmony/generator.js";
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
  upsertMidiEffect,
  type AiExpressionPresetName,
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
  VprVocalPart,
} from "../types/vpr.js";
import {
  discoverVoicebanks,
  importVoicebanksFromTemplateVpr,
  resolveVoicebank,
} from "../voicebanks/registry.js";
import {
  computeSha256,
  packVprBuffer,
  readVprArchive,
  writeVprArchiveAtomic,
} from "../vpr/archive.js";
import { buildVprNote, createVprSequence } from "../vpr/builder.js";
import {
  AI_EXP_KEYS,
  barToTick,
  createDefaultAiExp,
  createDefaultAiMidiEffects,
  LANG_ID,
  SAFE_G2PA_PLACEHOLDER_PHONEME,
  TICKS_PER_BEAT,
  TRACK_TYPE,
} from "../vpr/constants.js";
import {
  assertWritableVocalTrack,
  computeSequenceDiff,
  ensureVoiceDeclared,
  summarizeSequence,
} from "../vpr/model.js";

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

/**
 * 执行受乐观锁 + 自动本地快照 + 原子写盘保护的已有工程修改。
 */
async function executeGuardedMutation(
  runtime: BridgeRuntime,
  params: CommandParams,
  mutate: (sequence: VprSequence, args: Record<string, unknown>) => Promise<{ summary: string; warnings?: string[] }>,
): Promise<ToolResult<Record<string, unknown>>> {
  const args = params.args ?? {};
  const expectedEffect: ExpectedEffect = params.expectedEffect ?? "allowAlreadySatisfied";
  const projectPath = runtime.resolveProjectPath(
    typeof args.projectPath === "string" ? args.projectPath : undefined,
  );

  // 1. 校验乐观锁 writeIntent contextId 与磁盘 SHA-256
  await runtime.contextGuard.verifyWriteContext(params.contextId, projectPath);

  // 2. 无损读取最新 .vpr，并深拷贝 before 状态用于 Diff
  const archive = await readVprArchive(projectPath);
  const beforeClone = structuredClone(archive.sequence);

  // 3. 在内存中执行修改
  const mutationInfo = await mutate(archive.sequence, args);

  // 4. 先预打包（内置 phoneme 红线门禁）并计算新 SHA-256
  const previewBuf = await packVprBuffer(archive.sequence, archive.extraEntries);
  const previewSha = computeSha256(previewBuf);
  const diff = computeSequenceDiff(beforeClone, archive.sequence, archive.sha256, previewSha);

  if (!diff.changed && expectedEffect === "mustChange") {
    throw new BridgeError(
      "NO_EFFECT_CONFLICT",
      `命令 ${params.action} 未产生任何工程变更，违反 expectedEffect="mustChange"。`,
      { details: { action: params.action, diff } },
    );
  }

  // 5. 写前归档本地快照，再原子写盘
  const snapshot = await runtime.snapshotStore.createSnapshot({
    projectPath: archive.filePath,
    action: params.action,
    summary: mutationInfo.summary,
    beforeSha256: archive.sha256,
  });

  const written = await writeVprArchiveAtomic(
    archive.filePath,
    archive.sequence,
    archive.extraEntries,
  );
  await runtime.snapshotStore.updateSnapshotAfterHash(
    archive.filePath,
    snapshot.snapshotId,
    written.sha256,
  );

  // 6. 吊销已消费的旧 contextId，记录最新版本供热文件夹 WAV 自动绑定
  if (params.contextId) {
    runtime.contextGuard.consumeContext(params.contextId);
  }
  runtime.activeProjectPath = written.filePath;
  await runtime.watchStore.recordActiveProjectRevision(written.filePath, written.sha256);

  const finalDiff = computeSequenceDiff(
    beforeClone,
    archive.sequence,
    archive.sha256,
    written.sha256,
  );

  const okOpts: { warnings?: string[]; nextStepHint: string } = {
    nextStepHint: REVERT_HINT,
  };
  if (mutationInfo.warnings && mutationInfo.warnings.length > 0) {
    okOpts.warnings = mutationInfo.warnings;
  }

  return okResult(
    {
      action: params.action,
      projectPath: written.filePath,
      fileSha256: written.sha256,
      sizeBytes: written.sizeBytes,
      snapshotId: snapshot.snapshotId,
      diff: finalDiff,
    },
    okOpts,
  );
}

export async function handleCommand(
  runtime: BridgeRuntime,
  params: CommandParams,
): Promise<ToolResult<Record<string, unknown>>> {
  const args = params.args ?? {};
  const action = params.action;

  // ── 无需既有工程 contextId 的独立动作 ──

  if (action === "import_template_voicebanks") {
    const templateVprPath = typeof args.templateVprPath === "string" ? args.templateVprPath.trim() : "";
    if (!templateVprPath) {
      throw new BridgeError("INVALID_ARGS", "import_template_voicebanks 需要 templateVprPath 参数。");
    }
    const res = await importVoicebanksFromTemplateVpr(
      templateVprPath,
      runtime.config.voicebankCachePath,
    );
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
    const written = await writeVprArchiveAtomic(absPath, seq);
    runtime.activeProjectPath = written.filePath;
    await runtime.watchStore.recordActiveProjectRevision(written.filePath, written.sha256);

    return okResult(
      {
        action,
        projectPath: written.filePath,
        fileSha256: written.sha256,
        sizeBytes: written.sizeBytes,
        voice,
        overview: summarizeSequence(seq),
      },
      { nextStepHint: "新工程已生成，可使用 v6_editor(operation='open_or_reload') 在 VOCALOID6 中打开。" },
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

    const written = await writeVprArchiveAtomic(absPath, seq);
    runtime.activeProjectPath = written.filePath;
    await runtime.watchStore.recordActiveProjectRevision(written.filePath, written.sha256);

    const opts: { warnings?: string[]; nextStepHint: string } = {
      nextStepHint: "已生成结构化 AI 轨初稿 .vpr，可用 v6_editor(operation='open_or_reload') 打开试听，或调用 v6_review(operation='preflight') 体检。",
    };
    if (draft.warnings.length > 0) {
      opts.warnings = draft.warnings;
    }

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

    if (createNew) {
      await assertNotExistsUnlessOverwrite(absProjectPath, Boolean(args.overwrite));
      const seq = createVprSequence({
        title: extracted.score.title,
        bpm: extracted.score.bpm,
        timeSigNumer: extracted.score.timeSigNumer,
        timeSigDenom: extracted.score.timeSigDenom,
        trackType: TRACK_TYPE.AI,
        trackName,
        voiceCompID: voice.compID,
        voiceName: voice.name,
        langIDs: voice.langIDs,
        notes: extracted.notes,
      });
      const written = await writeVprArchiveAtomic(absProjectPath, seq);
      runtime.activeProjectPath = written.filePath;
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
            noteCount: extracted.notes.length,
            droppedPolyphonyCount: extracted.droppedPolyphonyCount,
            trimmedOverlapCount: extracted.trimmedOverlapCount,
          },
          voice,
        },
        { nextStepHint: "曲谱已清洗并生成 AI 轨 .vpr，可用 v6_review(preflight) 体检或打开 V6 试听。" },
      );
    }

    // 追加到既有 .vpr：严格走乐观锁 + 本地快照保护，且默认不篡改原曲速
    return executeGuardedMutation(runtime, params, async (seq, a) => {
      ensureVoiceDeclared(seq, voice.compID, voice.name);
      const barTicks = TICKS_PER_BEAT * 4;
      const maxEnd = extracted.notes.reduce((m, n) => Math.max(m, n.pos + n.duration), 0);
      const partDuration = Math.max(barTicks * 8, Math.ceil((maxEnd + barTicks) / barTicks) * barTicks);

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
        parts: [
          {
            pos: 0,
            duration: partDuration,
            styleName: "No Effect",
            stylePresetID: "0c29827a-4289-495d-94d2-e23602d346c6",
            aiVoice: {
              compID: voice.compID,
              langIDs: voice.langIDs.map((langID) => ({ langID })),
            },
            midiEffects: createDefaultAiMidiEffects(),
            notes: extracted.notes,
          },
        ],
      });

      if (a.applyTempo === true && extracted.score.bpm > 20 && extracted.score.bpm < 300) {
        const tempoVal = Math.round(extracted.score.bpm * 100);
        seq.masterTrack.tempo.global.value = tempoVal;
        seq.masterTrack.tempo.events = [{ pos: 0, value: tempoVal }];
      }

      const warnings: string[] = [];
      if (extracted.droppedPolyphonyCount > 0) {
        warnings.push(`单声部清洗移除了 ${extracted.droppedPolyphonyCount} 个同拍复音和弦音符。`);
      }
      if (extracted.trimmedOverlapCount > 0) {
        warnings.push(`单声部清洗截断消除了 ${extracted.trimmedOverlapCount} 处跨音符重叠。`);
      }

      return {
        summary: `从 ${extracted.score.format} 导入轨「${trackName}」(${extracted.notes.length} 音符)`,
        warnings,
      };
    });
  }

  // ── 需要 writeIntent 乐观锁保护的既有工程修改动作 ──

  if (action === "add_notes") {
    return executeGuardedMutation(runtime, params, async (seq, a) => {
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
    });
  }

  if (action === "edit_notes") {
    return executeGuardedMutation(runtime, params, async (seq, a) => {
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
    });
  }

  if (action === "delete_notes") {
    return executeGuardedMutation(runtime, params, async (seq, a) => {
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
    });
  }

  if (action === "set_lyrics") {
    return executeGuardedMutation(runtime, params, async (seq, a) => {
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
    });
  }

  if (action === "set_voice") {
    return executeGuardedMutation(runtime, params, async (seq, a) => {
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
    });
  }

  if (action === "set_midi_effects") {
    return executeGuardedMutation(runtime, params, async (seq, a) => {
      if (typeof a.trackIndex !== "number" || !Array.isArray(a.effects) || a.effects.length === 0) {
        throw new BridgeError("INVALID_ARGS", "set_midi_effects 需要 trackIndex 与非空 effects 数组。");
      }
      const partIndex = typeof a.partIndex === "number" ? a.partIndex : 0;
      const { part } = getTargetPart(seq, a.trackIndex, partIndex);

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

      return { summary: `track#${a.trackIndex}/part#${partIndex} 更新 ${a.effects.length} 项 midiEffects` };
    });
  }

  if (action === "tune_ai_expression") {
    return executeGuardedMutation(runtime, params, async (seq, a) => {
      if (typeof a.trackIndex !== "number") {
        throw new BridgeError("INVALID_ARGS", "tune_ai_expression 需要 trackIndex 参数。");
      }
      const partIndex = typeof a.partIndex === "number" ? a.partIndex : 0;
      const { track, part } = getTargetPart(seq, a.trackIndex, partIndex);
      if (track.type !== TRACK_TYPE.AI) {
        throw new BridgeError("INVALID_ARGS", `轨道 #${a.trackIndex} 不是 VOCALOID:AI 轨 (type=2)，不支持 aiExp 调教。`);
      }

      const allNotes = part.notes ?? [];
      const timeSigs = seq.masterTrack?.timeSig?.events ?? [];
      const partOffset = part.pos ?? 0;

      let targetNotes: VprNote[];
      if (Array.isArray(a.noteIndices) && a.noteIndices.length > 0) {
        targetNotes = [];
        for (const rawIdx of a.noteIndices) {
          if (typeof rawIdx === "number" && Number.isInteger(rawIdx) && allNotes[rawIdx]) {
            targetNotes.push(allNotes[rawIdx]!);
          }
        }
      } else {
        const startTick = typeof a.barStart === "number" ? barToTick(a.barStart, timeSigs) : 0;
        const endTick =
          typeof a.barEnd === "number" ? barToTick(a.barEnd + 1, timeSigs) : Number.MAX_SAFE_INTEGER;
        targetNotes = allNotes.filter((n) => {
          const absPos = partOffset + n.pos;
          return absPos >= startTick && absPos < endTick;
        });
      }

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

      const res = applyAiExpressionTuning(part, targetNotes, tuneOpts);
      return {
        summary: `track#${a.trackIndex}/part#${partIndex} AI 表现力调教 ${res.modifiedNoteCount} 个音符${res.presetApplied ? ` (preset=${res.presetApplied})` : ""}`,
      };
    });
  }

  if (action === "transform_curve") {
    return executeGuardedMutation(runtime, params, async (seq, a) => {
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
    });
  }

  if (action === "generate_harmony") {
    return executeGuardedMutation(runtime, params, async (seq, a) => {
      if (
        typeof a.sourceTrackIndex !== "number" ||
        typeof a.key !== "string" ||
        !a.key.trim() ||
        typeof a.interval !== "string"
      ) {
        throw new BridgeError("INVALID_ARGS", "generate_harmony 需要 sourceTrackIndex、key 与 interval 参数。");
      }
      const sourcePartIndex = typeof a.sourcePartIndex === "number" ? a.sourcePartIndex : 0;
      const { part: sourcePart } = getTargetPart(seq, a.sourceTrackIndex, sourcePartIndex);

      let voiceCompID = sourcePart.aiVoice?.compID ?? sourcePart.voice?.compID ?? "";
      let voiceName =
        seq.voices.find((v) => v.compID === voiceCompID)?.name || voiceCompID;
      let langIDs =
        sourcePart.aiVoice?.langIDs.map((l) => l.langID) ?? [LANG_ID.JAPANESE, LANG_ID.ENGLISH, LANG_ID.CHINESE];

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
      const hOpts: Parameters<typeof buildHarmonyAiTrack>[0] = {
        sourcePart,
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

      const built = buildHarmonyAiTrack(hOpts);
      seq.tracks.push(built.track);

      return {
        summary: `基于 track#${a.sourceTrackIndex} 生成和声 AI 轨「${built.track.name}」(${built.noteCount} 音符, ${a.key} ${built.scaleUsed})`,
      };
    });
  }

  if (action === "set_controllers") {
    return executeGuardedMutation(runtime, params, async (seq, a) => {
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
    });
  }

  throw new BridgeError("INVALID_ARGS", `v6_command 不支持 action: ${action}`, {
    details: {
      supportedActions: [
        "create_project",
        "compose_draft",
        "add_notes",
        "edit_notes",
        "delete_notes",
        "set_lyrics",
        "set_voice",
        "set_midi_effects",
        "set_controllers",
        "tune_ai_expression",
        "transform_curve",
        "import_score",
        "export_score",
        "generate_harmony",
        "import_template_voicebanks",
        "rollback",
      ],
    },
  });
}
