import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { BridgeRuntime } from "../src/runtime.js";
import { handleCommand } from "../src/tools/command.js";
import { handleDescribe } from "../src/tools/describe.js";
import { handleQuery } from "../src/tools/query.js";
import { handleReview } from "../src/tools/review.js";
import type { ToolResult } from "../src/types/protocol.js";
import type { VprAudioPart, VprVocalPart } from "../src/types/vpr.js";
import { readVprArchive } from "../src/vpr/archive.js";
import { TRACK_TYPE } from "../src/vpr/constants.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "v6bridge-p0-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

/** 生成指定采样率/声道/峰值的 32-bit IEEE Float WAV（用于测试重采样与防削波转 16-bit PCM） */
function buildFloat32Wav(opts: {
  sampleRate: number;
  channels: number;
  durationSec: number;
  peakAmplitude: number;
  freqHz?: number;
}): Buffer {
  const frames = Math.round(opts.sampleRate * opts.durationSec);
  const dataSize = frames * opts.channels * 4;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write("WAVE", 8, "ascii");
  buf.write("fmt ", 12, "ascii");
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(3, 20); // IEEE Float
  buf.writeUInt16LE(opts.channels, 22);
  buf.writeUInt32LE(opts.sampleRate, 24);
  buf.writeUInt32LE(opts.sampleRate * opts.channels * 4, 28);
  buf.writeUInt16LE(opts.channels * 4, 32);
  buf.writeUInt16LE(32, 34);
  buf.write("data", 36, "ascii");
  buf.writeUInt32LE(dataSize, 40);

  const freq = opts.freqHz ?? 440;
  for (let f = 0; f < frames; f++) {
    const s = Math.sin((2 * Math.PI * freq * f) / opts.sampleRate) * opts.peakAmplitude;
    for (let c = 0; c < opts.channels; c++) {
      buf.writeFloatLE(s, 44 + (f * opts.channels + c) * 4);
    }
  }
  return buf;
}

/** 构造 16-bit PCM 单声道合成干声 WAV（用于多 Part 跨段 score_audio_align 回归测试） */
function buildMultiNoteDryWav(
  notes: Array<{ startSec: number; endSec: number; midi: number }>,
  totalSec: number,
  sampleRate = 44100,
): Buffer {
  const frames = Math.round(totalSec * sampleRate);
  const pcm = new Float64Array(frames);
  for (const n of notes) {
    const hz = 440 * Math.pow(2, (n.midi - 69) / 12);
    const s0 = Math.max(0, Math.round(n.startSec * sampleRate));
    const s1 = Math.min(frames, Math.round(n.endSec * sampleRate));
    for (let i = s0; i < s1; i++) {
      pcm[i] = 0.55 * Math.sin((2 * Math.PI * hz * (i - s0)) / sampleRate);
    }
  }
  const dataSize = frames * 2;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write("WAVE", 8, "ascii");
  buf.write("fmt ", 12, "ascii");
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36, "ascii");
  buf.writeUInt32LE(dataSize, 40);
  for (let i = 0; i < frames; i++) {
    buf.writeInt16LE(Math.round(pcm[i]! * 32767), 44 + i * 2);
  }
  return buf;
}

function unwrapOk<T>(res: ToolResult<T>): T {
  expect(res.ok).toBe(true);
  if (!res.ok) {
    throw new Error(`Expected ok result, got error: ${res.error.code} ${res.error.message}`);
  }
  return res.data;
}

async function getWriteContext(runtime: BridgeRuntime, projectPath: string): Promise<string> {
  const res = await handleQuery(runtime, {
    action: "project_overview",
    contextMode: "writeIntent",
    args: { projectPath },
  });
  return (unwrapOk(res) as { contextId: string }).contextId;
}

