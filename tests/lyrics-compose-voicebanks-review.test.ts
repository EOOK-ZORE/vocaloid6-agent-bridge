import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { composeStructuredDraft } from "../src/compose/generator.js";
import { prepareJapaneseLyrics } from "../src/lyrics/japanese.js";
import { analyzeWavBasic, runStaticPreflight } from "../src/review/preflight.js";
import { BridgeRuntime } from "../src/runtime.js";
import { handleCommand } from "../src/tools/command.js";
import {
  discoverVoicebanks,
  importVoicebanksFromTemplateVpr,
  parseWindowsVoiceRegistryOutput,
  resolveVoicebank,
} from "../src/voicebanks/registry.js";
import type { VprVocalPart } from "../src/types/vpr.js";
import { readVprArchive } from "../src/vpr/archive.js";
import { buildBaselineVprBuffer, createSanitizedBaselineSequence } from "./fixtures/make-fixture.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "v6bridge-modules-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

/** 构造标准 16-bit PCM WAV 用于轻量音频质检单元测试 */
function buildSyntheticWav(samples: number[], sampleRate = 44100): Buffer {
  const dataSize = samples.length * 2;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write("WAVE", 8, "ascii");
  buf.write("fmt ", 12, "ascii");
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36, "ascii");
  buf.writeUInt32LE(dataSize, 40);
  for (let i = 0; i < samples.length; i++) {
    const clamped = Math.max(-1, Math.min(1, samples[i]!));
    buf.writeInt16LE(Math.round(clamped * 32767), 44 + i * 2);
  }
  return buf;
}

