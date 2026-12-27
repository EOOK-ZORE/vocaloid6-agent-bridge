import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { inspectMcpHostRegistrations, runCliCommand } from "../src/cli.js";
import {
  matchWindowTitleToProject,
  openOrGuideReload,
  parseEditorProcessesJson,
  parseProjectNameFromWindowTitle,
  type EditorEnvironmentStatus,
} from "../src/editor/vocaloid6.js";
import { BridgeRuntime } from "../src/runtime.js";
import { handleCommand } from "../src/tools/command.js";
import { handleQuery } from "../src/tools/query.js";
import type { ToolResult } from "../src/types/protocol.js";
import type { VprVocalPart } from "../src/types/vpr.js";
import { readVprArchive, writeVprArchiveAtomic } from "../src/vpr/archive.js";
import { createVprSequence } from "../src/vpr/builder.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "v6bridge-p2-"));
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

describe("P2-1: v6_editor 窗口标题解析与差异化重载/打开指引", () => {
  it("准确解析各种 VOCALOID6 窗口标题格式（含中日文工程名、星号未保存、空白未命名与 PowerShell JSON）", () => {
    expect(parseProjectNameFromWindowTitle("フローイング_v1.1_p1_demo.vpr - VOCALOID6")).toEqual({
      projectLabel: "フローイング_v1.1_p1_demo.vpr",
      hasUnsavedChanges: false,
      isUntitled: false,
    });
    expect(parseProjectNameFromWindowTitle("*フローイング_v1.1_p1_demo.vpr - VOCALOID6")).toEqual({
      projectLabel: "フローイング_v1.1_p1_demo.vpr",
      hasUnsavedChanges: true,
      isUntitled: false,
    });
    expect(parseProjectNameFromWindowTitle("VOCALOID6 Editor - my_song.vpr*")).toEqual({
      projectLabel: "my_song.vpr",
      hasUnsavedChanges: true,
      isUntitled: false,
    });
    expect(parseProjectNameFromWindowTitle("Untitled - VOCALOID6")).toEqual({
      projectLabel: "Untitled",
      hasUnsavedChanges: false,
      isUntitled: true,
    });
    expect(parseProjectNameFromWindowTitle("無題 - VOCALOID6")).toEqual({
      projectLabel: "無題",
      hasUnsavedChanges: false,
      isUntitled: true,
    });
    expect(parseProjectNameFromWindowTitle("VOCALOID6")).toEqual({
      projectLabel: null,
      hasUnsavedChanges: false,
      isUntitled: false,
    });
    expect(parseProjectNameFromWindowTitle("Check for Updates")).toEqual({
      projectLabel: null,
      hasUnsavedChanges: false,
      isUntitled: false,
    });

    // PowerShell 单对象、数组与 VOCALOID6 6.12.0.1 WPF 自绘标题栏 UiaTitleBar 优先回退解析
    const single = parseEditorProcessesJson(
      JSON.stringify({ Id: 4321, MainWindowTitle: "フローイング.vpr - VOCALOID6" }),
    );
    expect(single).toEqual([
      { pid: 4321, mainWindowTitle: "フローイング.vpr - VOCALOID6", titleSource: "win32" },
    ]);
    const uiaSample = parseEditorProcessesJson(
      JSON.stringify([
        {
          Id: 15560,
          MainWindowTitle: "VOCALOID6 Editor",
          UiaTitleBar: "VOCALOID6 Editor - フローイング_v1.1_p1_demo",
        },
      ]),
    );
    expect(uiaSample).toEqual([
      {
        pid: 15560,
        mainWindowTitle: "VOCALOID6 Editor - フローイング_v1.1_p1_demo",
        titleSource: "uia_titlebar",
      },
    ]);
    const multi = parseEditorProcessesJson(
      JSON.stringify([
        { Id: 1001, MainWindowTitle: "" },
        { Id: 1002, MainWindowTitle: "*cover.vpr - VOCALOID6" },
      ]),
    );
    expect(multi).toHaveLength(2);
    expect(multi[1]!.mainWindowTitle).toBe("*cover.vpr - VOCALOID6");
    expect(parseEditorProcessesJson("invalid-json")).toEqual([]);
  });

  it("openOrGuideReload 按窗口标题精准区分 target_open / target_open(*) / other_project_open / untitled_open / unknown", async () => {
    const dir = await makeTempDir();
    const targetVpr = path.join(dir, "フローイング_demo.vpr");
    await writeVprArchiveAtomic(
      targetVpr,
      createVprSequence({
        title: "Flowing",
        bpm: 150,
        voiceCompID: "BLPN54Z9CDYTPLCB",
        voiceName: "AI_NurseRobot_TypeT",
      }),
    );

    const makeRunningStatus = (titles: string[]): EditorEnvironmentStatus => ({
      platform: "win32",
      installed: true,
      editorExe: "C:\\Program Files\\VOCALOID6\\Editor\\VOCALOID6.exe",
      editorVersion: "6.12.0.1",
      isRunning: true,
      pids: [8888],
      windowTitles: titles,
      activeWindowTitle: titles[0] ?? null,
    });

    // 1. 已打开目标工程 -> Revert
    const rTarget = await openOrGuideReload(targetVpr, undefined, {
      statusOverride: makeRunningStatus(["フローイング_demo.vpr - VOCALOID6"]),
    });
    expect(rTarget.actionTaken).toBe("revert_guidance_only");
    expect(rTarget.windowMatchStatus).toBe("target_open");
    expect(rTarget.hasUnsavedChangesInEditor).toBe(false);
    expect(rTarget.guidance).toContain("File → Revert");

    // 2. 已打开目标工程且存在未保存 * 修改 -> Revert + 未保存提醒
    const rDirty = await openOrGuideReload(targetVpr, undefined, {
      statusOverride: makeRunningStatus(["*フローイング_demo - VOCALOID6"]),
    });
    expect(rDirty.actionTaken).toBe("revert_guidance_only");
    expect(rDirty.windowMatchStatus).toBe("target_open");
    expect(rDirty.hasUnsavedChangesInEditor).toBe(true);
    expect(rDirty.guidance).toContain("未保存");

    // 3. 当前打开的是另一工程 -> 明确阻止误导 Revert，指引 File → Open
    const rOther = await openOrGuideReload(targetVpr, undefined, {
      statusOverride: makeRunningStatus(["another_song.vpr - VOCALOID6"]),
    });
    expect(rOther.actionTaken).toBe("open_other_project_guidance");
    expect(rOther.windowMatchStatus).toBe("other_project_open");
    expect(rOther.detectedOpenProject).toBe("another_song.vpr");
    expect(rOther.guidance).toContain("File → Open");
    expect(rOther.guidance).toContain("another_song.vpr");

    // 4. 当前为空白未命名工程 -> 指引 File → Open
    const rUntitled = await openOrGuideReload(targetVpr, undefined, {
      statusOverride: makeRunningStatus(["Untitled - VOCALOID6"]),
    });
    expect(rUntitled.actionTaken).toBe("open_other_project_guidance");
    expect(rUntitled.windowMatchStatus).toBe("untitled_open");
    expect(rUntitled.guidance).toContain("File → Open");

    // 5. 标题为空或仅产品名（最小化/弹窗） -> 保守双路径指引
    const rUnknown = await openOrGuideReload(targetVpr, undefined, {
      statusOverride: makeRunningStatus(["VOCALOID6"]),
    });
    expect(rUnknown.actionTaken).toBe("revert_guidance_only");
    expect(rUnknown.windowMatchStatus).toBe("unknown");
    expect(rUnknown.guidance).toContain("File → Revert");
    expect(rUnknown.guidance).toContain("File → Open");

    // 补充验证 matchWindowTitleToProject 大小写无关匹配
    expect(
      matchWindowTitleToProject(["MY_SONG.VPR - VOCALOID6"], path.join(dir, "my_song.vpr")).status,
    ).toBe("target_open");
  });
});

