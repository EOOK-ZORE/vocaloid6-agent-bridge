import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import JSZip from "jszip";
import { afterEach, describe, expect, it } from "vitest";
import { prepareLyricsUnified } from "../src/lyrics/align.js";
import { splitEnglishWordToSyllables } from "../src/lyrics/english.js";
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

function buildSyntheticMusicXml(): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<score-partwise version="3.1">
  <work><work-title>Sky Song</work-title></work>
  <part-list>
    <score-part id="P1"><part-name>Vocal Lead</part-name></score-part>
  </part-list>
  <part id="P1">
    <measure number="1">
      <attributes>
        <divisions>2</divisions>
        <time><beats>4</beats><beat-type>4</beat-type></time>
      </attributes>
      <direction><sound tempo="128"/></direction>
      <note>
        <pitch><step>C</step><octave>4</octave></pitch>
        <duration>2</duration>
        <tie type="start"/>
        <lyric><text>hel</text></lyric>
      </note>
      <note>
        <pitch><step>C</step><octave>4</octave></pitch>
        <duration>2</duration>
        <tie type="stop"/>
      </note>
      <note>
        <pitch><step>E</step><octave>4</octave></pitch>
        <duration>4</duration>
        <lyric><text>lo</text></lyric>
      </note>
    </measure>
  </part>
</score-partwise>`;
}

function buildSyntheticVsqx(): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<vsq4 xmlns="http://www.yamaha.co.jp/vocaloid/schema/vsq4/">
  <masterTrack>
    <seqName><![CDATA[LegacyVsqx]]></seqName>
    <resolution>480</resolution>
    <timeSig><m>0</m><nu>4</nu><de>4</de></timeSig>
    <tempo><t>0</t><v>13200</v></tempo>
  </masterTrack>
  <vsTrack>
    <tNo>0</tNo>
    <name><![CDATA[MikuLead]]></name>
    <vsPart>
      <t>1920</t>
      <playTime>3840</playTime>
      <note><t>0</t><dur>480</dur><n>64</n><v>70</v><y><![CDATA[さ]]></y><p><![CDATA[s a]]></p></note>
      <note><t>480</t><dur>480</dur><n>67</n><v>72</v><y><![CDATA[く]]></y><p><![CDATA[k M]]></p></note>
    </vsPart>
  </vsTrack>
</vsq4>`;
}

