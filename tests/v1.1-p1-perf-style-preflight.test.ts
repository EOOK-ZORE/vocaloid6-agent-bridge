import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { BridgeRuntime } from "../src/runtime.js";
import { handleCommand } from "../src/tools/command.js";
import { handleDescribe } from "../src/tools/describe.js";
import { handleQuery } from "../src/tools/query.js";
import { handleReview } from "../src/tools/review.js";
import { handleStatus } from "../src/tools/status.js";
import type { ToolResult } from "../src/types/protocol.js";
import type { VprVocalPart } from "../src/types/vpr.js";
import {
  computeFileSha256,
  packVprBuffer,
  readVprArchive,
  writeVprArchiveAtomic,
} from "../src/vpr/archive.js";
import { createVprSequence } from "../src/vpr/builder.js";
import { TRACK_TYPE } from "../src/vpr/constants.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "v6bridge-p1-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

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

/** 构造指定时长的 16-bit 44.1kHz 立体声 WAV（2 秒约 352 KiB，稳定触发分层快照） */
function buildStereoPcm16Wav(durationSec: number, freqHz = 440, sampleRate = 44100): Buffer {
  const frames = Math.round(durationSec * sampleRate);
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

  for (let f = 0; f < frames; f++) {
    const s = Math.round(Math.sin((2 * Math.PI * freqHz * f) / sampleRate) * 20000);
    buf.writeInt16LE(s, 44 + f * 4);
    buf.writeInt16LE(s, 44 + f * 4 + 2);
  }
  return buf;
}

/** 解析 ZIP Local File Header，提取每个条目的原始压缩方法码（0=STORE, 8=DEFLATE） */
function inspectZipCompressionMethods(zipBuf: Buffer): Record<string, number> {
  const methods: Record<string, number> = {};
  let offset = 0;
  while (offset + 30 <= zipBuf.length) {
    if (zipBuf.readUInt32LE(offset) !== 0x04034b50) {
      break;
    }
    const flags = zipBuf.readUInt16LE(offset + 6);
    const method = zipBuf.readUInt16LE(offset + 8);
    const compressedSize = zipBuf.readUInt32LE(offset + 18);
    const nameLen = zipBuf.readUInt16LE(offset + 26);
    const extraLen = zipBuf.readUInt16LE(offset + 28);
    const name = zipBuf.toString("utf8", offset + 30, offset + 30 + nameLen);
    methods[name] = method;
    // 若设置了数据描述符 bit 3 则无法仅靠 header 步进，改为查找下个签名
    if (flags & 0x08) {
      const nextSig = zipBuf.indexOf(Buffer.from([0x50, 0x4b, 0x03, 0x04]), offset + 30 + nameLen);
      if (nextSig < 0) break;
      offset = nextSig;
    } else {
      offset = offset + 30 + nameLen + extraLen + compressedSize;
    }
  }
  return methods;
}

async function listFilesRecursive(dir: string): Promise<Array<{ path: string; size: number }>> {
  const out: Array<{ path: string; size: number }> = [];
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const ent of entries) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      out.push(...(await listFilesRecursive(full)));
    } else {
      const st = await fs.stat(full);
      out.push({ path: full, size: st.size });
    }
  }
  return out;
}