describe("日文预处理、轻量作曲、双通道声库与预检/音频质检", () => {
  it("日文预处理正确合并拗音、处理促音/长音、应用 readings 并对未转汉字告警", () => {
    const res = prepareJapaneseLyrics("桜しゃーっ夜", {
      readings: { 桜: "さくら" },
    });
    expect(res.units.map((u) => u.lyric)).toEqual(["さ", "く", "ら", "しゃ", "-", "っ", "夜"]);
    expect(res.units[3]?.phoneme).toBe("a");
    expect(res.units[3]?.isProtected).toBe(false);
    expect(res.units[5]?.phoneme).toBe("Sil");
    expect(res.units[5]?.isProtected).toBe(true);
    expect(res.unconvertedKanji).toEqual(["夜"]);
    expect(res.warnings.length).toBe(1);
  });

  it("纯 TS 轻量自动作曲生成合法音符并全量满足非空 phoneme 规则", () => {
    const draft = composeStructuredDraft({
      lyrics: "さくらさいたよるのかぜ",
      key: "Am",
      tempo: 118,
      structure: "ballad",
      emotion: "温柔",
      seed: 7,
    });
    expect(draft.scale).toBe("minor");
    expect(draft.emotion).toBe("gentle");
    expect(draft.notes.length).toBe(11);
    for (const n of draft.notes) {
      expect(n.phoneme.trim().length).toBeGreaterThan(0);
      expect(n.isProtected).toBe(false);
      expect(n.number).toBeGreaterThanOrEqual(48);
      expect(n.number).toBeLessThanOrEqual(84);
    }
  });

  it("双通道声库索引：解析 Windows 注册表文本 + 模板 .vpr 采集写入缓存", async () => {
    const sampleReg = [
      "HKEY_LOCAL_MACHINE\\SOFTWARE\\VOCALOID6\\Voice\\Components\\BLKEA452HDSKXLD7",
      "    Name    REG_SZ    VOCALOID asa",
      "    Path    REG_SZ    C:\\Program Files\\Common Files\\VOCALOID6\\Model\\asa for VOCALOID",
      "",
      "HKEY_LOCAL_MACHINE\\SOFTWARE\\VOCALOID6\\Voice\\Components\\BLPN54Z9CDYTPLCB",
      "    Name    REG_SZ    VOCALOID AI_NurseRobot_TypeT",
    ].join("\r\n");

    const parsed = parseWindowsVoiceRegistryOutput(sampleReg);
    expect(parsed).toHaveLength(2);
    expect(parsed[0]?.name).toBe("VOCALOID asa");
    expect(parsed[1]?.compID).toBe("BLPN54Z9CDYTPLCB");

    const dir = await makeTempDir();
    const tplPath = path.join(dir, "template.vpr");
    const cachePath = path.join(dir, "voicebanks.local.json");
    await fs.writeFile(tplPath, await buildBaselineVprBuffer());

    const imported = await importVoicebanksFromTemplateVpr(tplPath, cachePath);
    expect(imported.imported.length).toBe(2);

    const all = await discoverVoicebanks(cachePath, { includeUnindexedBuiltins: true });
    const resolved = resolveVoicebank(all, "NurseRobot");
    expect(resolved.compID).toBe("BLPN54Z9CDYTPLCB");
  });

  it("静态预检能检出重叠、短音符、音域越界、汉字退化与英文多音节词退化", () => {
    const seq = createSanitizedBaselineSequence();
    const part = seq.tracks[0]!.parts[0] as VprVocalPart;
    part.notes!.push(
      {
        // 与前一音符 (pos 2880..3840) 重叠 + 极短 + 超高音域 + 汉字未转
        lyric: "桜",
        phoneme: "a",
        langID: 0,
        isProtected: false,
        pos: 3000,
        duration: 40,
        number: 92,
        velocity: 64,
      },
      {
        // 英文多音节单音符
        lyric: "beautiful",
        phoneme: "a",
        langID: 1,
        isProtected: false,
        pos: 4800,
        duration: 480,
        number: 64,
        velocity: 64,
      },
    );

    const report = runStaticPreflight(seq);
    expect(report.passed).toBe(true); // 均非 phoneme_gate 致命错误
    const cats = new Set(report.issues.map((i) => i.category));
    expect(cats.has("note_overlap")).toBe(true);
    expect(cats.has("short_note")).toBe(true);
    expect(cats.has("pitch_range")).toBe(true);
    expect(cats.has("g2pa_kanji")).toBe(true);
    expect(cats.has("g2pa_english_polysyllable")).toBe(true);
  });

  it("轻量 WAV 客观质检准确计算时长、峰值 dBFS 与削波样本数", async () => {
    const dir = await makeTempDir();
    const wavPath = path.join(dir, "dry.wav");
    // 0.1 秒 4410 样本：前一半为 0.5 幅度正弦，后 10 样本满幅削波
    const samples = Array.from({ length: 4410 }, (_, i) =>
      i >= 4400 ? 1.0 : 0.5 * Math.sin((2 * Math.PI * 440 * i) / 44100),
    );
    await fs.writeFile(wavPath, buildSyntheticWav(samples, 44100));

    const qc = await analyzeWavBasic(wavPath);
    expect(qc.sampleRate).toBe(44100);
    expect(qc.channels).toBe(1);
    expect(qc.durationSec).toBeCloseTo(0.1, 2);
    expect(qc.clippingSamples).toBeGreaterThanOrEqual(10);
    expect(qc.warnings.some((w) => w.includes("削波"))).toBe(true);
  });

  it("compose_draft 端到端产出合法 AI 轨 .vpr 文件", async () => {
    const dir = await makeTempDir();
    const outPath = path.join(dir, "draft.vpr");
    const runtime = new BridgeRuntime({
      stateDir: path.join(dir, ".v6-bridge"),
      snapshotsDir: path.join(dir, ".v6-bridge", "snapshots"),
      voicebankCachePath: path.join(dir, ".v6-bridge", "voicebanks.local.json"),
      watchDir: path.join(dir, ".v6-bridge", "watch"),
    });

    const res = await handleCommand(runtime, {
      action: "compose_draft",
      args: {
        projectPath: outPath,
        lyrics: "さくらさいた",
        voice: "BLPN54Z9CDYTPLCB",
        emotion: "happy",
        structure: "simple",
      },
    });
    expect(res.ok).toBe(true);
    const loaded = await readVprArchive(outPath);
    expect(loaded.sequence.tracks[0]?.type).toBe(2);
    const part = loaded.sequence.tracks[0]!.parts[0] as VprVocalPart;
    expect(part.notes?.length).toBe(6);
  });
});