describe("P0-1: 音频轨导入（防削波转 16-bit PCM）、删除清理与轨混音控制", () => {
  it("支持 32-bit Float 超峰值 + 48kHz 重采样安全导入、set_track_mix 调音与 remove_audio_track 孤立资产清理", async () => {
    const dir = await makeTempDir();
    const runtime = new BridgeRuntime({ stateDir: path.join(dir, ".v6-bridge") });
    const vprPath = path.join(dir, "audio_test.vpr");
    const wavPath = path.join(dir, "hot_inst.wav");

    // 峰值 1.45 (>0 dBFS) 且为 48kHz 立体声 32-bit float
    await fs.writeFile(
      wavPath,
      buildFloat32Wav({ sampleRate: 48000, channels: 2, durationSec: 1.5, peakAmplitude: 1.45 }),
    );

    const created = await handleCommand(runtime, {
      action: "create_project",
      args: { projectPath: vprPath, bpm: 150, voice: "BLPN54Z9CDYTPLCB" },
    });
    expect(created.ok).toBe(true);

    // 1. 导入音频轨
    const ctx1 = await getWriteContext(runtime, vprPath);
    const added = await handleCommand(runtime, {
      action: "add_audio_track",
      contextId: ctx1,
      args: {
        projectPath: vprPath,
        wavPath,
        trackName: "Instrumental",
        volumeDb: -6,
        panpot: 4,
      },
    });
    const addDetails = (unwrapOk(added) as { details: { newTrackIndex: number; assetPath: string; audioInfo: Record<string, unknown> } }).details;
    expect(addDetails.newTrackIndex).toBe(1);
    expect(addDetails.audioInfo.antiClippingApplied).toBe(true);
    expect(addDetails.audioInfo.resampled).toBe(true);
    expect(addDetails.audioInfo.targetSampleRate).toBe(44100);
    expect(Number(addDetails.audioInfo.durationMs)).toBeCloseTo(1500, 0);

    // 回读校验内嵌 WAV 确为 16-bit 44100Hz 立体声且无削波
    const arc1 = await readVprArchive(vprPath);
    expect(arc1.sequence.tracks).toHaveLength(2);
    const audioTrack = arc1.sequence.tracks[1]!;
    expect(audioTrack.type).toBe(TRACK_TYPE.AUDIO);
    expect(audioTrack.volume.events[0]?.value).toBe(-60);
    expect(audioTrack.panpot.events[0]?.value).toBe(4);
    const audioPart = audioTrack.parts[0] as VprAudioPart;
    expect((audioPart.region as { end: number }).end).toBeCloseTo(1500, 0);

    const asset = arc1.extraEntries.find((e) => e.name === addDetails.assetPath);
    expect(asset).toBeDefined();
    const assetBuf = Buffer.from(asset!.data);
    expect(assetBuf.readUInt16LE(20)).toBe(1); // PCM
    expect(assetBuf.readUInt16LE(22)).toBe(2); // Stereo
    expect(assetBuf.readUInt32LE(24)).toBe(44100);
    expect(assetBuf.readUInt16LE(34)).toBe(16);

    // 2. 确认 Audio 轨依然拒绝人声音符写入，但允许 set_track_mix
    const ctx2 = await getWriteContext(runtime, vprPath);
    await expect(
      handleCommand(runtime, {
        action: "add_notes",
        contextId: ctx2,
        args: {
          projectPath: vprPath,
          trackIndex: 1,
          notes: [{ pos: 0, duration: 480, number: 60, lyric: "あ" }],
        },
      }),
    ).rejects.toThrow(/音频轨/);

    const mixed = await handleCommand(runtime, {
      action: "set_track_mix",
      contextId: ctx2,
      args: {
        projectPath: vprPath,
        trackIndex: 1,
        volumeDb: -10.5,
        isMuted: true,
        name: "Inst Muted",
      },
    });
    expect(mixed.ok).toBe(true);
    const arc2 = await readVprArchive(vprPath);
    expect(arc2.sequence.tracks[1]!.volume.events[0]?.value).toBe(-105);
    expect(arc2.sequence.tracks[1]!.isMuted).toBe(true);
    expect(arc2.sequence.tracks[1]!.name).toBe("Inst Muted");

    // 3. 删除音频轨并验证孤立 WAV 资产同步清理
    const ctx3 = await getWriteContext(runtime, vprPath);
    const removed = await handleCommand(runtime, {
      action: "remove_audio_track",
      contextId: ctx3,
      args: { projectPath: vprPath, trackIndex: 1 },
    });
    const rmDetails = (unwrapOk(removed) as { details: { prunedAssets: string[] } }).details;
    expect(rmDetails.prunedAssets).toContain(addDetails.assetPath);

    const arc3 = await readVprArchive(vprPath);
    expect(arc3.sequence.tracks).toHaveLength(1);
    expect(arc3.extraEntries.some((e) => e.name === addDetails.assetPath)).toBe(false);
  });
});

