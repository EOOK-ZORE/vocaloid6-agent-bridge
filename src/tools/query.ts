import { prepareLyricsUnified, type LyricLangMode } from "../lyrics/align.js";
import { okResult, type BridgeRuntime } from "../runtime.js";
import { inspectScoreFile } from "../score/index.js";
import { queryPartCurve } from "../tuning/curves.js";
import { BridgeError, type ContextMode, type ToolResult } from "../types/protocol.js";
import type { VprVocalPart } from "../types/vpr.js";
import { readVprArchive } from "../vpr/archive.js";
import { barToTick, TRACK_TYPE } from "../vpr/constants.js";
import {
  computeSliceDigest,
  queryTrackSlice,
  summarizeSequence,
} from "../vpr/model.js";

export interface QueryParams {
  action: string;
  args?: Record<string, unknown>;
  contextMode?: ContextMode;
  fields?: string[];
}

function projectTopLevelFields(
  data: Record<string, unknown>,
  fields?: string[],
): Record<string, unknown> {
  if (!fields || fields.length === 0) {
    return data;
  }
  const out: Record<string, unknown> = {};
  for (const key of fields) {
    if (key in data) {
      out[key] = data[key];
    }
  }
  // 写意图上下文指纹始终保留，避免字段过滤导致后续无法写入
  if ("contextId" in data && !("contextId" in out)) {
    out.contextId = data.contextId;
  }
  return out;
}