describe("P1-1: 大音频工程分层快照、ZIP 音频 STORE/DEFLATE_FAST 策略与 batch 原子事务", () => {
  it("ZIP 打包默认对音频条目采用 STORE（零重压缩）并支持切换 DEFLATE_FAST (level 1)", async () => {
    const seq = createVprSequence({
      title: "ZipStrategy",
      bpm: 120,
      voiceCompID: "BLPN54Z9CDYTPLCB",
      voiceName: "AI_NurseRobot_TypeT",
    });
    const wavBytes = new Uint8Array(buildStereoPcm16Wav(1.0, 330));
    const extras = [
      { name: "Project/Audio/", dir: true, data: new Uint8Array(0) },
      { name: "Project/Audio/test-inst.wav", dir: false, data: wavBytes },
    ];

    const storeBuf = await packVprBuffer(seq, extras, { audioCompression: "STORE" });
    const storeMethods = inspectZipCompressionMethods(storeBuf);
    expect(storeMethods["Project/Audio/test-inst.wav"]).toBe(0); // STORE
    expect(storeMethods["Project/sequence.json"]).toBe(8); // DEFLATE

    const deflateBuf = await packVprBuffer(seq, extras, { audioCompression: "DEFLATE_FAST" });
    const deflateMethods = inspectZipCompressionMethods(deflateBuf);
    expect(deflateMethods["Project/Audio/test-inst.wav"]).toBe(8); // DEFLATE level 1
    expect(deflateMethods["Project/sequence.json"]).toBe(8);

    // 两种模式均可无损还原音频字节
    const dir = await makeTempDir();
    const pStore = path.join(dir, "store.vpr");
    await fs.writeFile(pStore, storeBuf);
    const loaded = await readVprArchive(pStore);
    const restoredWav = loaded.extraEntries.find((e) => e.name === "Project/Audio/test-inst.wav");
    expect(restoredWav?.data.byteLength).toBe(wavBytes.byteLength);
    expect(Buffer.compare(Buffer.from(restoredWav!.data), Buffer.from(wavBytes))).toBe(0);
  });

  it("大音频工程连续微调采用轻量 json_delta 快照零音频拷贝；删轨归档 CAS blob 可无损回滚并在淘汰时 GC", async () => {
    const dir = await makeTempDir();
    const stateDir = path.join(dir, ".v6-bridge");
    const runtime = new BridgeRuntime({ stateDir, maxSnapshotsPerProject: 8 });
    const vprPath = path.join(dir, "heavy_cover.vpr");
    const wavPath = path.join(dir, "backing_2s.wav");
    const rawWav = buildStereoPcm16Wav(2.0, 440); // ~352 KiB
    await fs.writeFile(wavPath, rawWav);

    await handleCommand(runtime, {
      action: "create_project",
      args: { projectPath: vprPath, bpm: 120, voice: "BLPN54Z9CDYTPLCB" },
    });

    // 导入 352 KiB 伴奏轨 + 添加初始音符
    let ctx = await getWriteContext(runtime, vprPath);
    const addedAudio = await handleCommand(runtime, {
      action: "add_audio_track",
      contextId: ctx,
      args: { projectPath: vprPath, wavPath, trackName: "Backing" },
    });
    const audioAssetPath = (unwrapOk(addedAudio) as { details: { assetPath: string } }).details.assetPath;

    const beforeEditsArchive = await readVprArchive(vprPath);
    const originalAudioData = beforeEditsArchive.extraEntries.find((e) => e.name === audioAssetPath)!.data;
    expect(originalAudioData.byteLength).toBeGreaterThan(300_000);

    // 连续微调 5 次（不改动音频轨）：每次应产生轻量 json_delta 快照，不复制音频
    let snapBeforeRemove = "";
    for (let step = 0; step < 5; step++) {
      ctx = await getWriteContext(runtime, vprPath);
      const res = await handleCommand(runtime, {
        action: "add_notes",
        contextId: ctx,
        args: {
          projectPath: vprPath,
          trackIndex: 0,
          partIndex: 0,
          notes: [{ pos: step * 480, duration: 480, number: 60 + step, lyric: "あ" }],
        },
      });
      const data = unwrapOk(res) as {
        snapshotId: string;
        snapshotFormat: string;
        savedAudioCopyBytes: number;
      };
      expect(data.snapshotFormat).toBe("json_delta");
      expect(data.savedAudioCopyBytes).toBeGreaterThan(300_000);
      snapBeforeRemove = data.snapshotId;
    }

    // 验证快照目录磁盘总占用极小（远小于 1 份音频体积）且 blobs/ 为空
    const snapFilesAfterEdits = await listFilesRecursive(runtime.config.snapshotsDir);
    const blobFilesAfterEdits = snapFilesAfterEdits.filter((f) => f.path.includes(`${path.sep}blobs${path.sep}`));
    expect(blobFilesAfterEdits).toHaveLength(0);
    const totalSnapBytes = snapFilesAfterEdits.reduce((sum, f) => sum + f.size, 0);
    expect(totalSnapBytes).toBeLessThan(80_000); // 5 次轻量 JSON 快照总计不到 80 KB（对比全量 > 1.7 MB）

    // 删掉音频轨：应自动将被删除的音频归档进 blobs/<sha256>.bin（仅 1 份）
    ctx = await getWriteContext(runtime, vprPath);
    const rmRes = await handleCommand(runtime, {
      action: "remove_audio_track",
      contextId: ctx,
      args: { projectPath: vprPath, trackIndex: 1 },
    });
    const rmSnapId = (unwrapOk(rmRes) as { snapshotId: string }).snapshotId;

    const snapFilesAfterRemove = await listFilesRecursive(runtime.config.snapshotsDir);
    const blobFilesAfterRemove = snapFilesAfterRemove.filter((f) =>
      f.path.includes(`${path.sep}blobs${path.sep}`),
    );
    expect(blobFilesAfterRemove).toHaveLength(1);

    const afterRemoveArc = await readVprArchive(vprPath);
    expect(afterRemoveArc.sequence.tracks).toHaveLength(1);
    expect(afterRemoveArc.extraEntries.some((e) => e.name === audioAssetPath)).toBe(false);

    // 回滚到删轨前快照（rmSnapId 记录的是删轨前的 5 音符 + 伴奏状态）：伴奏轨与原始 WAV 字节级 100% 恢复！
    const rbRes = await handleCommand(runtime, {
      action: "rollback",
      args: { projectPath: vprPath, snapshotId: rmSnapId },
    });
    const rbData = unwrapOk(rbRes) as { safetyBackupSnapshotId: string | null };
    expect(rbData.safetyBackupSnapshotId).toBeTruthy();

    const restoredArc = await readVprArchive(vprPath);
    expect(restoredArc.sequence.tracks).toHaveLength(2);
    expect(restoredArc.sequence.tracks[1]!.type).toBe(TRACK_TYPE.AUDIO);
    expect((restoredArc.sequence.tracks[0]!.parts[0] as VprVocalPart).notes).toHaveLength(5);
    const restoredAudio = restoredArc.extraEntries.find((e) => e.name === audioAssetPath)!.data;
    expect(Buffer.compare(Buffer.from(restoredAudio), Buffer.from(originalAudioData))).toBe(0);

    // 二次反悔：回滚到 safetyBackupSnapshotId，可恢复删轨后的单轨状态
    const undoRb = await handleCommand(runtime, {
      action: "rollback",
      args: { projectPath: vprPath, snapshotId: rbData.safetyBackupSnapshotId! },
    });
    expect(undoRb.ok).toBe(true);
    expect((await readVprArchive(vprPath)).sequence.tracks).toHaveLength(1);

    // 也能回滚到更早的第 5 步微调前快照 (snapBeforeRemove)
    const earlyRb = await handleCommand(runtime, {
      action: "rollback",
      args: { projectPath: vprPath, snapshotId: snapBeforeRemove },
    });
    expect(earlyRb.ok).toBe(true);
    const earlyArc = await readVprArchive(vprPath);
    expect(earlyArc.sequence.tracks).toHaveLength(2);
    expect((earlyArc.sequence.tracks[0]!.parts[0] as VprVocalPart).notes).toHaveLength(4);

    // 测试快照淘汰时的 blobs 自动 GC：将 maxSnapshotsPerProject 设为 2 后再删轨并做 3 次小改
    const gcRuntime = new BridgeRuntime({ stateDir, maxSnapshotsPerProject: 2 });
    ctx = await getWriteContext(gcRuntime, vprPath);
    await handleCommand(gcRuntime, {
      action: "remove_audio_track",
      contextId: ctx,
      args: { projectPath: vprPath, trackIndex: 1 },
    });
    for (let i = 0; i < 3; i++) {
      ctx = await getWriteContext(gcRuntime, vprPath);
      await handleCommand(gcRuntime, {
        action: "edit_notes",
        contextId: ctx,
        args: { projectPath: vprPath, trackIndex: 0, edits: [{ noteIndex: 0, velocity: 60 + i }] },
      });
    }
    const filesAfterGc = await listFilesRecursive(gcRuntime.config.snapshotsDir);
    const blobsAfterGc = filesAfterGc.filter((f) => f.path.includes(`${path.sep}blobs${path.sep}`));
    expect(blobsAfterGc).toHaveLength(0);
  });

  it("batch 复合事务命令：单 contextId 原子执行多步变更；任一步骤失败则整批中止且磁盘未动", async () => {
    const dir = await makeTempDir();
    const runtime = new BridgeRuntime({ stateDir: path.join(dir, ".v6-bridge") });
    const vprPath = path.join(dir, "batch_tx.vpr");

    await handleCommand(runtime, {
      action: "create_project",
      args: { projectPath: vprPath, bpm: 120, voice: "BLPN54Z9CDYTPLCB" },
    });

    // 1. 单次 contextId 原子完成 6 步复合变更
    const ctx1 = await getWriteContext(runtime, vprPath);
    const batchRes = await handleCommand(runtime, {
      action: "batch",
      contextId: ctx1,
      args: {
        projectPath: vprPath,
        operations: [
          {
            action: "add_notes",
            args: {
              trackIndex: 0,
              partIndex: 0,
              notes: [
                { pos: 0, duration: 480, number: 60, lyric: "ど" },
                { pos: 480, duration: 480, number: 64, lyric: "み" },
                { pos: 1920, duration: 480, number: 67, lyric: "そ" },
              ],
            },
          },
          {
            action: "split_part",
            args: {
              trackIndex: 0,
              partIndex: 0,
              splitBar: 2,
              leftName: "verse",
              rightName: "chorus",
            },
          },
          {
            action: "set_style",
            args: {
              trackIndex: 0,
              partIndex: "all",
              styleName: "NurseRobot_TT Cute",
            },
          },
          {
            action: "transpose",
            args: {
              trackIndex: 0,
              semitones: 2,
            },
          },
          {
            action: "tune_ai_expression",
            args: {
              trackIndex: 0,
              partIndex: "all",
              preset: "bright_pop",
            },
          },
          {
            action: "generate_harmony",
            args: {
              sourceTrackIndex: 0,
              sourcePartIndex: "all",
              key: "D",
              interval: "third_above",
            },
          },
        ],
      },
    });
    const batchData = unwrapOk(batchRes) as {
      details: { stepCount: number; steps: Array<{ action: string }> };
    };
    expect(batchData.details.stepCount).toBe(6);
    expect(batchData.details.steps.map((s) => s.action)).toEqual([
      "add_notes",
      "split_part",
      "set_style",
      "transpose",
      "tune_ai_expression",
      "generate_harmony",
    ]);

    const afterBatch = await readVprArchive(vprPath);
    expect(afterBatch.sequence.tracks).toHaveLength(2);
    expect(afterBatch.sequence.tracks[0]!.parts).toHaveLength(2);
    const p0 = afterBatch.sequence.tracks[0]!.parts[0] as VprVocalPart;
    expect(p0.name).toBe("verse");
    expect(p0.styleName).toBe("NurseRobot_TT Cute");
    expect(p0.notes![0]!.number).toBe(62); // C4 + 2 = D4

    // 仅生成 1 条快照记录
    const snaps = await runtime.snapshotStore.listSnapshots(vprPath);
    expect(snaps).toHaveLength(1);
    expect(snaps[0]!.action).toBe("batch");

    // 2. 验证 All-or-Nothing 原子中止：第 1 步合法，第 2 步越界失败 -> 磁盘文件未改且 contextId 仍可用
    const shaBeforeFail = await computeFileSha256(vprPath);
    const ctx2 = await getWriteContext(runtime, vprPath);

    await expect(
      handleCommand(runtime, {
        action: "batch",
        contextId: ctx2,
        args: {
          projectPath: vprPath,
          operations: [
            { action: "transpose", args: { trackIndex: 0, semitones: 5 } },
            { action: "edit_notes", args: { trackIndex: 0, edits: [{ noteIndex: 999, number: 70 }] } },
          ],
        },
      }),
    ).rejects.toMatchObject({
      code: "TARGET_NOT_FOUND",
      details: { batchStepIndex: 1, batchAction: "edit_notes", abortedAtomically: true },
    });

    // 磁盘字节与音高完全未受第 1 步影响
    expect(await computeFileSha256(vprPath)).toBe(shaBeforeFail);
    const untouched = await readVprArchive(vprPath);
    expect((untouched.sequence.tracks[0]!.parts[0] as VprVocalPart).notes![0]!.number).toBe(62);

    // 拒绝嵌套 batch
    await expect(
      handleCommand(runtime, {
        action: "batch",
        contextId: ctx2,
        args: {
          projectPath: vprPath,
          operations: [{ action: "batch", args: { operations: [] } }],
        },
      }),
    ).rejects.toMatchObject({ code: "INVALID_ARGS" });

    // 未被消费的 ctx2 仍可继续正常执行合法写入
    const retryOk = await handleCommand(runtime, {
      action: "set_track_mix",
      contextId: ctx2,
      args: { projectPath: vprPath, trackIndex: 0, volumeDb: -2.0 },
    });
    expect(retryOk.ok).toBe(true);
  });
});