describe("P0-2: 原生 .svp 曲谱解析、多 Part 保留、自定义音素映射与关联音频导入", () => {
  it("从带末尾空字节的多分组 .svp 完整还原命名 Part、助词/长音自定义音素、促音/延音及伴奏轨", async () => {
    const dir = await makeTempDir();
    const runtime = new BridgeRuntime({ stateDir: path.join(dir, ".v6-bridge") });
    const instWavName = "demo_inst.wav";
    const refWavName = "demo_ref.wav";
    await fs.writeFile(
      path.join(dir, instWavName),
      buildFloat32Wav({ sampleRate: 44100, channels: 2, durationSec: 1.0, peakAmplitude: 1.3 }),
    );
    await fs.writeFile(
      path.join(dir, refWavName),
      buildFloat32Wav({ sampleRate: 44100, channels: 2, durationSec: 1.0, peakAmplitude: 0.5 }),
    );

    const B = 705_600_000; // 1 beat = 480 ticks
    const svpDoc = {
      version: 204,
      time: {
        meter: [{ index: 0, numerator: 4, denominator: 4 }],
        tempo: [{ position: 0, bpm: 150 }],
      },
      library: [
        {
          uuid: "g-verse1",
          name: "verse1",
          notes: [
            { onset: B * 1, duration: B / 2, pitch: 60, lyrics: "は", phonemes: "w a" },
            { onset: B * 1.5, duration: B / 2, pitch: 62, lyrics: "っ", phonemes: "" },
            { onset: B * 2, duration: B, pitch: 64, lyrics: "-", phonemes: "" },
          ],
        },
        {
          uuid: "g-chorus1",
          name: "chorus1",
          notes: [
            { onset: 0, duration: B / 2, pitch: 67, lyrics: "よ", phonemes: "" },
            { onset: B / 2, duration: B / 2, pitch: 69, lyrics: "う", phonemes: "o" },
          ],
        },
      ],
      tracks: [
        {
          name: "Lead",
          mainGroup: { uuid: "g-main", name: "main", notes: [] },
          mainRef: { groupID: "g-main", blickOffset: 0, pitchOffset: 0 },
          groups: [
            { groupID: "g-verse1", blickOffset: 0, pitchOffset: 0 },
            { groupID: "g-chorus1", blickOffset: B * 8, pitchOffset: 0 }, // bar 3 开始
          ],
        },
        {
          name: "Instrumental",
          mainGroup: { uuid: "a1", name: "main", notes: [] },
          mainRef: { groupID: "a1", blickOffset: 0, audio: { filename: instWavName, duration: 1.0 } },
          mixer: { gainDecibel: -6, mute: false, solo: true },
        },
        {
          name: "Ref Vocal",
          mainGroup: { uuid: "a2", name: "main", notes: [] },
          mainRef: { groupID: "a2", blickOffset: 0, audio: { filename: refWavName, duration: 1.0 } },
          mixer: { gainDecibel: 0, mute: false, solo: false },
        },
      ],
    };

    const svpPath = path.join(dir, "sample.svp");
    // 模拟 SynthV 尾部 \0 填充字节
    await fs.writeFile(svpPath, `${JSON.stringify(svpDoc)}\0\0\0`, "utf8");

    // 1. inspect_score 只读体检
    const inspect = await handleQuery(runtime, {
      action: "inspect_score",
      args: { scorePath: svpPath },
    });
    const report = (unwrapOk(inspect) as { report: { format: string; bpm: number; tracks: Array<{ groupNames: string[]; customPhonemeCount: number }>; audioTracks?: unknown[] } }).report;
    expect(report.format).toBe("svp");
    expect(report.bpm).toBe(150);
    expect(report.tracks[0]!.groupNames).toEqual(["verse1", "chorus1"]);
    expect(report.tracks[0]!.customPhonemeCount).toBe(2);
    expect(report.audioTracks).toHaveLength(2);

    // 2. import_score 一键导入多 Part + 自定义音素 + 伴奏轨
    const outVpr = path.join(dir, "from_svp.vpr");
    const imported = await handleCommand(runtime, {
      action: "import_score",
      args: {
        scorePath: svpPath,
        projectPath: outVpr,
        voice: "BLPN54Z9CDYTPLCB",
        styleName: "NurseRobot_TT Default",
        preserveGroups: true,
        importAudioTracks: true,
      },
    });
    expect(imported.ok).toBe(true);

    const arc = await readVprArchive(outVpr);
    expect(arc.sequence.masterTrack.tempo.events[0]?.value).toBe(15000);
    expect(arc.sequence.tracks).toHaveLength(3);

    const aiTrack = arc.sequence.tracks[0]!;
    expect(aiTrack.parts).toHaveLength(2);
    const p0 = aiTrack.parts[0] as VprVocalPart;
    const p1 = aiTrack.parts[1] as VprVocalPart;
    expect(p0.name).toBe("verse1");
    expect(p1.name).toBe("chorus1");
    expect(p0.styleName).toBe("NurseRobot_TT Default");
    expect(p0.pos + p0.duration).toBeLessThanOrEqual(p1.pos);

    // 验证音素保留与日语促音/延音规则
    expect(p0.notes![0]!.phoneme).toBe("w a");
    expect(p0.notes![0]!.isProtected).toBe(true);
    expect(p0.notes![1]!.phoneme).toBe("Sil");
    expect(p0.notes![1]!.isProtected).toBe(false);
    expect(p0.notes![2]!.phoneme).toBe("-");
    expect(p0.notes![2]!.isProtected).toBe(false);
    expect(p1.notes![1]!.phoneme).toBe("o");
    expect(p1.notes![1]!.isProtected).toBe(true);

    // 验证关联音频轨：solo 伴奏未静音，非 solo 参考轨自动静音
    expect(arc.sequence.tracks[1]!.isMuted).toBe(false);
    expect(arc.sequence.tracks[2]!.isMuted).toBe(true);

    // 静态预检应全通过
    const preflight = await handleReview(runtime, {
      operation: "preflight",
      args: { projectPath: outVpr },
    });
    const pfReport = (unwrapOk(preflight) as { report: { passed: boolean; errorCount: number } }).report;
    expect(pfReport.passed).toBe(true);
    expect(pfReport.errorCount).toBe(0);
  });
});

