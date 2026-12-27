import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { BridgeRuntime } from "../src/runtime.js";
import { handleCommand } from "../src/tools/command.js";
import { handleQuery } from "../src/tools/query.js";
import type { VprVocalPart } from "../src/types/vpr.js";
import { computeFileSha256, readVprArchive, writeVprArchiveAtomic } from "../src/vpr/archive.js";
import { buildBaselineVprBuffer } from "./fixtures/make-fixture.js";

const tempDirs: string[] = [];

async function makeRuntime() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "v6bridge-guard-"));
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

describe("乐观锁防覆写、本地快照回滚与局部曲线保护", () => {
  it("拒绝 readOnly contextId、拒绝缺失 contextId、拒绝磁盘被外部修改后的旧 writeIntent contextId", async () => {
    const { vprPath, runtime } = await makeRuntime();

    // 1. 缺失 contextId 被拒
    await expect(
      handleCommand(runtime, {
        action: "edit_notes",
        args: { projectPath: vprPath, trackIndex: 0, edits: [{ noteIndex: 0, number: 65 }] },
      }),
    ).rejects.toMatchObject({ code: "CONTEXT_REQUIRED" });

    // 2. readOnly contextId 被拒
    const ro = await handleQuery(runtime, {
      action: "project_overview",
      contextMode: "readOnly",
      args: { projectPath: vprPath },
    });
    expect(ro.ok).toBe(true);
    if (!ro.ok) return;

    await expect(
      handleCommand(runtime, {
        action: "edit_notes",
        contextId: String(ro.data.contextId),
        args: { projectPath: vprPath, trackIndex: 0, edits: [{ noteIndex: 0, number: 65 }] },
      }),
    ).rejects.toMatchObject({ code: "CONTEXT_READONLY" });

    // 3. writeIntent 签发后模拟用户在 VOCALOID6 按了 Ctrl+S（磁盘内容变更）
    const wi = await handleQuery(runtime, {
      action: "project_overview",
      contextMode: "writeIntent",
      args: { projectPath: vprPath },
    });
    expect(wi.ok).toBe(true);
    if (!wi.ok) return;

    const loaded = await readVprArchive(vprPath);
    loaded.sequence.title = "User_Saved_In_V6";
    await writeVprArchiveAtomic(vprPath, loaded.sequence, loaded.extraEntries);

    await expect(
      handleCommand(runtime, {
        action: "edit_notes",
        contextId: String(wi.data.contextId),
        args: { projectPath: vprPath, trackIndex: 0, edits: [{ noteIndex: 0, number: 65 }] },
      }),
    ).rejects.toMatchObject({ code: "STALE_CONTEXT" });
  });

  it("支持连续编辑、自动归档快照并一键 rollback 恢复至修改前字节级一致状态", async () => {
    const { vprPath, runtime } = await makeRuntime();
    const initialSha = await computeFileSha256(vprPath);

    // 第 1 轮编辑：改音符
    const q1 = await handleQuery(runtime, {
      action: "track_notes",
      contextMode: "writeIntent",
      args: { projectPath: vprPath, trackIndex: 0 },
    });
    expect(q1.ok).toBe(true);
    if (!q1.ok) return;

    const c1 = await handleCommand(runtime, {
      action: "edit_notes",
      contextId: String(q1.data.contextId),
      args: { projectPath: vprPath, trackIndex: 0, edits: [{ noteIndex: 0, number: 70 }] },
    });
    expect(c1.ok).toBe(true);
    if (!c1.ok) return;
    const snap1 = String(c1.data.snapshotId);

    // 第 2 轮编辑：改 midiEffects + 局部曲线
    const q2 = await handleQuery(runtime, {
      action: "project_overview",
      contextMode: "writeIntent",
      args: { projectPath: vprPath },
    });
    expect(q2.ok).toBe(true);
    if (!q2.ok) return;

    const c2 = await handleCommand(runtime, {
      action: "set_controllers",
      contextId: String(q2.data.contextId),
      args: {
        projectPath: vprPath,
        trackIndex: 0,
        partIndex: 0,
        controllerName: "s5Air",
        rangeStartTick: 1500,
        rangeEndTick: 3000,
        events: [{ pos: 2000, value: 88 }],
      },
    });
    expect(c2.ok).toBe(true);

    // 验证区间外原有手调点 (pos=0, pos=7680) 完好保留，仅区间内 (1920) 被替换为 2000
    const afterC2 = await readVprArchive(vprPath);
    const part = afterC2.sequence.tracks[0]!.parts[0] as VprVocalPart;
    const s5Air = part.controllers?.find((c) => c.name === "s5Air");
    expect(s5Air?.events).toEqual([
      { pos: 0, value: 10 },
      { pos: 2000, value: 88 },
      { pos: 7680, value: 40 },
    ]);

    // 回滚到第 1 轮之前的快照
    const rb = await handleCommand(runtime, {
      action: "rollback",
      args: { projectPath: vprPath, snapshotId: snap1 },
    });
    expect(rb.ok).toBe(true);
    if (!rb.ok) return;
    expect(rb.data.restoredSha256).toBe(initialSha);
    expect(rb.data.safetyBackupSnapshotId).toBeTruthy();

    const snaps = await handleQuery(runtime, {
      action: "list_snapshots",
      args: { projectPath: vprPath },
    });
    expect(snaps.ok).toBe(true);
    if (!snaps.ok) return;
    expect(Number(snaps.data.count)).toBeGreaterThanOrEqual(3);
  });
});
