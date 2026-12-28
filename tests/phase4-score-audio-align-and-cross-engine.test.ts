import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { BridgeRuntime } from "../src/runtime.js";
import { handleCommand } from "../src/tools/command.js";
import { handleQuery } from "../src/tools/query.js";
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

describe("Phase 4: 跨引擎 MIDI 双向曲谱流转", () => {
  it("跨引擎曲谱双向流转：.vpr → export_score (.mid) → inspect_score → import_score (.vpr)", async () => {
    const { dir, runtime } = await makeTempEnv();
    const srcVpr = path.join(dir, "v6_origin.vpr");
    const midPath = path.join(dir, "transfer_to_synthv.mid");
    const reimportVpr = path.join(dir, "back_to_v6.vpr");

    const lyrics = ["さ", "く", "ら", "さ", "い", "た"];
    const seq = createVprSequence({
      title: "OriginSong",
      bpm: 124,
      voiceCompID: "BLPN54Z9CDYTPLCB",
      voiceName: "AI_NurseRobot_TypeT",
      notes: lyrics.map((lyric, idx) =>
        buildVprNote({
          pos: idx * 480,
          duration: 480,
          number: 62 + idx,
          lyric,
          phoneme: "a",
          isProtected: false,
        }),
      ),
    });
    await writeVprArchiveAtomic(srcVpr, seq);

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
