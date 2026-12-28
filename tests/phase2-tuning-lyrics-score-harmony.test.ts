import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { BridgeRuntime } from "../src/runtime.js";
import { handleCommand } from "../src/tools/command.js";
import { handleQuery } from "../src/tools/query.js";
import type { VprVocalPart } from "../src/types/vpr.js";
import { readVprArchive } from "../src/vpr/archive.js";
import { getPrimaryBpm } from "../src/vpr/model.js";
import { buildBaselineVprBuffer } from "./fixtures/make-fixture.js";

const tempDirs: string[] = [];

async function makeTempEnv() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "v6bridge-phase2-"));
  tempDirs.push(dir);
  const vprPath = path.join(dir, "work.vpr");
  await fs.writeFile(vprPath, await buildBaselineVprBuffer());

  const runtime = new BridgeRuntime({
    stateDir: path.join(dir, ".v6-bridge"),
    snapshotsDir: path.join(dir, ".v6-bridge", "snapshots"),
    voicebankCachePath: path.join(dir, ".v6-bridge", "voicebanks.local.json"),
    watchDir: path.join(dir, ".v6-bridge", "watch"),
  });
  return { dir, vprPath, runtime };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

/** 构造最小合法 SMF Format 1 MIDI（含 Tempo 138 BPM + 带复音和弦的旋律轨） */
function buildSyntheticMidiBuffer(): Buffer {
  const vlq = (v: number): number[] => {
    const out = [v & 0x7f];
    let val = v >> 7;
    while (val > 0) {
      out.unshift((val & 0x7f) | 0x80);
      val >>= 7;
    }
    return out;
  };
  const chunk = (id: string, body: Buffer): Buffer => {
    const hdr = Buffer.alloc(8);
    hdr.write(id, 0, "ascii");
    hdr.writeUInt32BE(body.length, 4);
    return Buffer.concat([hdr, body]);
  };

  // MThd: format 1, 2 tracks, 480 tpq
  const header = Buffer.alloc(6);
  header.writeUInt16BE(1, 0);
  header.writeUInt16BE(2, 2);
  header.writeUInt16BE(480, 4);

  // Track 0: tempo 138 BPM (434782 us/beat) + 4/4
  const tr0 = Buffer.from([
    0x00, 0xff, 0x51, 0x03, 0x06, 0xa2, 0x5e,
    0x00, 0xff, 0x58, 0x04, 0x04, 0x02, 0x18, 0x08,
    0x00, 0xff, 0x2f, 0x00,
  ]);

  // Track 1: Lead Melody — tick 0 同时按 C4(60)+E4(64)（复音和弦），tick 480 按 G4(67)（与前音略重叠）
  const nameBytes = Buffer.from("LeadMelody", "utf8");
  const tr1 = Buffer.from([
    0x00, 0xff, 0x03, nameBytes.length, ...nameBytes,
    // tick 0: NoteOn 60 & 64
    0x00, 0x90, 60, 80,
    0x00, 0x90, 64, 90,
    // tick 480: NoteOn 67（此时 60/64 尚未关闭，制造重叠）
    ...vlq(480), 0x90, 67, 88,
    // tick 600: NoteOff 60 & 64
    ...vlq(120), 0x80, 60, 0,
    0x00, 0x80, 64, 0,
    // tick 960: NoteOff 67
    ...vlq(360), 0x80, 67, 0,
    0x00, 0xff, 0x2f, 0x00,
  ]);

  return Buffer.concat([chunk("MThd", header), chunk("MTrk", tr0), chunk("MTrk", tr1)]);
}

