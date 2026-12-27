import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { BridgeRuntime } from "../src/runtime.js";
import { handleCommand } from "../src/tools/command.js";
import { handleQuery } from "../src/tools/query.js";
import { BridgeError } from "../src/types/protocol.js";
import type { VprVocalPart } from "../src/types/vpr.js";
import { packVprBuffer, readVprArchive, writeVprArchiveAtomic } from "../src/vpr/archive.js";
import {
  buildBaselineVprBuffer,
  createSanitizedBaselineSequence,
  FIXTURE_AUDIO_BYTES,
} from "./fixtures/make-fixture.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "v6bridge-roundtrip-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe("VPR 6.5.1 无损双向读写与红线门禁", () => {
  it("局部修改 AI 轨后，非目标轨道、未知 JSON 字段与 Project/Audio 资产 100% 无损保留", async () => {
    const dir = await makeTempDir();
    const vprPath = path.join(dir, "baseline.vpr");
    await fs.writeFile(vprPath, await buildBaselineVprBuffer());

    const runtime = new BridgeRuntime({
      stateDir: path.join(dir, ".v6-bridge"),
      snapshotsDir: path.join(dir, ".v6-bridge", "snapshots"),
      voicebankCachePath: path.join(dir, ".v6-bridge", "voicebanks.local.json"),
      watchDir: path.join(dir, ".v6-bridge", "watch"),
    });

    const q = await handleQuery(runtime, {
      action: "track_notes",
      contextMode: "writeIntent",
      args: { projectPath: vprPath, trackIndex: 0, includeAiExp: true },
    });
    expect(q.ok).toBe(true);
    if (!q.ok) return;
    const contextId = String(q.data.contextId);

    const cmd = await handleCommand(runtime, {
      action: "edit_notes",
      contextId,
      expectedEffect: "mustChange",
      args: {
        projectPath: vprPath,
        trackIndex: 0,
        partIndex: 0,
        edits: [
          {
            noteIndex: 0,
            number: 65,
            aiExp: { pitchFine: 0.62, amplitudeWhole: 0.7 },
          },
        ],
      },
    });
    expect(cmd.ok).toBe(true);

    // 重新读取验证 100% 无损透传
    const reloaded = await readVprArchive(vprPath);
    expect(reloaded.sequence.xUnknownTopField).toEqual({ preserved: true, tag: "v651-fixture" });
    expect(reloaded.sequence.tracks[0]?.xUnknownTrackMeta).toBe("keep-me");

    const aiPart = reloaded.sequence.tracks[0]?.parts[0] as VprVocalPart;
    expect(aiPart.notes?.[0]?.number).toBe(65);
    expect(aiPart.notes?.[0]?.aiExp?.pitchFine).toBe(0.62);
    expect(aiPart.notes?.[0]?.xUnknownNoteTag).toBe(12345);
    // 非目标音符完好无损
    expect(aiPart.notes?.[1]?.lyric).toBe("く");
    expect(aiPart.notes?.[1]?.phoneme).toBe("k M");

    // 经典轨与音频轨完整保留
    expect(reloaded.sequence.tracks[1]?.type).toBe(0);
    expect(reloaded.sequence.tracks[2]?.type).toBe(1);
    const audioAsset = reloaded.extraEntries.find((e) => e.name === "Project/Audio/backing.bin");
    expect(audioAsset).toBeDefined();
    expect(Buffer.from(audioAsset!.data)).toEqual(Buffer.from(FIXTURE_AUDIO_BYTES));
  });

  it("phoneme 写入门禁 100% 拦截空串 / null / 省略键，杜绝 V6 静默丢音符", async () => {
    for (const badMode of ["empty", "null", "omit"] as const) {
      const seq = createSanitizedBaselineSequence();
      const part = seq.tracks[0]!.parts[0] as VprVocalPart;
      const note = part.notes![0]! as unknown as Record<string, unknown>;
      if (badMode === "empty") note.phoneme = "";
      if (badMode === "null") note.phoneme = null;
      if (badMode === "omit") delete note.phoneme;

      await expect(packVprBuffer(seq)).rejects.toThrowError(BridgeError);
      try {
        await packVprBuffer(seq);
      } catch (err) {
        expect((err as BridgeError).code).toBe("PHONEME_GATE_VIOLATION");
      }
    }
  });

  it("音频轨 (type=1) 严格只读保护，禁止任何写入修改", async () => {
    const dir = await makeTempDir();
    const vprPath = path.join(dir, "audio-guard.vpr");
    await fs.writeFile(vprPath, await buildBaselineVprBuffer());

    const runtime = new BridgeRuntime({
      stateDir: path.join(dir, ".v6-bridge"),
      snapshotsDir: path.join(dir, ".v6-bridge", "snapshots"),
      voicebankCachePath: path.join(dir, ".v6-bridge", "voicebanks.local.json"),
      watchDir: path.join(dir, ".v6-bridge", "watch"),
    });

    const q = await handleQuery(runtime, {
      action: "project_overview",
      contextMode: "writeIntent",
      args: { projectPath: vprPath },
    });
    expect(q.ok).toBe(true);
    if (!q.ok) return;

    await expect(
      handleCommand(runtime, {
        action: "add_notes",
        contextId: String(q.data.contextId),
        args: {
          projectPath: vprPath,
          trackIndex: 2,
          notes: [{ pos: 0, duration: 480, number: 60, lyric: "あ" }],
        },
      }),
    ).rejects.toMatchObject({ code: "AUDIO_TRACK_READONLY" });
  });

  it("原子写入回读校验能生成合法 ZIP 且保留原有文件完整性", async () => {
    const dir = await makeTempDir();
    const vprPath = path.join(dir, "atomic.vpr");
    const seq = createSanitizedBaselineSequence();
    const written = await writeVprArchiveAtomic(vprPath, seq);
    expect(written.sha256).toHaveLength(64);
    const loaded = await readVprArchive(vprPath);
    expect(loaded.sha256).toBe(written.sha256);
    expect(loaded.sequence.title).toBe("Baseline_V651_Sanitized");
  });
});
