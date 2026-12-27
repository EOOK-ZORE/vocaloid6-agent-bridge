import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ScoreAudioAlignmentReport } from "../src/review/score-audio-align.js";
import { BridgeRuntime } from "../src/runtime.js";
import { handleCommand } from "../src/tools/command.js";
import { handleQuery } from "../src/tools/query.js";
import { handleReview } from "../src/tools/review.js";
import type { VprVocalPart } from "../src/types/vpr.js";
import { readVprArchive, writeVprArchiveAtomic } from "../src/vpr/archive.js";
import { buildVprNote, createVprSequence } from "../src/vpr/builder.js";

const tempDirs: string[] = [];

async function makeTempEnv() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "v6bridge-phase4-"));
  tempDirs.push(dir);
  const watchDir = path.join(dir, ".v6-bridge", "watch");
  await fs.mkdir(watchDir, { recursive: true });
  const runtime = new BridgeRuntime({
    stateDir: path.join(dir, ".v6-bridge"),
    snapshotsDir: path.join(dir, ".v6-bridge", "snapshots"),
    voicebankCachePath: path.join(dir, ".v6-bridge", "voicebanks.local.json"),
    watchDir,
  });
  return { dir, watchDir, runtime };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function buildMonoWav(samples: Float64Array, sampleRate = 44100): Buffer {
  const dataSize = samples.length * 2;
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
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]!));
    buf.writeInt16LE(Math.round(s * 32767), 44 + i * 2);
  }
  return buf;
}

/** 合成类人声谐波音符（支持注入固定音分偏移、时间偏移与自然颤音） */
function renderHarmonicTone(
  buf: Float64Array,
  sampleRate: number,
  startSec: number,
  durSec: number,
  midiPitch: number,
  options?: { centsOffset?: number; vibratoCents?: number; vibratoHz?: number },
): void {
  const baseHz = 440 * Math.pow(2, (midiPitch - 69 + (options?.centsOffset ?? 0) / 100) / 12);
  const startIdx = Math.max(0, Math.round(startSec * sampleRate));
  const len = Math.max(0, Math.round(durSec * sampleRate));
  const fadeSamples = Math.min(Math.round(sampleRate * 0.015), Math.floor(len / 4));
  let phase = 0;

  for (let i = 0; i < len && startIdx + i < buf.length; i++) {
    const t = i / sampleRate;
    const vibRatio = options?.vibratoCents
      ? Math.pow(2, (options.vibratoCents * Math.sin(2 * Math.PI * (options.vibratoHz ?? 5.5) * t)) / 1200)
      : 1;
    const instHz = baseHz * vibRatio;
    phase += (2 * Math.PI * instHz) / sampleRate;

    let env = 1;
    if (i < fadeSamples) env = i / Math.max(1, fadeSamples);
    else if (i > len - fadeSamples) env = (len - i) / Math.max(1, fadeSamples);

    // 基频 + 2 次/3 次谐波模拟纯干声频谱
    const sig = 0.55 * Math.sin(phase) + 0.2 * Math.sin(2 * phase) + 0.08 * Math.sin(3 * phase);
    buf[startIdx + i] = buf[startIdx + i]! + env * sig * 0.6;
  }
}

