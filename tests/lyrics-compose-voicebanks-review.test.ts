import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { analyzeWavBasic, runStaticPreflight } from "../src/review/preflight.js";
import { BridgeRuntime } from "../src/runtime.js";
import { handleCommand } from "../src/tools/command.js";
import { handleQuery } from "../src/tools/query.js";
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

describe("双通道声库索引、静态预检、轻量音频质检与安全起稿闭环", () => {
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

  it("create_project + add_notes 端到端产出合法 AI 轨 .vpr 文件", async () => {
    const dir = await makeTempDir();
    const outPath = path.join(dir, "draft.vpr");
    const runtime = new BridgeRuntime({
      stateDir: path.join(dir, ".v6-bridge"),
      snapshotsDir: path.join(dir, ".v6-bridge", "snapshots"),
      voicebankCachePath: path.join(dir, ".v6-bridge", "voicebanks.local.json"),
      watchDir: path.join(dir, ".v6-bridge", "watch"),
    });

    const created = await handleCommand(runtime, {
      action: "create_project",
      args: {
        projectPath: outPath,
        bpm: 120,
        voice: "BLPN54Z9CDYTPLCB",
      },
    });
    expect(created.ok).toBe(true);

    const q = await handleQuery(runtime, {
      action: "project_overview",
      contextMode: "writeIntent",
      args: { projectPath: outPath },
    });
    expect(q.ok).toBe(true);
    if (!q.ok) return;

    const lyrics = ["さ", "く", "ら", "さ", "い", "た"];
    const added = await handleCommand(runtime, {
      action: "add_notes",
      contextId: String(q.data.contextId),
      args: {
        projectPath: outPath,
        trackIndex: 0,
        notes: lyrics.map((lyric, i) => ({
          pos: i * 480,
          duration: 480,
          number: 60 + i,
          lyric,
          phoneme: "a",
          isProtected: false,
        })),
      },
    });
    expect(added.ok).toBe(true);

    const loaded = await readVprArchive(outPath);
    expect(loaded.sequence.tracks[0]?.type).toBe(2);
    const part = loaded.sequence.tracks[0]!.parts[0] as VprVocalPart;
    expect(part.notes?.length).toBe(6);
  });
});