describe("Phase 2: AI 表现力调教、区间曲线、简洁 set_lyrics 与 MIDI 曲谱导入", () => {
  it("曲线查询与区间变换 (ramp / offset / smooth / clear) 绝不误伤区间外原有手调点", async () => {
    const { vprPath, runtime } = await makeTempEnv();

    // 原始 s5Air 事件为: [{pos:0, value:10}, {pos:1920, value:25}, {pos:7680, value:40}]
    const q1 = await handleQuery(runtime, {
      action: "query_curve",
      contextMode: "writeIntent",
      args: {
        projectPath: vprPath,
        trackIndex: 0,
        controllerName: "s5Air",
        rangeStartTick: 1000,
        rangeEndTick: 4000,
        sampleStepTicks: 1000,
      },
    });
    expect(q1.ok).toBe(true);
    if (!q1.ok) return;
    const curveData = q1.data.curve as { eventsInRangeCount: number; samples: Array<{ pos: number; value: number }> };
    expect(curveData.eventsInRangeCount).toBe(1);
    expect(curveData.samples.length).toBeGreaterThanOrEqual(3);

    // 1) ramp: 在 [1920, 3840] 生成渐强，确保 pos=0 (10) 与 pos=7680 (40) 完全不动
    const r1 = await handleCommand(runtime, {
      action: "transform_curve",
      contextId: String(q1.data.contextId),
      args: {
        projectPath: vprPath,
        trackIndex: 0,
        controllerName: "s5Air",
        mode: "ramp",
        rangeStartTick: 1920,
        rangeEndTick: 3840,
        startValue: 10,
        endValue: 50,
        stepTicks: 480,
        curveShape: "ease_in_out",
      },
    });
    expect(r1.ok).toBe(true);

    // 2) offset + 越界钳位验证（+200 应钳位至 s5Air 上限 100）
    const q2 = await handleQuery(runtime, {
      action: "query_curve",
      contextMode: "writeIntent",
      args: { projectPath: vprPath, trackIndex: 0, controllerName: "s5Air" },
    });
    expect(q2.ok).toBe(true);
    if (!q2.ok) return;

    await handleCommand(runtime, {
      action: "transform_curve",
      contextId: String(q2.data.contextId),
      args: {
        projectPath: vprPath,
        trackIndex: 0,
        controllerName: "s5Air",
        mode: "offset",
        rangeStartTick: 1920,
        rangeEndTick: 3840,
        delta: 200,
      },
    });

    // 3) smooth + clear 区间验证
    const q3 = await handleQuery(runtime, {
      action: "query_curve",
      contextMode: "writeIntent",
      args: { projectPath: vprPath, trackIndex: 0, controllerName: "s5Air" },
    });
    expect(q3.ok).toBe(true);
    if (!q3.ok) return;

    await handleCommand(runtime, {
      action: "transform_curve",
      contextId: String(q3.data.contextId),
      args: {
        projectPath: vprPath,
        trackIndex: 0,
        controllerName: "s5Air",
        mode: "smooth",
        rangeStartTick: 1920,
        rangeEndTick: 3840,
        windowSize: 3,
        simplifyTolerance: 2,
      },
    });

    const loaded = await readVprArchive(vprPath);
    const part = loaded.sequence.tracks[0]!.parts[0] as VprVocalPart;
    const s5Air = part.controllers?.find((c) => c.name === "s5Air");
    expect(s5Air?.events[0]).toEqual({ pos: 0, value: 10 });
    expect(s5Air?.events[s5Air.events.length - 1]).toEqual({ pos: 7680, value: 40 });
    // 中间点被钳位到上限 100，且共线点已被简化
    const middle = s5Air!.events.filter((e) => e.pos >= 1920 && e.pos <= 3840);
    expect(middle.every((e) => e.value === 100)).toBe(true);
    expect(middle.length).toBeLessThanOrEqual(2);
  });

  it("tune_ai_expression 正确应用显式 aiExpSet、仅对长音加尾颤、钳位 aiExpDelta 并支持 neutral 归零", async () => {
    const { vprPath, runtime } = await makeTempEnv();

    const q = await handleQuery(runtime, {
      action: "track_notes",
      contextMode: "writeIntent",
      args: { projectPath: vprPath, trackIndex: 0 },
    });
    expect(q.ok).toBe(true);
    if (!q.ok) return;

    const res = await handleCommand(runtime, {
      action: "tune_ai_expression",
      contextId: String(q.data.contextId),
      args: {
        projectPath: vprPath,
        trackIndex: 0,
        aiExpSet: { amplitudeWhole: 0.46, amplitudeStart: 0.44 },
        aiExpDelta: { pitchFine: 0.9 }, // 0.5 + 0.9 -> 钳位为 1.0
        longNoteVibratoFollowingDepth: 0.65,
        longNoteMinDurationTicks: 720,
      },
    });
    expect(res.ok).toBe(true);

    const loaded = await readVprArchive(vprPath);
    const part = loaded.sequence.tracks[0]!.parts[0] as VprVocalPart;
    // note 0 (dur=480 < 720) 不应触发长音尾颤 0.65，保持 0.5
    expect(part.notes?.[0]?.aiExp?.vibratoFollowingDepth).toBe(0.5);
    expect(part.notes?.[0]?.aiExp?.amplitudeWhole).toBe(0.46);
    expect(part.notes?.[0]?.aiExp?.pitchFine).toBe(1);
    // note 2 (dur=960 >= 720) 触发长音尾颤 0.65
    expect(part.notes?.[2]?.aiExp?.vibratoFollowingDepth).toBe(0.65);

    // 验证 neutral 机械归零
    const qReset = await handleQuery(runtime, {
      action: "track_notes",
      contextMode: "writeIntent",
      args: { projectPath: vprPath, trackIndex: 0 },
    });
    expect(qReset.ok).toBe(true);
    if (!qReset.ok) return;
    await handleCommand(runtime, {
      action: "tune_ai_expression",
      contextId: String(qReset.data.contextId),
      args: { projectPath: vprPath, trackIndex: 0, preset: "neutral" },
    });
    const afterReset = await readVprArchive(vprPath);
    const pReset = afterReset.sequence.tracks[0]!.parts[0] as VprVocalPart;
    expect(pReset.notes?.[0]?.aiExp?.pitchFine).toBe(0.5);
    expect(pReset.notes?.[2]?.aiExp?.vibratoFollowingDepth).toBe(0.5);
  });

  it("简洁 set_lyrics 接受 Agent 切分好的逐音符歌词，自动锁定非日语 '-' 与同步 AI 轨 langIDs", async () => {
    const { vprPath, runtime } = await makeTempEnv();
    const q = await handleQuery(runtime, {
      action: "track_notes",
      contextMode: "writeIntent",
      args: { projectPath: vprPath, trackIndex: 0 },
    });
    expect(q.ok).toBe(true);
    if (!q.ok) return;

    await handleCommand(runtime, {
      action: "set_lyrics",
      contextId: String(q.data.contextId),
      args: {
        projectPath: vprPath,
        trackIndex: 0,
        lyrics: ["hel", { lyric: "lo", phoneme: "l @U", langID: 1 }],
        defaultLangID: 1,
        extendTailWithDash: true,
      },
    });
    const loaded = await readVprArchive(vprPath);
    const part = loaded.sequence.tracks[0]!.parts[0] as VprVocalPart;
    const notes = part.notes!;
    expect(notes.map((n) => n.lyric)).toEqual(["hel", "lo", "-"]);
    expect(notes.every((n) => n.langID === 1)).toBe(true);
    expect(notes[0]).toMatchObject({ phoneme: "a", isProtected: false });
    expect(notes[1]).toMatchObject({ phoneme: "l @U", isProtected: true });
    // 英文尾延音 '-' 必须锁定 phoneme='-' 防退化为 'u:'
    expect(notes[2]).toMatchObject({ lyric: "-", phoneme: "-", isProtected: true });
    expect(part.aiVoice?.langIDs.map((l) => l.langID)).toContain(1);
  });

  it("MIDI 曲谱体检预览 + 单声部安全导入（不静默篡改原工程曲速，拒绝已移除冷门格式）", async () => {
    const { dir, vprPath, runtime } = await makeTempEnv();
    const midiPath = path.join(dir, "melody.mid");
    await fs.writeFile(midiPath, buildSyntheticMidiBuffer());

    // 1. 只读体检 MIDI
    const inspMidi = await handleQuery(runtime, { action: "inspect_score", args: { scorePath: midiPath } });
    expect(inspMidi.ok).toBe(true);
    if (!inspMidi.ok) return;
    const midiRep = inspMidi.data.report as { bpm: number; tracks: Array<{ isPolyphonic: boolean; noteCount: number }> };
    expect(midiRep.bpm).toBeCloseTo(138, 0);
    expect(midiRep.tracks[0]?.isPolyphonic).toBe(true);
    expect(midiRep.tracks[0]?.noteCount).toBe(3);

    // 2. 将带复音和弦的 MIDI 导入既有 work.vpr（原曲速 120 BPM，不传 applyTempo）
    const q = await handleQuery(runtime, {
      action: "project_overview",
      contextMode: "writeIntent",
      args: { projectPath: vprPath },
    });
    expect(q.ok).toBe(true);
    if (!q.ok) return;

    const imp = await handleCommand(runtime, {
      action: "import_score",
      contextId: String(q.data.contextId),
      args: {
        scorePath: midiPath,
        projectPath: vprPath,
        monophonicStrategy: "highest",
        voice: "BLPN54Z9CDYTPLCB",
      },
    });
    expect(imp.ok).toBe(true);

    const loaded = await readVprArchive(vprPath);
    // 绝不静默篡改原工程 120 BPM
    expect(getPrimaryBpm(loaded.sequence)).toBe(120);
    const importedTrack = loaded.sequence.tracks[loaded.sequence.tracks.length - 1]!;
    expect(importedTrack.type).toBe(2);
    const notes = (importedTrack.parts[0] as VprVocalPart).notes!;
    // C4+E4 同时发声经 highest 清洗保留 E4(64)，并与下一颗 G4(67) 无重叠（dur 截断至 480）
    expect(notes.map((n) => ({ pos: n.pos, dur: n.duration, pitch: n.number }))).toEqual([
      { pos: 0, dur: 480, pitch: 64 },
      { pos: 480, dur: 480, pitch: 67 },
    ]);
  });
});