describe("Phase 4: 乐谱-音频深度对齐分析 (F0/时值/漏唱) 与跨引擎 MIDI 双向流转", () => {
  it("针对人为注入的 -50 cent 跑调、+45 cent 偏高、+120 ms 拖拍、漏唱与自然颤音样本精准检出", async () => {
    const { dir, watchDir, runtime } = await makeTempEnv();
    const vprPath = path.join(dir, "align_bench.vpr");
    const wavPath = path.join(watchDir, "align_bench_dry.wav");

    // 120 BPM => 1 秒 = 960 ticks；每颗音符 0.7 秒 (672 ticks)，间隔 0.3 秒，共 6 颗音符
    const spec = [
      { lyric: "あ", midi: 69, startSec: 1.0, durSec: 0.7 }, // 0: 精准 (0 cent, 0 ms)
      { lyric: "い", midi: 72, startSec: 2.0, durSec: 0.7 }, // 1: 注入 -50 cent (flat)
      { lyric: "う", midi: 74, startSec: 3.0, durSec: 0.7 }, // 2: 注入 +45 cent (sharp)
      { lyric: "え", midi: 76, startSec: 4.0, durSec: 0.7 }, // 3: 注入 +120 ms 拖拍 (dragged)
      { lyric: "お", midi: 79, startSec: 5.0, durSec: 0.7 }, // 4: 静音漏唱 (missing)
      { lyric: "ら", midi: 67, startSec: 6.0, durSec: 0.7 }, // 5: 中心准确但含 ±35 cent 自然颤音（不应误报跑调）
    ];

    const notes = spec.map((s) =>
      buildVprNote({
        pos: Math.round(s.startSec * 960),
        duration: Math.round(s.durSec * 960),
        number: s.midi,
        lyric: s.lyric,
        phoneme: "a",
        isProtected: false,
      }),
    );

    const seq = createVprSequence({
      title: "AlignBench",
      bpm: 120,
      voiceCompID: "BLPN54Z9CDYTPLCB",
      voiceName: "AI_NurseRobot_TypeT",
      notes,
    });
    await writeVprArchiveAtomic(vprPath, seq);

    // 合成 7.5 秒干声 WAV
    const sr = 44100;
    const mono = new Float64Array(Math.round(sr * 7.5));
    renderHarmonicTone(mono, sr, 1.0, 0.7, 69, { centsOffset: 0 });
    renderHarmonicTone(mono, sr, 2.0, 0.7, 72, { centsOffset: -50 });
    renderHarmonicTone(mono, sr, 3.0, 0.7, 74, { centsOffset: +45 });
    renderHarmonicTone(mono, sr, 4.12, 0.7, 76, { centsOffset: 0 }); // +120 ms 拖拍
    // Note 4 (5.0s) 故意不渲染 -> 漏唱
    renderHarmonicTone(mono, sr, 6.0, 0.7, 67, { centsOffset: 0, vibratoCents: 35, vibratoHz: 5.5 });
    await fs.writeFile(wavPath, buildMonoWav(mono, sr));

    const res = await handleReview(runtime, {
      operation: "score_audio_align",
      args: { projectPath: vprPath, wavPath, trackIndex: 0 },
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    const report = res.data.alignment as ScoreAudioAlignmentReport;
    expect(report.summary.totalNotes).toBe(6);
    expect(report.summary.missingNotes).toBe(1);
    expect(report.summary.flatNotes).toBe(1);
    expect(report.summary.sharpNotes).toBe(1);
    expect(report.summary.draggedNotes).toBe(1);

    // 逐音符精度验证
    const [n0, n1, n2, n3, n4, n5] = report.notes;
    expect(n0!.flags).toEqual(["ok"]);
    expect(Math.abs(n0!.pitchDeviationCents!)).toBeLessThan(5);
    expect(Math.abs(n0!.onsetDeviationMs!)).toBeLessThan(15);

    expect(n1!.flags).toContain("flat");
    expect(n1!.pitchDeviationCents!).toBeGreaterThan(-56);
    expect(n1!.pitchDeviationCents!).toBeLessThan(-44);

    expect(n2!.flags).toContain("sharp");
    expect(n2!.pitchDeviationCents!).toBeGreaterThan(39);
    expect(n2!.pitchDeviationCents!).toBeLessThan(51);

    expect(n3!.flags).toContain("dragged");
    expect(n3!.onsetDeviationMs!).toBeGreaterThan(100);
    expect(n3!.onsetDeviationMs!).toBeLessThan(140);

    expect(n4!.flags).toEqual(["missing"]);

    // 含自然颤音的中心准确音符不应误判为 sharp/flat
    expect(n5!.flags).not.toContain("sharp");
    expect(n5!.flags).not.toContain("flat");
    expect(Math.abs(n5!.pitchDeviationCents!)).toBeLessThan(10);
    expect(n5!.flags).toContain("vibrato_wide");
  });

  it("跨引擎曲谱双向流转：.vpr → export_score (.mid) → inspect_score → import_score (.vpr)", async () => {
    const { dir, runtime } = await makeTempEnv();
    const srcVpr = path.join(dir, "v6_origin.vpr");
    const midPath = path.join(dir, "transfer_to_synthv.mid");
    const reimportVpr = path.join(dir, "back_to_v6.vpr");

    const draft = await handleCommand(runtime, {
      action: "compose_draft",
      args: {
        projectPath: srcVpr,
        lyrics: "さくらさいた",
        tempo: 124,
        key: "D",
        voice: "BLPN54Z9CDYTPLCB",
      },
    });
    expect(draft.ok).toBe(true);

    // 1. 导出标准 MIDI（供 SynthV / synthv-agent-bridge 导入）
    const exp = await handleCommand(runtime, {
      action: "export_score",
      args: { projectPath: srcVpr, outPath: midPath, includeLyrics: true },
    });
    expect(exp.ok).toBe(true);
    if (!exp.ok) return;
    expect(exp.data.exportedTrackCount).toBe(1);
    expect(exp.data.exportedNoteCount).toBe(6);

    // 2. 体检导出的 MIDI
    const insp = await handleQuery(runtime, {
      action: "inspect_score",
      args: { scorePath: midPath },
    });
    expect(insp.ok).toBe(true);
    if (!insp.ok) return;
    const inspRep = insp.data.report as { bpm: number; tracks: Array<{ noteCount: number; lyricCount: number }> };
    expect(inspRep.bpm).toBeCloseTo(124, 0);
    expect(inspRep.tracks[0]?.noteCount).toBe(6);
    expect(inspRep.tracks[0]?.lyricCount).toBe(6);

    // 3. 重新导入为新的 V6 AI 工程（切换为 asa 声库）
    const imp = await handleCommand(runtime, {
      action: "import_score",
      args: {
        scorePath: midPath,
        projectPath: reimportVpr,
        createNew: true,
        voice: "BLKEA452HDSKXLD7",
      },
    });
    expect(imp.ok).toBe(true);

    const srcLoaded = await readVprArchive(srcVpr);
    const dstLoaded = await readVprArchive(reimportVpr);
    const srcNotes = (srcLoaded.sequence.tracks[0]!.parts[0] as VprVocalPart).notes!;
    const dstNotes = (dstLoaded.sequence.tracks[0]!.parts[0] as VprVocalPart).notes!;

    expect(dstNotes.map((n) => ({ pos: n.pos, dur: n.duration, pitch: n.number, lyric: n.lyric }))).toEqual(
      srcNotes.map((n) => ({ pos: n.pos, dur: n.duration, pitch: n.number, lyric: n.lyric })),
    );
  });
});
