import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { analyzeWavBasic } from "../src/review/audio-qc.js";
import { runStaticPreflight } from "../src/review/preflight.js";
import { BridgeRuntime } from "../src/runtime.js";
import { handleCommand } from "../src/tools/command.js";
import { handleReview } from "../src/tools/review.js";
import type { VprVocalPart } from "../src/types/vpr.js";
import { createSanitizedBaselineSequence } from "./fixtures/make-fixture.js";

const tempDirs: string[] = [];

async function makeTempEnv() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "v6bridge-phase3-"));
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

/** 构造立体声 16-bit PCM WAV 用于 BS.1770 LUFS / LRA / 静音 / 声道平衡验证 */
function buildStereoWav(left: number[], right: number[], sampleRate = 44100): Buffer {
  const frames = Math.min(left.length, right.length);
  const dataSize = frames * 4;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write("WAVE", 8, "ascii");
  buf.write("fmt ", 12, "ascii");
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(2, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 4, 28);
  buf.writeUInt16LE(4, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36, "ascii");
  buf.writeUInt32LE(dataSize, 40);
  for (let i = 0; i < frames; i++) {
    const l = Math.max(-1, Math.min(1, left[i]!));
    const r = Math.max(-1, Math.min(1, right[i]!));
    buf.writeInt16LE(Math.round(l * 32767), 44 + i * 4);
    buf.writeInt16LE(Math.round(r * 32767), 44 + i * 4 + 2);
  }
  return buf;
}

describe("Phase 3: 增强静态预检、BS.1770 干声客观质检与热文件夹自动绑定", () => {
  it("增强静态预检检出曲线越界、多语种声明缺失、超大跳进与超长无换气乐句", () => {
    const seq = createSanitizedBaselineSequence();
    const part = seq.tracks[0]!.parts[0] as VprVocalPart;
    // 1. 故意缩减 Part 语种声明仅含日语，但给音符设中文 langID=4
    part.aiVoice!.langIDs = [{ langID: 0 }];
    // 2. 注入越界控制器 s5Air=250
    part.controllers!.push({ name: "dynamics", events: [{ pos: 0, value: 180 }] });
    // 3. 连续 30 拍（15 秒 @ 120 BPM）无休止音符 + 15 半音超大跳进
    part.notes = [];
    for (let i = 0; i < 30; i++) {
      part.notes.push({
        lyric: i === 0 ? "yue" : "さ",
        phoneme: "a",
        langID: i === 0 ? 4 : 0,
        isProtected: false,
        pos: i * 480,
        duration: 480,
        number: i === 5 ? 79 : 64, // 64 -> 79 为 15 半音超大跳进
        velocity: 64,
      });
    }

    const report = runStaticPreflight(seq);
    expect(report.summaryByCategory["controller_out_of_range"]).toBe(1);
    expect(report.summaryByCategory["multilingual_part_mismatch"]).toBe(1);
    expect(report.summaryByCategory["theory_large_leap"]).toBeGreaterThanOrEqual(1);
    expect(report.summaryByCategory["theory_long_breathless_phrase"]).toBe(1);
  });

  it("BS.1770 LUFS/LRA 轻量音频质检 + 热文件夹自动绑定当前 .vpr 版本哈希", async () => {
    const { dir, watchDir, runtime } = await makeTempEnv();
    const vprPath = path.join(dir, "zh_song.vpr");

    // 1. 先创建一份 AI 轨工程（自动向 watchStore 登记最新 SHA-256）
    const created = await handleCommand(runtime, {
      action: "create_project",
      args: {
        projectPath: vprPath,
        bpm: 120,
        voice: "BLPN54Z9CDYTPLCB",
      },
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const expectedVprSha = String(created.data.fileSha256);

    // 2. 模拟用户在 V6 手动导出 4 秒立体声干声到热文件夹（0.5s 静音 + 3.0s 1kHz 正弦 + 0.5s 静音，且左右声道显著失衡）
    const sr = 44100;
    const total = sr * 4;
    const left = new Array<number>(total).fill(0);
    const right = new Array<number>(total).fill(0);
    for (let i = Math.round(sr * 0.5); i < Math.round(sr * 3.5); i++) {
      // 后半段能量略高于前半段以产生非零动态范围
      const amp = i < sr * 2 ? 0.25 : 0.5;
      const sig = Math.sin((2 * Math.PI * 1000 * i) / sr);
      left[i] = amp * sig;
      right[i] = amp * 0.2 * sig; // 右声道约低 14 dB
    }
    const wavPath = path.join(watchDir, "zh_song_dry.wav");
    await fs.writeFile(wavPath, buildStereoWav(left, right, sr));

    // 3. 扫描热文件夹自动绑定 + 运行 wav_basic 质检
    const watchRes = await handleReview(runtime, { operation: "watch_folder" });
    expect(watchRes.ok).toBe(true);
    if (!watchRes.ok) return;
    expect(watchRes.data.newlyLinkedCount).toBe(1);
    const firstBinding = (watchRes.data.files as Array<{ boundVprSha256: string }>)[0]!;
    expect(firstBinding.boundVprSha256).toBe(expectedVprSha);

    const qcRes = await handleReview(runtime, { operation: "wav_basic" });
    expect(qcRes.ok).toBe(true);
    if (!qcRes.ok) return;
    const binding = qcRes.data.vprBinding as { boundVprPath: string; boundVprSha256: string };
    expect(binding.boundVprSha256).toBe(expectedVprSha);

    const rep = qcRes.data.report as Awaited<ReturnType<typeof analyzeWavBasic>>;
    expect(rep.durationSec).toBeCloseTo(4.0, 1);
    expect(rep.activeDurationSec).toBeCloseTo(3.0, 1);
    expect(rep.leadingSilenceSec).toBeCloseTo(0.5, 1);
    expect(rep.integratedLufs).not.toBeNull();
    expect(rep.integratedLufs!).toBeGreaterThan(-25);
    expect(rep.integratedLufs!).toBeLessThan(-5);
    expect(rep.lraLu).not.toBeNull();
    expect(rep.channelBalanceDb!).toBeLessThan(-10);
    expect(rep.warnings.some((w) => w.includes("声道不平衡"))).toBe(true);
  });
});