describe("P1-2: 模板目录递归扫描采集 Style 预设字典（含 midiEffects）与全链路应用", () => {
  it("扫描工程目录采集声库与自定义 Style/midiEffects，容错跳过坏文件并在 set_style/v6_status 打通使用", async () => {
    const dir = await makeTempDir();
    const templatesRoot = path.join(dir, "v6_templates");
    const subDir = path.join(templatesRoot, "nested_pack");
    await fs.mkdir(subDir, { recursive: true });

    // 模板 1：声库 A + 自定义 Style「Custom_Airy_Ballad」附带独特 midiEffects
    const seq1 = createVprSequence({
      title: "Tpl1",
      bpm: 120,
      voiceCompID: "CUSTOMVOICE00001",
      voiceName: "AI_TestSinger_Alpha",
      langIDs: [0, 1],
    });
    const part1 = seq1.tracks[0]!.parts[0] as VprVocalPart;
    part1.styleName = "Custom_Airy_Ballad";
    part1.stylePresetID = "aaaaaaaa-1111-2222-3333-444444444444";
    part1.midiEffects = [
      {
        id: "VoiceColor",
        isBypassed: false,
        isFolded: true,
        parameters: [
          { name: "S5Air", value: 42 },
          { name: "S5Exciter", value: -12 },
        ],
      },
      {
        id: "Breath",
        isBypassed: false,
        isFolded: true,
        parameters: [
          { name: "Exhalation", value: 6 },
          { name: "Mode", value: 2 },
        ],
      },
    ];
    await writeVprArchiveAtomic(path.join(templatesRoot, "alpha_airy.vpr"), seq1);

    // 模板 2（子目录）：声库 B + 自定义 Style「Custom_Power_Rock」
    const seq2 = createVprSequence({
      title: "Tpl2",
      bpm: 140,
      voiceCompID: "CUSTOMVOICE00002",
      voiceName: "AI_TestSinger_Beta",
      langIDs: [0, 4],
    });
    const part2 = seq2.tracks[0]!.parts[0] as VprVocalPart;
    part2.styleName = "Custom_Power_Rock";
    part2.stylePresetID = "bbbbbbbb-5555-6666-7777-888888888888";
    await writeVprArchiveAtomic(path.join(subDir, "beta_rock.vpr"), seq2);

    // 损坏的 .vpr 文件（目录扫描应容错跳过并告警，不中断采集）
    await fs.writeFile(path.join(subDir, "corrupted.vpr"), "NOT_A_ZIP_FILE", "utf8");

    const runtime = new BridgeRuntime({ stateDir: path.join(dir, ".v6-bridge") });

    // 先为 Alpha 配置舒适音域，验证后续目录采集不会冲掉已配置音域
    const cfgRes = await handleCommand(runtime, {
      action: "configure_voicebank",
      args: {
        voice: "CUSTOMVOICE00001",
        name: "AI_TestSinger_Alpha",
        minPitch: "E3",
        maxPitch: "G5",
      },
    });
    expect(cfgRes.ok).toBe(true);

    // 执行目录递归扫描采集
    const importRes = await handleCommand(runtime, {
      action: "import_template_voicebanks",
      args: { templateVprPath: templatesRoot, recursive: true },
    });
    expect(importRes.ok).toBe(true);
    if (!importRes.ok) return;

    const impData = importRes.data as {
      scannedFiles: string[];
      skippedFiles: Array<{ path: string }>;
      imported: Array<{ compID: string; name: string }>;
      importedStyles: Array<{ styleName: string; stylePresetID: string }>;
      totalCachedStyles: number;
    };
    expect(impData.scannedFiles).toHaveLength(2);
    expect(impData.skippedFiles).toHaveLength(1);
    expect(importRes.warnings?.length).toBe(1);
    expect(impData.imported.map((v) => v.compID).sort()).toEqual([
      "CUSTOMVOICE00001",
      "CUSTOMVOICE00002",
    ]);
    expect(impData.importedStyles.map((s) => s.styleName).sort()).toEqual([
      "Custom_Airy_Ballad",
      "Custom_Power_Rock",
    ]);
    expect(impData.totalCachedStyles).toBeGreaterThanOrEqual(2);

    // 检查 v6_status 正确暴露采集到的 stylePresets 与保留的舒适音域
    const statusRes = await handleStatus(runtime, { includeUnindexedBuiltins: false });
    const statusData = unwrapOk(statusRes) as {
      voicebanks: { items: Array<{ compID: string; comfortRange?: { minPitch: number; maxPitch: number }; styles?: unknown[] }> };
      stylePresets: { cachedCount: number; items: Array<{ styleName: string; hasMidiEffects: boolean }> };
    };
    expect(statusData.stylePresets.cachedCount).toBe(2);
    const airyInStatus = statusData.stylePresets.items.find(
      (s) => s.styleName === "Custom_Airy_Ballad",
    );
    expect(airyInStatus?.hasMidiEffects).toBe(true);
    const alphaVb = statusData.voicebanks.items.find((v) => v.compID === "CUSTOMVOICE00001");
    expect(alphaVb?.comfortRange).toMatchObject({ minPitch: 52, maxPitch: 79 });
    expect(alphaVb?.styles?.length).toBe(1);

    // 在实际工程中仅凭 styleName 切换为缓存采集到的自定义 Style，并验证 applyMidiEffects 开关
    const workVpr = path.join(dir, "use_style.vpr");
    await handleCommand(runtime, {
      action: "create_project",
      args: { projectPath: workVpr, voice: "AI_TestSinger_Alpha" },
    });

    // 默认 applyMidiEffects=false：只切 Style 不覆盖 midiEffects
    let ctx = await getWriteContext(runtime, workVpr);
    const s1 = await handleCommand(runtime, {
      action: "set_style",
      contextId: ctx,
      args: { projectPath: workVpr, trackIndex: 0, styleName: "Custom_Airy_Ballad" },
    });
    const s1Details = (unwrapOk(s1) as { details: { hasCachedMidiEffects: boolean; midiEffectsApplied: boolean } }).details;
    expect(s1Details.hasCachedMidiEffects).toBe(true);
    expect(s1Details.midiEffectsApplied).toBe(false);

    // applyMidiEffects=true：同步写入缓存中采集到的 VoiceColor(S5Air=42) 与 Breath
    ctx = await getWriteContext(runtime, workVpr);
    const s2 = await handleCommand(runtime, {
      action: "set_style",
      contextId: ctx,
      args: {
        projectPath: workVpr,
        trackIndex: 0,
        styleName: "Custom_Airy_Ballad",
        applyMidiEffects: true,
      },
    });
    expect((unwrapOk(s2) as { details: { midiEffectsApplied: boolean } }).details.midiEffectsApplied).toBe(true);

    const afterStyle = await readVprArchive(workVpr);
    const targetPart = afterStyle.sequence.tracks[0]!.parts[0] as VprVocalPart;
    expect(targetPart.stylePresetID).toBe("aaaaaaaa-1111-2222-3333-444444444444");
    const vc = targetPart.midiEffects?.find((e) => e.id === "VoiceColor");
    expect(vc?.parameters.find((p) => p.name === "S5Air")?.value).toBe(42);
  });
});