export async function handleQuery(
  runtime: BridgeRuntime,
  params: QueryParams,
): Promise<ToolResult<Record<string, unknown>>> {
  const action = params.action;
  const args = params.args ?? {};
  const mode: ContextMode = params.contextMode ?? "readOnly";

  if (action === "prepare_lyrics") {
    const text = typeof args.text === "string" ? args.text : "";
    if (!text.trim()) {
      throw new BridgeError("INVALID_ARGS", "prepare_lyrics 需要非空的 text 参数。");
    }
    const prepOpts: Parameters<typeof prepareLyricsUnified>[1] = {};
    if (
      args.lang === "ja" ||
      args.lang === "en" ||
      args.lang === "zh" ||
      args.lang === "mixed" ||
      args.lang === "auto"
    ) {
      prepOpts.lang = args.lang as LyricLangMode;
    }
    if (args.readings && typeof args.readings === "object") {
      prepOpts.readings = args.readings as Record<string, string>;
    }
    if (args.customSyllables && typeof args.customSyllables === "object") {
      prepOpts.customSyllables = args.customSyllables as Record<string, string[]>;
    }
    if (args.customPinyin && typeof args.customPinyin === "object") {
      prepOpts.customPinyin = args.customPinyin as Record<string, string>;
    }
    if (args.explicitPhonemes && typeof args.explicitPhonemes === "object") {
      prepOpts.explicitPhonemes = args.explicitPhonemes as Record<string, string>;
    }
    if (args.phonemeOverridesByIndex && typeof args.phonemeOverridesByIndex === "object") {
      const byIdx: Record<number, string> = {};
      for (const [k, v] of Object.entries(args.phonemeOverridesByIndex as Record<string, unknown>)) {
        const idx = Number.parseInt(k, 10);
        if (Number.isInteger(idx) && typeof v === "string") byIdx[idx] = v;
      }
      prepOpts.phonemeOverridesByIndex = byIdx;
    }
    if (args.sokuonPolicy === "skip" || args.sokuonPolicy === "keep" || args.sokuonPolicy === "sil_note") {
      prepOpts.sokuonPolicy = args.sokuonPolicy;
    }
    if (typeof args.lockNPhoneme === "boolean") {
      prepOpts.lockNPhoneme = args.lockNPhoneme;
    }

    const result = prepareLyricsUnified(text, prepOpts);
    return okResult(
      projectTopLevelFields(
        {
          action,
          detectedLang: result.detectedLang,
          langIDsUsed: result.langIDsUsed,
          unitCount: result.units.length,
          unconvertedKanji: result.unconvertedKanji,
          units: result.units,
        },
        params.fields,
      ),
      { warnings: result.warnings },
    );
  }

  if (action === "inspect_score") {
    const scorePath = typeof args.scorePath === "string" ? args.scorePath.trim() : "";
    if (!scorePath) {
      throw new BridgeError("INVALID_ARGS", "inspect_score 需要非空的 scorePath 参数。");
    }
    const report = await inspectScoreFile(scorePath);
    return okResult(
      projectTopLevelFields(
        {
          action,
          report,
        },
        params.fields,
      ),
    );
  }

  const projectPath = runtime.resolveProjectPath(
    typeof args.projectPath === "string" ? args.projectPath : undefined,
  );

  if (action === "list_snapshots") {
    const limit = typeof args.limit === "number" ? args.limit : 20;
    const snapshots = await runtime.snapshotStore.listSnapshots(projectPath, limit);
    return okResult(
      projectTopLevelFields(
        {
          action,
          projectPath,
          count: snapshots.length,
          snapshots,
        },
        params.fields,
      ),
    );
  }

  const archive = await readVprArchive(projectPath);
  // 自动记忆最近访问的工程作为活动工程（若此前未绑定）
  if (!runtime.activeProjectPath) {
    runtime.activeProjectPath = archive.filePath;
  }

  if (action === "project_overview") {
    const summary = summarizeSequence(archive.sequence);
    const sliceDigest = computeSliceDigest(summary);
    const token = runtime.contextGuard.issueContext({
      projectPath: archive.filePath,
      fileSha256: archive.sha256,
      sliceDigest,
      mode,
      action,
    });
    return okResult(
      projectTopLevelFields(
        {
          action,
          projectPath: archive.filePath,
          fileSha256: archive.sha256,
          sizeBytes: archive.sizeBytes,
          preservedAssetCount: archive.extraEntries.filter((e) => !e.dir).length,
          contextMode: mode,
          contextId: token.contextId,
          overview: summary,
        },
        params.fields,
      ),
    );
  }

  if (action === "track_notes") {
    if (typeof args.trackIndex !== "number" || !Number.isInteger(args.trackIndex)) {
      throw new BridgeError("INVALID_ARGS", "track_notes 需要整数参数 trackIndex。");
    }
    const sliceOpts: {
      trackIndex: number;
      partIndex?: number;
      barStart?: number;
      barEnd?: number;
      includeAiExp?: boolean;
      includeMidiEffects?: boolean;
      includeControllers?: boolean;
      dense?: boolean;
      noteFields?: string[];
      maxNotes?: number;
    } = {
      trackIndex: args.trackIndex,
    };
    if (typeof args.partIndex === "number") sliceOpts.partIndex = args.partIndex;
    if (typeof args.barStart === "number") sliceOpts.barStart = args.barStart;
    if (typeof args.barEnd === "number") sliceOpts.barEnd = args.barEnd;
    if (typeof args.includeAiExp === "boolean") sliceOpts.includeAiExp = args.includeAiExp;
    if (typeof args.includeMidiEffects === "boolean") sliceOpts.includeMidiEffects = args.includeMidiEffects;
    if (typeof args.includeControllers === "boolean") sliceOpts.includeControllers = args.includeControllers;
    if (typeof args.dense === "boolean") sliceOpts.dense = args.dense;
    if (Array.isArray(args.noteFields)) {
      sliceOpts.noteFields = args.noteFields.filter((f): f is string => typeof f === "string");
    }
    if (typeof args.maxNotes === "number") sliceOpts.maxNotes = args.maxNotes;

    const slice = queryTrackSlice(archive.sequence, sliceOpts);
    const sliceDigest = computeSliceDigest(slice);
    const token = runtime.contextGuard.issueContext({
      projectPath: archive.filePath,
      fileSha256: archive.sha256,
      sliceDigest,
      mode,
      action,
    });

    return okResult(
      projectTopLevelFields(
        {
          action,
          projectPath: archive.filePath,
          fileSha256: archive.sha256,
          contextMode: mode,
          contextId: token.contextId,
          slice,
        },
        params.fields,
      ),
    );
  }

  if (action === "query_curve") {
    if (
      typeof args.trackIndex !== "number" ||
      !Number.isInteger(args.trackIndex) ||
      typeof args.controllerName !== "string" ||
      !args.controllerName.trim()
    ) {
      throw new BridgeError("INVALID_ARGS", "query_curve 需要整数 trackIndex 与非空 controllerName。");
    }
    const track = archive.sequence.tracks[args.trackIndex];
    if (!track) {
      throw new BridgeError("TARGET_NOT_FOUND", `找不到轨道 #${args.trackIndex}`);
    }
    if (track.type === TRACK_TYPE.AUDIO) {
      throw new BridgeError("AUDIO_TRACK_READONLY", `轨道 #${args.trackIndex} 为音频轨，不包含自动化人声控制器曲线。`);
    }
    const partIndex = typeof args.partIndex === "number" ? args.partIndex : 0;
    const part = track.parts[partIndex] as VprVocalPart | undefined;
    if (!part) {
      throw new BridgeError("TARGET_NOT_FOUND", `轨道 #${args.trackIndex} 中找不到 Part #${partIndex}`);
    }

    const timeSigs = archive.sequence.masterTrack?.timeSig?.events ?? [];
    const partOffset = part.pos ?? 0;
    const rangeStartTick =
      typeof args.rangeStartTick === "number"
        ? args.rangeStartTick
        : typeof args.barStart === "number"
          ? Math.max(0, barToTick(args.barStart, timeSigs) - partOffset)
          : 0;
    const rangeEndTick =
      typeof args.rangeEndTick === "number"
        ? args.rangeEndTick
        : typeof args.barEnd === "number"
          ? Math.max(rangeStartTick, barToTick(args.barEnd + 1, timeSigs) - partOffset)
          : part.duration;

    const qOpts: Parameters<typeof queryPartCurve>[2] = {
      rangeStartTick,
      rangeEndTick,
    };
    if (typeof args.sampleStepTicks === "number") qOpts.sampleStepTicks = args.sampleStepTicks;
    if (typeof args.includeRawEvents === "boolean") qOpts.includeRawEvents = args.includeRawEvents;

    const curve = queryPartCurve(part, args.controllerName.trim(), qOpts);
    const sliceDigest = computeSliceDigest(curve);
    const token = runtime.contextGuard.issueContext({
      projectPath: archive.filePath,
      fileSha256: archive.sha256,
      sliceDigest,
      mode,
      action,
    });

    return okResult(
      projectTopLevelFields(
        {
          action,
          projectPath: archive.filePath,
          fileSha256: archive.sha256,
          contextMode: mode,
          contextId: token.contextId,
          trackIndex: args.trackIndex,
          partIndex,
          curve,
        },
        params.fields,
      ),
    );
  }

  throw new BridgeError("INVALID_ARGS", `v6_query 不支持 action: ${action}`, {
    details: {
      supportedActions: [
        "project_overview",
        "track_notes",
        "query_curve",
        "list_snapshots",
        "prepare_lyrics",
        "inspect_score",
      ],
    },
  });
}