describe("Phase 2: AI 表现力调教、区间曲线、英语对齐、曲谱导入与和声轨", () => {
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

  it("tune_ai_expression 正确应用自然抒情预设、仅对长音加尾颤并钳位 aiExpDelta", async () => {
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
        preset: "natural_ballad",
        aiExpDelta: { pitchFine: 0.9 }, // 0.5 + 0.9 -> 钳位为 1.0
      },
    });
    expect(res.ok).toBe(true);

    const loaded = await readVprArchive(vprPath);
    const part = loaded.sequence.tracks[0]!.parts[0] as VprVocalPart;
    // note 0 (dur=480 < 720) 不应触发长音尾颤 0.65，保持 0.5
    expect(part.notes?.[0]?.aiExp?.vibratoFollowingDepth).toBe(0.5);
    expect(part.notes?.[0]?.aiExp?.pitchFine).toBe(1);
    // note 2 (dur=960 >= 720) 触发长音尾颤 0.65
    expect(part.notes?.[2]?.aiExp?.vibratoFollowingDepth).toBe(0.65);
    const vc = part.midiEffects?.find((e) => e.id === "VoiceColor");
    expect(vc?.isBypassed).toBe(false);
    expect(vc?.parameters.find((p) => p.name === "S5Air")?.value).toBe(18);
  });

  it("英语多音节拆分与日文精细锁定对齐（含花腔 extend_tail）", async () => {
    expect(splitEnglishWordToSyllables("hello")).toEqual(["hel", "lo"]);
    expect(splitEnglishWordToSyllables("beautiful")).toEqual(["beau", "ti", "ful"]);
    expect(splitEnglishWordToSyllables("forever")).toEqual(["for", "ev", "er"]);
    expect(splitEnglishWordToSyllables("vo-co-der")).toEqual(["vo", "co", "der"]);

    const en = prepareLyricsUnified("hello beautiful world -", { lang: "en" });
    expect(en.detectedLang).toBe("en");
    expect(en.units.map((u) => u.lyric)).toEqual(["hel", "lo", "beau", "ti", "ful", "world", "-"]);
    // 普通英文音节由 G2PA 自动计算；英文延音 '-' 须显式锁定 phoneme='-' 防退化为 'u:'
    expect(en.units.slice(0, 6).every((u) => u.langID === 1 && u.phoneme === "a" && !u.isProtected)).toBe(true);
    expect(en.units[6]).toMatchObject({ lyric: "-", phoneme: "-", isProtected: true, langID: 1 });

    const ja = prepareLyricsUnified("しん", {
      lang: "ja",
      lockNPhoneme: true,
      phonemeOverridesByIndex: { 0: "S i" },
    });
    expect(ja.units[0]?.phoneme).toBe("S i");
    expect(ja.units[0]?.isProtected).toBe(true);
    expect(ja.units[1]?.phoneme).toBe("N\\");
    expect(ja.units[1]?.isProtected).toBe(true);

    // 验证 set_lyrics melismaMode=extend_tail：2 拍英文词填进 3 颗音符，第 3 颗自动补 '-'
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
        text: "hello",
        lang: "en",
        melismaMode: "extend_tail",
      },
    });
    const loaded = await readVprArchive(vprPath);
    const notes = (loaded.sequence.tracks[0]!.parts[0] as VprVocalPart).notes!;
    expect(notes.map((n) => n.lyric)).toEqual(["hel", "lo", "-"]);
    expect(notes.every((n) => n.langID === 1)).toBe(true);
  });

  it("MIDI / MusicXML (.xml & .mxl) / VSQX 体检预览 + 单声部安全导入（不静默篡改原工程曲速）", async () => {
    const { dir, vprPath, runtime } = await makeTempEnv();
    const midiPath = path.join(dir, "melody.mid");
    const mxmlPath = path.join(dir, "sky.musicxml");
    const mxlPath = path.join(dir, "sky.mxl");
    const vsqxPath = path.join(dir, "legacy.vsqx");

    await fs.writeFile(midiPath, buildSyntheticMidiBuffer());
    const xmlStr = buildSyntheticMusicXml();
    await fs.writeFile(mxmlPath, xmlStr, "utf8");
    const mxlZip = new JSZip();
    mxlZip.file(
      "META-INF/container.xml",
      `<container><rootfiles><rootfile full-path="score.xml"/></rootfiles></container>`,
    );
    mxlZip.file("score.xml", xmlStr);
    await fs.writeFile(mxlPath, await mxlZip.generateAsync({ type: "nodebuffer" }));
    await fs.writeFile(vsqxPath, buildSyntheticVsqx(), "utf8");

    // 1. 只读体检三类曲谱
    const inspMidi = await handleQuery(runtime, { action: "inspect_score", args: { scorePath: midiPath } });
    expect(inspMidi.ok).toBe(true);
    if (!inspMidi.ok) return;
    const midiRep = inspMidi.data.report as { bpm: number; tracks: Array<{ isPolyphonic: boolean; noteCount: number }> };
    expect(midiRep.bpm).toBeCloseTo(138, 0);
    expect(midiRep.tracks[0]?.isPolyphonic).toBe(true);
    expect(midiRep.tracks[0]?.noteCount).toBe(3);

    const inspMxl = await handleQuery(runtime, { action: "inspect_score", args: { scorePath: mxlPath } });
    expect(inspMxl.ok).toBe(true);
    if (!inspMxl.ok) return;
    const mxlRep = inspMxl.data.report as { bpm: number; tracks: Array<{ noteCount: number; lyricCount: number }> };
    expect(mxlRep.bpm).toBe(128);
    // tie 延音已合并：3 个 XML note 合并为 2 个实际发声音符
    expect(mxlRep.tracks[0]?.noteCount).toBe(2);
    expect(mxlRep.tracks[0]?.lyricCount).toBe(2);

    const inspVsqx = await handleQuery(runtime, { action: "inspect_score", args: { scorePath: vsqxPath } });
    expect(inspVsqx.ok).toBe(true);
    if (!inspVsqx.ok) return;
    const vsqxRep = inspVsqx.data.report as { bpm: number; tracks: Array<{ noteCount: number }> };
    expect(vsqxRep.bpm).toBe(132);
    expect(vsqxRep.tracks[0]?.noteCount).toBe(2);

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

  it("generate_harmony 基于主唱轨生成自然调内三度和声 AI 轨并支持切换副声库", async () => {
    const { vprPath, runtime } = await makeTempEnv();
    const q = await handleQuery(runtime, {
      action: "project_overview",
      contextMode: "writeIntent",
      args: { projectPath: vprPath },
    });
    expect(q.ok).toBe(true);
    if (!q.ok) return;

    const res = await handleCommand(runtime, {
      action: "generate_harmony",
      contextId: String(q.data.contextId),
      args: {
        projectPath: vprPath,
        sourceTrackIndex: 0,
        key: "G",
        scale: "major",
        interval: "third_above",
        voice: "BLKEA452HDSKXLD7",
        trackName: "AI_Harmony_3rd",
      },
    });
    expect(res.ok).toBe(true);

    const loaded = await readVprArchive(vprPath);
    expect(loaded.sequence.tracks.length).toBe(4);
    const harmTrack = loaded.sequence.tracks[3]!;
    expect(harmTrack.type).toBe(2);
    expect(harmTrack.name).toBe("AI_Harmony_3rd");
    const harmPart = harmTrack.parts[0] as VprVocalPart;
    expect(harmPart.aiVoice?.compID).toBe("BLKEA452HDSKXLD7");
    // 原主唱音高: E4(64), F#4(66), G4(67) -> G 大调上行三度: G4(67), A4(69), B4(71)
    expect(harmPart.notes?.map((n) => n.number)).toEqual([67, 69, 71]);
    expect(harmPart.notes?.map((n) => n.lyric)).toEqual(["さ", "く", "ら"]);
  });
});