describe("P0-3: 结构级管理命令（Track/Part/Style/移调）与多 Part 跨段路由", () => {
  it("跑通 add_track / create_part / split_part / rename_part / set_style / transpose / 多 Part 调教、和声与对齐质检", async () => {
    const dir = await makeTempDir();
    const runtime = new BridgeRuntime({ stateDir: path.join(dir, ".v6-bridge") });
    const vprPath = path.join(dir, "multipart.vpr");

    await handleCommand(runtime, {
      action: "create_project",
      args: { projectPath: vprPath, bpm: 120, voice: "BLPN54Z9CDYTPLCB" },
    });

    // 写入跨 bar 1 和 bar 2 的 4 颗音符
    let ctx = await getWriteContext(runtime, vprPath);
    await handleCommand(runtime, {
      action: "add_notes",
      contextId: ctx,
      args: {
        projectPath: vprPath,
        trackIndex: 0,
        partIndex: 0,
        notes: [
          { pos: 0, duration: 480, number: 60, lyric: "ど" },
          { pos: 480, duration: 480, number: 64, lyric: "み" },
          { pos: 1920, duration: 480, number: 67, lyric: "そ" },
          { pos: 2400, duration: 480, number: 72, lyric: "ど" },
        ],
      },
    });

    // 1. split_part 按 bar 2 (tick 1920) 无损拆分 Part 0 -> verse + chorus
    ctx = await getWriteContext(runtime, vprPath);
    const splitRes = await handleCommand(runtime, {
      action: "split_part",
      contextId: ctx,
      args: {
        projectPath: vprPath,
        trackIndex: 0,
        partIndex: 0,
        splitBar: 2,
        leftName: "verse",
        rightName: "chorus",
      },
    });
    expect(splitRes.ok).toBe(true);

    let arc = await readVprArchive(vprPath);
    expect(arc.sequence.tracks[0]!.parts).toHaveLength(2);
    const leftP = arc.sequence.tracks[0]!.parts[0] as VprVocalPart;
    const rightP = arc.sequence.tracks[0]!.parts[1] as VprVocalPart;
    expect(leftP.name).toBe("verse");
    expect(rightP.name).toBe("chorus");
    expect(leftP.notes).toHaveLength(2);
    expect(rightP.notes).toHaveLength(2);
    expect(rightP.pos).toBe(1920);
    expect(rightP.notes![0]!.pos).toBe(0); // 局部 pos 已重算归零

    // 2. create_part + rename_part + delete_part
    ctx = await getWriteContext(runtime, vprPath);
    const createdPart = await handleCommand(runtime, {
      action: "create_part",
      contextId: ctx,
      args: { projectPath: vprPath, trackIndex: 0, name: "temp", barStart: 10, durationBars: 4 },
    });
    expect(createdPart.ok).toBe(true);

    ctx = await getWriteContext(runtime, vprPath);
    await handleCommand(runtime, {
      action: "rename_part",
      contextId: ctx,
      args: { projectPath: vprPath, trackIndex: 0, partIndex: 2, name: "outro" },
    });
    arc = await readVprArchive(vprPath);
    expect(arc.sequence.tracks[0]!.parts[2]!.name).toBe("outro");

    ctx = await getWriteContext(runtime, vprPath);
    await handleCommand(runtime, {
      action: "delete_part",
      contextId: ctx,
      args: { projectPath: vprPath, trackIndex: 0, partIndex: 2 },
    });

    // 3. set_style (全轨切 Whisper，再单 Part 1 切 Cute)
    ctx = await getWriteContext(runtime, vprPath);
    await handleCommand(runtime, {
      action: "set_style",
      contextId: ctx,
      args: { projectPath: vprPath, trackIndex: 0, partIndex: "all", styleName: "NurseRobot_TT Whisper" },
    });
    ctx = await getWriteContext(runtime, vprPath);
    await handleCommand(runtime, {
      action: "set_style",
      contextId: ctx,
      args: { projectPath: vprPath, trackIndex: 0, partIndex: 1, styleName: "NurseRobot_TT Cute" },
    });
    arc = await readVprArchive(vprPath);
    expect((arc.sequence.tracks[0]!.parts[0] as VprVocalPart).styleName).toBe("NurseRobot_TT Whisper");
    expect((arc.sequence.tracks[0]!.parts[1] as VprVocalPart).styleName).toBe("NurseRobot_TT Cute");

    // 4. transpose 整轨多 Part 升 +2 半音
    ctx = await getWriteContext(runtime, vprPath);
    const transRes = await handleCommand(runtime, {
      action: "transpose",
      contextId: ctx,
      args: { projectPath: vprPath, trackIndex: 0, semitones: 2 },
    });
    const transDetails = (unwrapOk(transRes) as { details: { modifiedNoteCount: number; beforeRange: string; afterRange: string } }).details;
    expect(transDetails.modifiedNoteCount).toBe(4);
    expect(transDetails.beforeRange).toBe("C4..C5");
    expect(transDetails.afterRange).toBe("D4..D5");

    // 5. tune_ai_expression 与 set_midi_effects 跨多 Part 自动路由
    ctx = await getWriteContext(runtime, vprPath);
    const tuneRes = await handleCommand(runtime, {
      action: "tune_ai_expression",
      contextId: ctx,
      args: {
        projectPath: vprPath,
        trackIndex: 0,
        barStart: 1,
        barEnd: 3,
        preset: "natural_ballad",
      },
    });
    const tuneDetails = (unwrapOk(tuneRes) as { details: { affectedPartIndices: number[]; modifiedNoteCount: number } }).details;
    expect(tuneDetails.affectedPartIndices).toEqual([0, 1]);
    expect(tuneDetails.modifiedNoteCount).toBe(4);

    ctx = await getWriteContext(runtime, vprPath);
    const effRes = await handleCommand(runtime, {
      action: "set_midi_effects",
      contextId: ctx,
      args: {
        projectPath: vprPath,
        trackIndex: 0,
        partIndex: "all",
        effects: [{ id: "Take", parameters: { Lane630: 2 } }],
      },
    });
    expect((unwrapOk(effRes) as { details: { affectedPartIndices: number[] } }).details.affectedPartIndices).toEqual([0, 1]);

    // 6. generate_harmony 跨多 Part 生成同名分段和声 AI 轨
    ctx = await getWriteContext(runtime, vprPath);
    const harmRes = await handleCommand(runtime, {
      action: "generate_harmony",
      contextId: ctx,
      args: {
        projectPath: vprPath,
        sourceTrackIndex: 0,
        sourcePartIndex: "all",
        key: "D",
        interval: "third_above",
      },
    });
    expect(harmRes.ok).toBe(true);
    arc = await readVprArchive(vprPath);
    expect(arc.sequence.tracks).toHaveLength(2);
    expect(arc.sequence.tracks[1]!.parts).toHaveLength(2);
    expect(arc.sequence.tracks[1]!.parts[0]!.name).toBe("verse");
    expect(arc.sequence.tracks[1]!.parts[1]!.name).toBe("chorus");

    // 7. add_track + delete_track
    ctx = await getWriteContext(runtime, vprPath);
    await handleCommand(runtime, {
      action: "add_track",
      contextId: ctx,
      args: { projectPath: vprPath, trackName: "Extra Track", voice: "BLPN54Z9CDYTPLCB" },
    });
    arc = await readVprArchive(vprPath);
    expect(arc.sequence.tracks).toHaveLength(3);

    ctx = await getWriteContext(runtime, vprPath);
    await handleCommand(runtime, {
      action: "delete_track",
      contextId: ctx,
      args: { projectPath: vprPath, trackIndex: 2 },
    });
    arc = await readVprArchive(vprPath);
    expect(arc.sequence.tracks).toHaveLength(2);

    // 8. score_audio_align 跨多 Part 全轨自动对齐验证（120 BPM => 1 beat = 0.5s, bar 2 = 2.0s）
    const dryWavPath = path.join(dir, "dry_multipart.wav");
    await fs.writeFile(
      dryWavPath,
      buildMultiNoteDryWav(
        [
          { startSec: 0.0, endSec: 0.45, midi: 62 },
          { startSec: 0.5, endSec: 0.95, midi: 66 },
          { startSec: 2.0, endSec: 2.45, midi: 69 },
          { startSec: 2.5, endSec: 2.95, midi: 74 },
        ],
        3.5,
      ),
    );
    const alignRes = await handleReview(runtime, {
      operation: "score_audio_align",
      args: { projectPath: vprPath, wavPath: dryWavPath, trackIndex: 0 },
    });
    const alignment = (unwrapOk(alignRes) as { alignment: { partIndex: string | number; partsAnalyzed: number[]; summary: { totalNotes: number; matchedNotes: number; missingNotes: number }; notes: Array<{ partIndex?: number; partName?: string }> } }).alignment;
    expect(alignment.partIndex).toBe("all");
    expect(alignment.partsAnalyzed).toEqual([0, 1]);
    expect(alignment.summary.totalNotes).toBe(4);
    expect(alignment.summary.matchedNotes).toBe(4);
    expect(alignment.summary.missingNotes).toBe(0);
    expect(alignment.notes[2]!.partIndex).toBe(1);
    expect(alignment.notes[2]!.partName).toBe("chorus");

    // 9. 验证所有新增 action 均已在 v6_describe 注册
    for (const act of [
      "add_audio_track",
      "remove_audio_track",
      "set_track_mix",
      "add_track",
      "delete_track",
      "create_part",
      "rename_part",
      "split_part",
      "delete_part",
      "set_style",
      "transpose",
    ]) {
      const desc = handleDescribe(act);
      expect(desc.ok).toBe(true);
    }
  });
});