describe("P1-3: 日语歌唱发音软提示（助词/オ段长音）与分声库舒适音域预检", () => {
  it("精准给出 info 级助词 (は/へ) 与オ段长音尾母音 (しょう/ような の う) 建议，且不误报已锁定音素/句首/ウ段", async () => {
    const dir = await makeTempDir();
    const runtime = new BridgeRuntime({ stateDir: path.join(dir, ".v6-bridge") });
    const vprPath = path.join(dir, "ja_hints.vpr");

    // 预先登记测试声库至临时缓存，避免在装有真实 V6 注册表的宿主上触发 voicebank_unregistered
    await handleCommand(runtime, {
      action: "configure_voicebank",
      args: {
        voice: "CUSTOMJADB000001",
        name: "AI_TestJaSinger",
        minPitch: "C3",
        maxPitch: "C6",
      },
    });

    await handleCommand(runtime, {
      action: "create_project",
      args: { projectPath: vprPath, bpm: 120, voice: "CUSTOMJADB000001" },
    });

    const ctx = await getWriteContext(runtime, vprPath);
    await handleCommand(runtime, {
      action: "add_notes",
      contextId: ctx,
      args: {
        projectPath: vprPath,
        trackIndex: 0,
        notes: [
          // 0: 句首 は（词首如 はる，不应按助词误报）
          { pos: 0, duration: 480, number: 64, lyric: "は" },
          // 1: る
          { pos: 480, duration: 480, number: 64, lyric: "る" },
          // 2: 助词 は（未锁定 -> 应触发 ja_pronunciation_particle）
          { pos: 960, duration: 480, number: 66, lyric: "は" },
          // 3: 助词 は（已锁定 w a -> 不应重复提醒）
          { pos: 1440, duration: 480, number: 66, lyric: "は", phoneme: "w a", isProtected: true },
          // 4: 助词 へ（未锁定 -> 应触发 ja_pronunciation_particle）
          { pos: 1920, duration: 480, number: 67, lyric: "へ" },
          // 5-6: しょ + う（オ段拗音 + う 未锁定 -> 应触发 ja_pronunciation_long_vowel）
          { pos: 2400, duration: 480, number: 67, lyric: "しょ" },
          { pos: 2880, duration: 480, number: 67, lyric: "う" },
          // 7-8: よ + う（已锁定 phoneme="o" -> 不应重复提醒）
          { pos: 3360, duration: 480, number: 66, lyric: "よ" },
          { pos: 3840, duration: 480, number: 66, lyric: "う", phoneme: "o", isProtected: true },
          // 9-10: よ + う（未锁定 -> 应触发 ja_pronunciation_long_vowel）
          { pos: 4320, duration: 480, number: 64, lyric: "よ" },
          { pos: 4800, duration: 480, number: 64, lyric: "う" },
          // 11-12: ちゅ + う（ウ段 + う -> 不应误报为オ段长音）
          { pos: 5280, duration: 480, number: 64, lyric: "ちゅ" },
          { pos: 5760, duration: 480, number: 64, lyric: "う" },
        ],
      },
    });

    const pf = await handleReview(runtime, {
      operation: "preflight",
      args: { projectPath: vprPath },
    });
    const report = (
      unwrapOk(pf) as {
        report: {
          passed: boolean;
          errorCount: number;
          warningCount: number;
          infoCount: number;
          summaryByCategory: Record<string, number>;
          issues: Array<{ severity: string; category: string; noteIndex?: number }>;
        };
      }
    ).report;

    expect(report.passed).toBe(true);
    expect(report.errorCount).toBe(0);
    expect(report.warningCount).toBe(0);
    expect(report.summaryByCategory["ja_pronunciation_particle"]).toBe(2);
    expect(report.summaryByCategory["ja_pronunciation_long_vowel"]).toBe(2);

    const particleIndices = report.issues
      .filter((i) => i.category === "ja_pronunciation_particle")
      .map((i) => i.noteIndex);
    const longVowelIndices = report.issues
      .filter((i) => i.category === "ja_pronunciation_long_vowel")
      .map((i) => i.noteIndex);

    expect(particleIndices).toEqual([2, 4]);
    expect(longVowelIndices).toEqual([6, 10]);
    expect(report.issues.every((i) => i.severity === "info")).toBe(true);

    // 可通过 enableJaPronunciationHints=false 关闭软提示
    const pfMuted = await handleReview(runtime, {
      operation: "preflight",
      args: { projectPath: vprPath, enableJaPronunciationHints: false },
    });
    const mutedRep = (unwrapOk(pfMuted) as { report: { infoCount: number } }).report;
    expect(mutedRep.infoCount).toBe(0);
  });

  it("支持在声库缓存中按声库配置舒适音域并在 preflight 自动生效（显式参数可覆盖）", async () => {
    const dir = await makeTempDir();
    const runtime = new BridgeRuntime({ stateDir: path.join(dir, ".v6-bridge") });
    const vprPath = path.join(dir, "vb_range.vpr");
    const customCompID = "RANGECACHE000001";

    // 配置该声库专属舒适音域：G3 (55) .. E5 (76)
    const cfg = await handleCommand(runtime, {
      action: "configure_voicebank",
      args: {
        voice: customCompID,
        name: "AI_Alto_Custom",
        minPitch: "G3",
        maxPitch: "E5",
      },
    });
    expect(cfg.ok).toBe(true);

    await handleCommand(runtime, {
      action: "create_project",
      args: { projectPath: vprPath, bpm: 120, voice: customCompID },
    });

    // 放入 3 个音符：E3(52 低于 G3)、C4(60 正常)、G5(79 高于 E5) —— 都在全局 [C3, C6] 之内！
    const ctx = await getWriteContext(runtime, vprPath);
    await handleCommand(runtime, {
      action: "add_notes",
      contextId: ctx,
      args: {
        projectPath: vprPath,
        trackIndex: 0,
        notes: [
          { pos: 0, duration: 480, number: 52, lyric: "あ" },
          { pos: 480, duration: 480, number: 60, lyric: "い" },
          { pos: 960, duration: 480, number: 79, lyric: "う" },
        ],
      },
    });

    // 1. 不传 minPitch/maxPitch -> 自动套用 AI_Alto_Custom 的 [G3, E5]
    const pf1 = await handleReview(runtime, {
      operation: "preflight",
      args: { projectPath: vprPath },
    });
    const rep1 = (
      unwrapOk(pf1) as {
        report: {
          summaryByCategory: Record<string, number>;
          voicebankRangesUsed: Record<string, { voiceName: string; rangeLabel: string; source: string }>;
          issues: Array<{ category: string; message: string; noteIndex?: number }>;
        };
      }
    ).report;

    expect(rep1.summaryByCategory["pitch_range"]).toBe(2);
    expect(rep1.voicebankRangesUsed[customCompID]).toMatchObject({
      voiceName: "AI_Alto_Custom",
      rangeLabel: "G3..E5",
      source: "user_cache",
    });
    const rangeIssues = rep1.issues.filter((i) => i.category === "pitch_range");
    expect(rangeIssues.map((i) => i.noteIndex)).toEqual([0, 2]);
    expect(rangeIssues[0]!.message).toContain("AI_Alto_Custom");
    expect(rangeIssues[0]!.message).toContain("[G3, E5]");

    // 2. 显式传音名覆盖 minPitch="C3", maxPitch="C6" -> 0 越界
    const pf2 = await handleReview(runtime, {
      operation: "preflight",
      args: { projectPath: vprPath, minPitch: "C3", maxPitch: "C6" },
    });
    const rep2 = (
      unwrapOk(pf2) as {
        report: {
          summaryByCategory: Record<string, number>;
          voicebankRangesUsed: Record<string, { source: string }>;
        };
      }
    ).report;
    expect(rep2.summaryByCategory["pitch_range"]).toBeUndefined();
    expect(rep2.voicebankRangesUsed[customCompID]!.source).toBe("explicit");

    // 3. 验证 P1 新增动作均已在 v6_describe 注册
    for (const act of ["batch", "configure_voicebank", "import_template_voicebanks", "set_style", "preflight"]) {
      expect(handleDescribe(act).ok).toBe(true);
    }
  });
});