describe("P2-2: MCP 宿主挂载自检与轻量 CLI 子命令 (doctor / preflight / inspect / open)", () => {
  it("inspectMcpHostRegistrations 精准识别正常注册、路径失配、缺失产物、已禁用、未注册与 JSON 损坏", async () => {
    const dir = await makeTempDir();
    const fakeEntry = path.join(dir, "dist", "src", "index.js");
    const otherEntry = path.join(dir, "other_copy", "vocaloid6-agent-bridge", "dist", "src", "index.js");
    await fs.mkdir(path.dirname(fakeEntry), { recursive: true });
    await fs.mkdir(path.dirname(otherEntry), { recursive: true });
    await fs.writeFile(fakeEntry, "// entry", "utf8");
    await fs.writeFile(otherEntry, "// other", "utf8");

    const cfgOk = path.join(dir, "ok.json");
    const cfgMismatch = path.join(dir, "mismatch.json");
    const cfgMissing = path.join(dir, "missing.json");
    const cfgDisabled = path.join(dir, "disabled.json");
    const cfgEmpty = path.join(dir, "empty.json");
    const cfgBroken = path.join(dir, "broken.json");

    await fs.writeFile(
      cfgOk,
      JSON.stringify({
        mcpServers: {
          "vocaloid6-agent-bridge": { command: "node", args: [fakeEntry] },
        },
      }),
      "utf8",
    );
    await fs.writeFile(
      cfgMismatch,
      JSON.stringify({
        servers: {
          v6: { command: "node", args: [otherEntry] },
        },
      }),
      "utf8",
    );
    await fs.writeFile(
      cfgMissing,
      JSON.stringify({
        mcpServers: {
          "vocaloid6-agent-bridge": {
            command: "node",
            args: [path.join(dir, "nonexistent", "index.js")],
          },
        },
      }),
      "utf8",
    );
    await fs.writeFile(
      cfgDisabled,
      JSON.stringify({
        mcpServers: {
          "vocaloid6-agent-bridge": { command: "node", args: [fakeEntry], disabled: true },
        },
      }),
      "utf8",
    );
    await fs.writeFile(cfgEmpty, JSON.stringify({ mcpServers: { other: { command: "npx" } } }), "utf8");
    await fs.writeFile(cfgBroken, "{ invalid json", "utf8");

    const report = await inspectMcpHostRegistrations(fakeEntry, {
      configCandidatesOverride: [
        { host: "HostOK", configPath: cfgOk },
        { host: "HostMismatch", configPath: cfgMismatch },
        { host: "HostMissing", configPath: cfgMissing },
        { host: "HostDisabled", configPath: cfgDisabled },
        { host: "HostEmpty", configPath: cfgEmpty },
        { host: "HostBroken", configPath: cfgBroken },
      ],
    });

    expect(report.entryExists).toBe(true);
    expect(report.checkedExistingFiles).toBe(6);
    expect(report.registeredCount).toBe(4);
    expect(report.healthyCount).toBe(1);

    const byHost = Object.fromEntries(report.items.map((i) => [i.host, i.status]));
    expect(byHost).toEqual({
      HostOK: "registered_ok",
      HostMismatch: "registered_path_mismatch",
      HostMissing: "registered_missing_entry",
      HostDisabled: "registered_disabled",
      HostEmpty: "not_registered",
      HostBroken: "parse_error",
    });

    // 无任何注册时给出明确挂载引导与配置片段
    const emptyReport = await inspectMcpHostRegistrations(fakeEntry, {
      configCandidatesOverride: [{ host: "HostEmpty", configPath: cfgEmpty }],
    });
    expect(emptyReport.registeredCount).toBe(0);
    expect(emptyReport.diagnostics.some((d) => d.includes("均未注册"))).toBe(true);
    expect(emptyReport.recommendedSnippet).toHaveProperty("mcpServers");
  });

  it("轻量 CLI 完整跑通无参直通、doctor、preflight (--strict)、inspect (.vpr/.svp) 与 open", async () => {
    const dir = await makeTempDir();
    const runtime = new BridgeRuntime({ stateDir: path.join(dir, ".v6-bridge") });
    const fakeEntry = path.join(dir, "dist", "src", "index.js");
    await fs.mkdir(path.dirname(fakeEntry), { recursive: true });
    await fs.writeFile(fakeEntry, "// entry", "utf8");

    // 0. 无参数应返回 null（交由 MCP stdio 启动）
    expect(await runCliCommand([])).toBeNull();

    // 1. --help / --version
    const helpRes = await runCliCommand(["--help"]);
    expect(helpRes?.exitCode).toBe(0);
    expect(helpRes?.stdout).toContain("preflight");
    expect(helpRes?.stdout).toContain("inspect");
    expect(helpRes?.stdout).toContain("open");

    const verRes = await runCliCommand(["--version"]);
    expect(verRes?.exitCode).toBe(0);
    const pkg = JSON.parse(await fs.readFile(path.resolve(process.cwd(), "package.json"), "utf8")) as {
      version: string;
    };
    expect(verRes?.stdout).toContain(`vocaloid6-agent-bridge v${pkg.version}`);

    // 2. doctor / --doctor --json（包含 mcpRegistration）
    const cfgPath = path.join(dir, "mcp_config.json");
    await fs.writeFile(
      cfgPath,
      JSON.stringify({
        mcpServers: {
          "vocaloid6-agent-bridge": { command: "node", args: [fakeEntry] },
        },
      }),
      "utf8",
    );

    const docText = await runCliCommand(["doctor"], {
      runtime,
      entryPath: fakeEntry,
      configCandidatesOverride: [{ host: "TestHost", configPath: cfgPath }],
    });
    expect(docText?.exitCode).toBe(0);
    expect(docText?.stdout).toContain("MCP Host Config Check");
    expect(docText?.stdout).toContain("[OK] TestHost");

    const docJson = await runCliCommand(["--doctor", "--json"], {
      runtime,
      entryPath: fakeEntry,
      configCandidatesOverride: [{ host: "TestHost", configPath: cfgPath }],
    });
    expect(docJson?.exitCode).toBe(0);
    const parsedDoc = JSON.parse(docJson!.stdout) as {
      ok: boolean;
      data: { bridge: { name: string }; mcpRegistration: { healthyCount: number } };
    };
    expect(parsedDoc.ok).toBe(true);
    expect(parsedDoc.data.bridge.name).toBe("vocaloid6-agent-bridge");
    expect(parsedDoc.data.mcpRegistration.healthyCount).toBe(1);

    // 准备一个测试 .vpr 和一个测试 .svp
    const vprPath = path.join(dir, "cli_song.vpr");
    await handleCommand(runtime, {
      action: "configure_voicebank",
      args: { voice: "CLITESTVOICE0001", name: "AI_CliSinger", minPitch: "C3", maxPitch: "C6" },
    });
    await handleCommand(runtime, {
      action: "create_project",
      args: { projectPath: vprPath, bpm: 128, voice: "CLITESTVOICE0001" },
    });
    const q = await handleQuery(runtime, {
      action: "project_overview",
      contextMode: "writeIntent",
      args: { projectPath: vprPath },
    });
    const ctxId = (unwrapOk(q) as { contextId: string }).contextId;
    await handleCommand(runtime, {
      action: "add_notes",
      contextId: ctxId,
      args: {
        projectPath: vprPath,
        trackIndex: 0,
        notes: [
          { pos: 0, duration: 480, number: 60, lyric: "ぼ" },
          { pos: 480, duration: 480, number: 64, lyric: "は" },
          { pos: 960, duration: 480, number: 88, lyric: "あ" }, // E6 超出 C6 -> 触发 warning
        ],
      },
    });

    // 3. preflight CLI：常规有 warning 仍 passed (exitCode 0)，--strict 返回 1
    const pfNormal = await runCliCommand(["preflight", vprPath], { runtime });
    expect(pfNormal?.exitCode).toBe(0);
    expect(pfNormal?.stdout).toContain("PASSED");
    expect(pfNormal?.stdout).toContain("pitch_range");
    expect(pfNormal?.stdout).toContain("ja_pronunciation_particle");

    const pfStrict = await runCliCommand(["preflight", vprPath, "--strict", "--json"], { runtime });
    expect(pfStrict?.exitCode).toBe(1);
    const pfParsed = JSON.parse(pfStrict!.stdout) as { ok: boolean; data: { report: { warningCount: number } } };
    expect(pfParsed.ok).toBe(true);
    expect(pfParsed.data.report.warningCount).toBe(1);

    // 覆盖上限至 C7 后 --strict 应通过 (exitCode 0)
    const pfRelaxed = await runCliCommand(
      ["preflight", vprPath, "--max-pitch", "C7", "--strict", "--no-ja-hints"],
      { runtime },
    );
    expect(pfRelaxed?.exitCode).toBe(0);

    // 4. inspect CLI：支持 .vpr 与 .svp
    const inspVpr = await runCliCommand(["inspect", vprPath], { runtime });
    expect(inspVpr?.exitCode).toBe(0);
    expect(inspVpr?.stdout).toContain("VPR Inspect");
    expect(inspVpr?.stdout).toContain("128 BPM");

    const svpPath = path.join(dir, "cli_demo.svp");
    await fs.writeFile(
      svpPath,
      JSON.stringify({
        version: 204,
        time: { meter: [{ index: 0, numerator: 4, denominator: 4 }], tempo: [{ position: 0, bpm: 132 }] },
        library: [],
        tracks: [
          {
            name: "MainVocal",
            mainGroup: {
              uuid: "m1",
              name: "main",
              notes: [{ onset: 0, duration: 705_600_000, pitch: 64, lyrics: "あ", phonemes: "" }],
            },
            mainRef: { groupID: "m1", blickOffset: 0, pitchOffset: 0 },
            groups: [],
          },
        ],
      }),
      "utf8",
    );
    const inspSvp = await runCliCommand(["inspect", svpPath], { runtime });
    expect(inspSvp?.exitCode).toBe(0);
    expect(inspSvp?.stdout).toContain("Score Inspect (SVP)");
    expect(inspSvp?.stdout).toContain("132 BPM");

    // 5. open CLI：窗口标题感知区分 other_project_open 与 target_open
    const openOther = await runCliCommand(["open", vprPath, "--json"], {
      runtime,
      editorStatusOverride: {
        platform: "win32",
        installed: true,
        editorExe: "C:\\Program Files\\VOCALOID6\\Editor\\VOCALOID6.exe",
        editorVersion: "6.12.0.1",
        isRunning: true,
        pids: [1234],
        windowTitles: ["other_work.vpr - VOCALOID6"],
        activeWindowTitle: "other_work.vpr - VOCALOID6",
      },
    });
    expect(openOther?.exitCode).toBe(0);
    const openParsed = JSON.parse(openOther!.stdout) as {
      ok: boolean;
      data: { actionTaken: string; windowMatchStatus: string };
    };
    expect(openParsed.ok).toBe(true);
    expect(openParsed.data.actionTaken).toBe("open_other_project_guidance");
    expect(openParsed.data.windowMatchStatus).toBe("other_project_open");

    // 6. 未知子命令与损坏音符的错误退出码
    const unknownCmd = await runCliCommand(["nonexistent_subcmd"]);
    expect(unknownCmd?.exitCode).toBe(1);

    // 确认 vpr 文件仍可正常读出（未受只读 CLI 污染）
    const arc = await readVprArchive(vprPath);
    expect((arc.sequence.tracks[0]!.parts[0] as VprVocalPart).notes).toHaveLength(3);
  });
});
