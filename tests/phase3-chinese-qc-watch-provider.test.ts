import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { prepareLyricsUnified } from "../src/lyrics/align.js";
import { prepareChineseLyrics } from "../src/lyrics/chinese.js";
import { analyzeWavBasic } from "../src/review/audio-qc.js";
import { runStaticPreflight } from "../src/review/preflight.js";
import { BridgeRuntime } from "../src/runtime.js";
import { handleCommand } from "../src/tools/command.js";
import { handleReview } from "../src/tools/review.js";
import type { VprVocalPart } from "../src/types/vpr.js";
import { readVprArchive } from "../src/vpr/archive.js";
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

describe("Phase 3: 中文拼音、三语混唱、增强预检、BS.1770 质检与外部作曲 Provider", () => {
  it("中文转拼音支持上下文多音字消歧、ü->v 规范化与 customPinyin 自定义词典", () => {
    const res = prepareChineseLyrics("快乐音乐绿月重逢-", {
      customPinyin: { 重逢: "chong feng" },
    });
    expect(res.units.map((u) => u.lyric)).toEqual([
      "kuai",
      "le",
      "yin",
      "yue",
      "lv",
      "yue",
      "chong",
      "feng",
      "-",
    ]);
    expect(res.units.every((u) => u.langID === 4)).toBe(true);
    // 普通拼音交 G2PA，延音符显式锁定 '-'
    expect(res.units[0]).toMatchObject({ phoneme: "a", isProtected: false });
    expect(res.units[8]).toMatchObject({ lyric: "-", phoneme: "-", isProtected: true });
  });

  it("三语混唱支持内联 [ja]/[en]/[zh] 标签与自动脚本切分，精确输出 Note 级 langID (0/1/4)", () => {
    const mixedTagged = prepareLyricsUnified("[ja]桜さく [en]beautiful [zh]月光", {
      lang: "mixed",
      readings: { 桜: "さくら" },
    });
    expect(mixedTagged.detectedLang).toBe("mixed");
    expect(mixedTagged.langIDsUsed).toEqual([0, 1, 4]);
    expect(mixedTagged.units.map((u) => `${u.lyric}:${u.langID}`)).toEqual([
      "さ:0",
      "く:0",
      "ら:0",
      "さ:0",
      "く:0",
      "beau:1",
      "ti:1",
      "ful:1",
      "yue:4",
      "guang:4",
    ]);

    const autoMixed = prepareLyricsUnified("さくら love 月光");
    expect(autoMixed.detectedLang).toBe("mixed");
    expect(autoMixed.langIDsUsed).toEqual([0, 1, 4]);
    expect(autoMixed.units.map((u) => u.lyric)).toEqual(["さ", "く", "ら", "love", "yue", "guang"]);
  });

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

    // 1. 先生成一份中文 AI 轨工程（自动向 watchStore 登记最新 SHA-256）
    const draft = await handleCommand(runtime, {
      action: "compose_draft",
      args: {
        projectPath: vprPath,
        lyrics: "月光照亮夜空",
        lang: "zh",
        voice: "BLPN54Z9CDYTPLCB",
      },
    });
    expect(draft.ok).toBe(true);
    if (!draft.ok) return;
    const expectedVprSha = String(draft.data.fileSha256);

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

  it("可插拔外部作曲 Provider：成功对接本地 HTTP 服务 + 不可达时优雅降级内置引擎", async () => {
    const { dir, runtime } = await makeTempEnv();

    // 启动轻量本地 HTTP Mock 外部作曲服务
    const server = http.createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => {
        body += chunk;
      });
      req.on("end", () => {
        const parsed = JSON.parse(body) as { units: Array<{ lyric: string; langID: number }> };
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            bpm: 126,
            notes: parsed.units.map((u, idx) => ({
              pos: 1920 + idx * 480,
              duration: 480,
              number: 60 + idx * 2,
              lyric: u.lyric,
              langID: u.langID,
            })),
          }),
        );
      });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;

    try {
      const extOut = path.join(dir, "ext_draft.vpr");
      const extRes = await handleCommand(runtime, {
        action: "compose_draft",
        args: {
          projectPath: extOut,
          lyrics: "星光",
          lang: "zh",
          voice: "BLPN54Z9CDYTPLCB",
          engine: "external",
          providerUrl: `http://127.0.0.1:${port}/compose`,
        },
      });
      expect(extRes.ok).toBe(true);
      if (!extRes.ok) return;
      const meta = extRes.data.composeMeta as { providerUsed: string; fallbackApplied: boolean; bpm: number };
      expect(meta.providerUsed).toBe("external_http");
      expect(meta.fallbackApplied).toBe(false);
      expect(meta.bpm).toBe(126);

      const loaded = await readVprArchive(extOut);
      const notes = (loaded.sequence.tracks[0]!.parts[0] as VprVocalPart).notes!;
      expect(notes.map((n) => ({ lyric: n.lyric, pitch: n.number, langID: n.langID }))).toEqual([
        { lyric: "xing", pitch: 60, langID: 4 },
        { lyric: "guang", pitch: 62, langID: 4 },
      ]);

      // 不可达端口自动降级 builtin
      const fbOut = path.join(dir, "fb_draft.vpr");
      const fbRes = await handleCommand(runtime, {
        action: "compose_draft",
        args: {
          projectPath: fbOut,
          lyrics: "月光",
          lang: "zh",
          voice: "BLPN54Z9CDYTPLCB",
          engine: "external",
          providerUrl: "http://127.0.0.1:1/unreachable",
          fallbackToBuiltin: true,
        },
      });
      expect(fbRes.ok).toBe(true);
      if (!fbRes.ok) return;
      expect((fbRes.data.composeMeta as { providerUsed: string; fallbackApplied: boolean })).toMatchObject({
        providerUsed: "builtin",
        fallbackApplied: true,
      });
      expect(fbRes.warnings?.some((w) => w.includes("自动降级"))).toBe(true);
    } finally {
      server.close();
    }
  });
});
