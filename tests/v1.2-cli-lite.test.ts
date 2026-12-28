import { promisify } from "node:util";
import { execFile, spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { vi, afterEach, describe, expect, it } from "vitest";
import { runCliCommand } from "../src/cli.js";
import { getDefaultStateDir } from "../src/config.js";
import { getProjectLockPath, inspectLocks } from "../src/guard/lock.js";
import { BridgeRuntime } from "../src/runtime.js";
import { handleCommand } from "../src/tools/command.js";
import { handleQuery } from "../src/tools/query.js";
import { computeFileSha256, readVprArchive } from "../src/vpr/archive.js";
import { buildBaselineVprBuffer } from "./fixtures/make-fixture.js";

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

async function makeWorkspace() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "v6bridge-v12-"));
  tempDirs.push(dir);
  const vprPath = path.join(dir, "work.vpr");
  await fs.writeFile(vprPath, await buildBaselineVprBuffer());
  const stateDir = path.join(dir, ".v6-bridge");
  /** 每次调用都新建 runtime，模拟 CLI 的“一次调用一个进程” */
  const freshRuntime = (persistContexts = true) => new BridgeRuntime({ stateDir, persistContexts });
  return { dir, vprPath, stateDir, freshRuntime };
}

function parseStdout(stdout: string): Record<string, unknown> {
  return JSON.parse(stdout) as Record<string, unknown>;
}

describe("v1.2: writeIntent contextId 跨进程落盘", () => {
  it("进程 A 签发的 writeIntent 指纹可在进程 B 写入，且写后即吊销", async () => {
    const { vprPath, freshRuntime } = await makeWorkspace();

    const q = await handleQuery(freshRuntime(), {
      action: "project_overview",
      contextMode: "writeIntent",
      args: { projectPath: vprPath },
    });
    expect(q.ok).toBe(true);
    if (!q.ok) return;
    const contextId = String(q.data.contextId);

    const edit = await handleCommand(freshRuntime(), {
      action: "edit_notes",
      contextId,
      expectedEffect: "mustChange",
      args: { projectPath: vprPath, trackIndex: 0, edits: [{ noteIndex: 0, number: 66 }] },
    });
    expect(edit.ok).toBe(true);

    // 同一指纹二次使用：已被消费 → STALE_CONTEXT
    await expect(
      handleCommand(freshRuntime(), {
        action: "edit_notes",
        contextId,
        args: { projectPath: vprPath, trackIndex: 0, edits: [{ noteIndex: 0, number: 67 }] },
      }),
    ).rejects.toMatchObject({ code: "STALE_CONTEXT" });
  });

  it("跨进程时 readOnly 指纹仍被识别为只读，未开启落盘的 runtime 保持原有内存语义", async () => {
    const { vprPath, freshRuntime } = await makeWorkspace();

    const ro = await handleQuery(freshRuntime(), {
      action: "project_overview",
      contextMode: "readOnly",
      args: { projectPath: vprPath },
    });
    expect(ro.ok).toBe(true);
    if (!ro.ok) return;
    await expect(
      handleCommand(freshRuntime(), {
        action: "edit_notes",
        contextId: String(ro.data.contextId),
        args: { projectPath: vprPath, trackIndex: 0, edits: [{ noteIndex: 0, number: 66 }] },
      }),
    ).rejects.toMatchObject({ code: "CONTEXT_READONLY" });

    const wi = await handleQuery(freshRuntime(false), {
      action: "project_overview",
      contextMode: "writeIntent",
      args: { projectPath: vprPath },
    });
    expect(wi.ok).toBe(true);
    if (!wi.ok) return;
    await expect(
      handleCommand(freshRuntime(false), {
        action: "edit_notes",
        contextId: String(wi.data.contextId),
        args: { projectPath: vprPath, trackIndex: 0, edits: [{ noteIndex: 0, number: 66 }] },
      }),
    ).rejects.toMatchObject({ code: "STALE_CONTEXT" });
  });

  it("磁盘文件被外部改动后，落盘指纹同样 Fail-Closed", async () => {
    const { vprPath, freshRuntime } = await makeWorkspace();
    const q = await handleQuery(freshRuntime(), {
      action: "project_overview",
      contextMode: "writeIntent",
      args: { projectPath: vprPath },
    });
    if (!q.ok) throw new Error("query failed");

    await fs.appendFile(vprPath, Buffer.from([0]));
    await expect(
      handleCommand(freshRuntime(), {
        action: "edit_notes",
        contextId: String(q.data.contextId),
        args: { projectPath: vprPath, trackIndex: 0, edits: [{ noteIndex: 0, number: 66 }] },
      }),
    ).rejects.toMatchObject({ code: "STALE_CONTEXT" });
  });
});

describe("v1.2: Agent CLI 读写闭环", () => {
  it("query --write --out → 脚本改参数文件 → command --args-file → review，全程多进程", async () => {
    const { dir, vprPath, freshRuntime } = await makeWorkspace();
    const cli = (argv: string[], extra: Parameters<typeof runCliCommand>[1] = {}) =>
      runCliCommand(argv, { runtime: freshRuntime(), cwd: dir, ...extra });

    // 1. 读取切片到文件，标准输出只拿紧凑摘要
    const q = await cli([
      "query",
      "track_notes",
      "--project",
      "work.vpr",
      "--set",
      "trackIndex=0",
      "--write",
      "--out",
      "out/notes.json",
    ]);
    expect(q?.exitCode).toBe(0);
    const summary = parseStdout(q!.stdout);
    const summaryData = summary.data as Record<string, unknown>;
    expect(String(summaryData.contextId)).toMatch(/^v6w_/);
    expect(summary.savedTo).toBe(await fs.realpath(path.join(dir, "out", "notes.json")));
    expect(q!.stdout.length).toBeLessThan(Number(summary.bytes));
    const full = JSON.parse(await fs.readFile(path.join(dir, "out", "notes.json"), "utf8"));
    expect(full.ok).toBe(true);

    // 2. 参数文件写入（模拟 Agent 用脚本在本地生成修改，不经过上下文）
    const opsPath = path.join(dir, "ops.json");
    await fs.writeFile(
      opsPath,
      JSON.stringify({ trackIndex: 0, edits: [{ noteIndex: 0, number: 67 }] }),
    );
    const cmd = await cli([
      "command",
      "edit_notes",
      "--project",
      vprPath,
      "--context",
      String(summaryData.contextId),
      "--args-file",
      "ops.json",
      "--must-change",
    ]);
    expect(cmd?.exitCode).toBe(0);
    const cmdRes = parseStdout(cmd!.stdout);
    expect(cmdRes.ok).toBe(true);
    expect((cmdRes.data as Record<string, unknown>).snapshotId).toBeTruthy();
    // 默认紧凑 JSON
    expect(cmd!.stdout.trimEnd()).not.toContain("\n");

    // 3. 预检
    const review = await cli(["review", "preflight", "--project", "work.vpr"]);
    expect(review?.exitCode).toBe(0);
    expect(parseStdout(review!.stdout).ok).toBe(true);
  });

  it("stdin 参数、describe、错误路径与退出码", async () => {
    const { dir, freshRuntime } = await makeWorkspace();
    const cli = (argv: string[], extra: Parameters<typeof runCliCommand>[1] = {}) =>
      runCliCommand(argv, { runtime: freshRuntime(), cwd: dir, ...extra });

    const desc = await cli(["describe", "edit_notes", "--pretty"]);
    expect(desc?.exitCode).toBe(0);
    expect(desc!.stdout).toContain("\n  ");
    expect(parseStdout(desc!.stdout).ok).toBe(true);

    const overviewStdin = await cli(["query", "project_overview", "--args", "-"], {
      readStdin: async () => JSON.stringify({ projectPath: path.join(dir, "work.vpr") }),
    });
    expect(overviewStdin?.exitCode).toBe(0);
    expect((parseStdout(overviewStdin!.stdout).data as Record<string, unknown>).action).toBe("project_overview");

    const noCtx = await cli([
      "command",
      "edit_notes",
      "--project",
      "work.vpr",
      "--set",
      "trackIndex=0",
      "--set",
      'edits=[{"noteIndex":0,"number":60}]',
    ]);
    expect(noCtx?.exitCode).toBe(1);
    expect((parseStdout(noCtx!.stdout).error as Record<string, unknown>).code).toBe("CONTEXT_REQUIRED");

    const badJson = await cli(["query", "project_overview", "--args", "{projectPath:x}"]);
    expect(badJson?.exitCode).toBe(1);
    expect((parseStdout(badJson!.stdout).error as Record<string, unknown>).code).toBe("INVALID_ARGS");

    const badFlag = await cli(["query", "project_overview", "--nope"]);
    expect(badFlag?.exitCode).toBe(1);

    const badOp = await cli(["review", "nope"]);
    expect(badOp?.exitCode).toBe(1);
  });
});

/** 极简 stdio JSON-RPC 客户端（支持传入启动参数） */
class MiniMcpClient {
  private readonly proc;
  private buffer = "";
  private readonly pending = new Map<number, (msg: Record<string, unknown>) => void>();
  private nextId = 1;

  constructor(entryJs: string, argv: string[], env: Record<string, string>) {
    this.proc = spawn(process.execPath, [entryJs, ...argv], {
      env: { ...process.env, ...env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.proc.stdout.setEncoding("utf8");
    this.proc.stdout.on("data", (chunk: string) => {
      this.buffer += chunk;
      let idx: number;
      while ((idx = this.buffer.indexOf("\n")) !== -1) {
        const line = this.buffer.slice(0, idx).trim();
        this.buffer = this.buffer.slice(idx + 1);
        if (!line) continue;
        const msg = JSON.parse(line) as Record<string, unknown>;
        if (typeof msg.id === "number" && this.pending.has(msg.id)) {
          const resolve = this.pending.get(msg.id)!;
          this.pending.delete(msg.id);
          resolve(msg);
        }
      }
    });
  }

  request(method: string, params?: Record<string, unknown>): Promise<Record<string, unknown>> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP 请求超时: ${method}`));
      }, 8000);
      this.pending.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      this.proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params: params ?? {} })}\n`);
    });
  }

  notify(method: string): void {
    this.proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params: {} })}\n`);
  }

  async close(): Promise<void> {
    this.proc.kill();
    await new Promise((r) => setTimeout(r, 100));
  }
}

describe("v1.2: MCP 精简模式（--lite 单工具）", () => {
  it("只暴露一个 v6 工具，并通过它完成 describe → writeIntent → command", async () => {
    const { dir, vprPath } = await makeWorkspace();
    const entryJs = path.resolve(process.cwd(), "dist", "src", "index.js");
    const client = new MiniMcpClient(entryJs, ["--lite"], {
      V6MCP_STATE_DIR: path.join(dir, ".v6-bridge"),
    });

    try {
      await client.request("initialize", {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "vitest-lite", version: "0.1.0" },
      });
      client.notify("notifications/initialized");

      const list = await client.request("tools/list");
      const tools = (list.result as { tools: Array<{ name: string }> }).tools;
      expect(tools.map((t) => t.name)).toEqual(["v6"]);

      const call = async (args: Record<string, unknown>) => {
        const resp = await client.request("tools/call", { name: "v6", arguments: args });
        const text = (resp.result as { content: Array<{ text: string }> }).content[0]!.text;
        expect(text).not.toContain("\n");
        return JSON.parse(text) as Record<string, unknown>;
      };

      expect((await call({ tool: "describe" })).ok).toBe(true);

      const q = await call({
        tool: "query",
        action: "project_overview",
        contextMode: "writeIntent",
        args: { projectPath: vprPath },
        fields: ["contextId"],
      });
      expect(q.ok).toBe(true);
      const contextId = String((q.data as Record<string, unknown>).contextId);

      const edit = await call({
        tool: "command",
        action: "edit_notes",
        contextId,
        expectedEffect: "mustChange",
        args: { projectPath: vprPath, trackIndex: 0, edits: [{ noteIndex: 0, number: 69 }] },
      });
      expect(edit.ok).toBe(true);

      const bad = await call({ tool: "review", action: "nope" });
      expect(bad.ok).toBe(false);
    } finally {
      await client.close();
    }
  });
});

describe("Agent CLI safety and compact views", () => {
  it("refuses existing files, media and bridge state before dispatch", async () => {
    const { dir, vprPath, freshRuntime } = await makeWorkspace();
    const original = await fs.readFile(vprPath);
    const runtime = freshRuntime();
    await fs.writeFile(path.join(dir, "old.json"), "keep");
    for (const out of ["work.vpr", "new.wav", "old.json", ".v6-bridge/contexts.json"]) {
      const result = await runCliCommand(["query", "project_overview", "--project", vprPath,
        "--write", "--out", out], { runtime, cwd: dir });
      expect(result?.exitCode).toBe(1);
      expect(JSON.parse(result!.stdout).error.code).toBe("INVALID_ARGS");
    }
    expect(await fs.readFile(vprPath)).toEqual(original);
    expect(await fs.readFile(path.join(dir, "old.json"), "utf8")).toBe("keep");
    await expect(fs.access(path.join(runtime.config.stateDir, "contexts.json"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("preserves a committed edit when another writer wins the output race", async () => {
    const { dir, vprPath, freshRuntime } = await makeWorkspace();
    const runtime = freshRuntime();
    const q = await handleQuery(runtime, { action: "project_overview", contextMode: "writeIntent",
      args: { projectPath: vprPath } });
    if (!q.ok) throw new Error("query failed");
    const out = path.join(dir, "race.json");
    const record = runtime.watchStore.recordActiveProjectRevision.bind(runtime.watchStore);
    vi.spyOn(runtime.watchStore, "recordActiveProjectRevision").mockImplementationOnce(async (...args) => {
      await fs.writeFile(out, "keep");
      return record(...args);
    });
    const result = await runCliCommand(["command", "edit_notes", "--project", vprPath,
      "--context", String(q.data.contextId), "--set", "trackIndex=0", "--set",
      'edits=[{"noteIndex":0,"number":67}]', "--out", out], { runtime });
    expect(result?.exitCode).toBe(0);
    expect(JSON.parse(result!.stdout)).toMatchObject({ ok: true, data: { snapshotId: expect.any(String) },
      warnings: expect.arrayContaining([expect.stringContaining("请勿重复执行")]) });
    expect(await fs.readFile(out, "utf8")).toBe("keep");
  });

  it("rejects external saves during packing and releases the project lock", async () => {
    const { vprPath, freshRuntime } = await makeWorkspace();
    const runtime = freshRuntime();
    const q = await handleQuery(runtime, { action: "project_overview", contextMode: "writeIntent",
      args: { projectPath: vprPath } });
    if (!q.ok) throw new Error("query failed");
    const create = runtime.snapshotStore.createSnapshot.bind(runtime.snapshotStore);
    vi.spyOn(runtime.snapshotStore, "createSnapshot").mockImplementationOnce(async (...args) => {
      const result = await create(...args);
      await fs.writeFile(vprPath, "external save");
      return result;
    });
    await expect(handleCommand(runtime, { action: "edit_notes", contextId: String(q.data.contextId),
      args: { projectPath: vprPath, trackIndex: 0, edits: [{ noteIndex: 0, number: 67 }] } }))
      .rejects.toMatchObject({ code: "STALE_CONTEXT" });
    expect(await fs.readFile(vprPath, "utf8")).toBe("external save");
    const projectLock = getProjectLockPath(runtime.config.locksDir, vprPath);
    await expect(fs.access(projectLock)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fs.access(vprPath + ".v6-bridge.lock")).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("reports index failure as a warning after commit and revokes the token", async () => {
    const { vprPath, freshRuntime } = await makeWorkspace();
    const runtime = freshRuntime();
    const q = await handleQuery(runtime, { action: "project_overview", contextMode: "writeIntent",
      args: { projectPath: vprPath } });
    if (!q.ok) throw new Error("query failed");
    vi.spyOn(runtime.snapshotStore, "updateSnapshotAfterHash").mockRejectedValueOnce(new Error("index unavailable"));
    const result = await handleCommand(runtime, { action: "edit_notes", contextId: String(q.data.contextId),
      args: { projectPath: vprPath, trackIndex: 0, edits: [{ noteIndex: 0, number: 67 }] } });
    expect(result).toMatchObject({ ok: true, warnings: [expect.stringContaining("index unavailable")] });
    const db = JSON.parse(await fs.readFile(path.join(runtime.config.stateDir, "contexts.json"), "utf8"));
    expect(db.tokens).toEqual([]);
  });

  it("issuer respects external consumption and expiry without restarting", async () => {
    const { vprPath, freshRuntime } = await makeWorkspace();
    const runtime = freshRuntime();
    const issue = async () => {
      const q = await handleQuery(runtime, { action: "project_overview", contextMode: "writeIntent",
        args: { projectPath: vprPath } });
      if (!q.ok) throw new Error("query failed");
      return String(q.data.contextId);
    };
    const first = await issue();
    freshRuntime().contextGuard.consumeContext(first);
    await expect(runtime.contextGuard.verifyWriteContext(first, vprPath)).rejects.toMatchObject({ code: "STALE_CONTEXT" });
    const second = await issue();
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + runtime.config.contextTtlMinutes * 60000 + 1);
    try {
      await expect(runtime.contextGuard.verifyWriteContext(second, vprPath)).rejects.toMatchObject({ code: "STALE_CONTEXT" });
    } finally {
      clock.mockRestore();
    }
  });

  it("shrinks discovery and queries without losing write context or errors", async () => {
    const { dir, freshRuntime } = await makeWorkspace();
    const run = async (...args: string[]) => (await runCliCommand(args, { cwd: dir, runtime: freshRuntime() }))!.stdout;
    const list = await run("describe", "--list");
    expect(JSON.parse(list).data.v6_command).toContain("edit_notes");
    expect(list.length).toBeLessThan((await run("describe")).length);
    const brief = await run("describe", "edit_notes", "--brief");
    expect(JSON.parse(brief).data.args).toContain("edits");
    expect(brief.length).toBeLessThan((await run("describe", "edit_notes")).length);
    const args = ["query", "track_notes", "--project", "work.vpr", "--set", "trackIndex=0", "--write"];
    const summary = await run(...args, "--summary");
    expect(JSON.parse(summary).data.contextId).toMatch(/^v6w_/);
    expect(summary.length).toBeLessThan((await run(...args)).length);
    expect(JSON.parse(await run("describe", "unknown", "--brief")).ok).toBe(false);
  });

  it("keeps simultaneous CLI grants and allows only one writer for one revision", async () => {
    const { dir, stateDir, vprPath } = await makeWorkspace();
    const entry = path.resolve("dist/src/index.js");
    const run = async (...args: string[]) => {
      try {
        return JSON.parse((await promisify(execFile)(process.execPath, [entry, ...args, "--project", vprPath],
          { cwd: dir, env: { ...process.env, V6MCP_STATE_DIR: stateDir } })).stdout);
      } catch (err) {
        return JSON.parse((err as { stdout: string }).stdout);
      }
    };
    const grants = await Promise.all(Array.from({ length: 4 }, () => run("query", "project_overview", "--write")));
    const ids = grants.map(g => g.data.contextId);
    const stored = JSON.parse(await fs.readFile(path.join(stateDir, "contexts.json"), "utf8"));
    expect(stored.tokens.map((t: { contextId: string }) => t.contextId)).toEqual(expect.arrayContaining(ids));
    const writes = await Promise.all(ids.slice(0, 2).map((id, i) => run("command", "edit_notes", "--context", id,
      "--set", "trackIndex=0", "--set", "edits=" + JSON.stringify([{ noteIndex: 0, number: 67 + i }]))));
    expect(writes.filter(w => w.ok)).toHaveLength(1);
    expect(["BRIDGE_BUSY", "STALE_CONTEXT"]).toContain(writes.find(w => !w.ok).error.code);
  }, 30000);
});

describe("v1.2 hardening: centralized locks, stale recovery, stateDir & CLI safety", () => {
  it("auto-reclaims confirmed-dead PID lock, never steals live lock, and doctor --clean-locks cleans only stale locks", async () => {
    const { dir, vprPath, freshRuntime } = await makeWorkspace();
    const runtime = freshRuntime();
    const lockFile = getProjectLockPath(runtime.config.locksDir, vprPath);
    await fs.mkdir(runtime.config.locksDir, { recursive: true });

    // 1. 写入已退出进程（极高不可能存活 PID）的死锁，写入应自动两步安全回收
    const deadPid = 999999;
    await fs.writeFile(
      lockFile,
      JSON.stringify({
        pid: deadPid,
        startedAt: new Date(Date.now() - 60_000).toISOString(),
        host: os.hostname(),
        projectPath: vprPath,
        action: "batch",
      }),
    );
    const q = await handleQuery(runtime, {
      action: "project_overview",
      contextMode: "writeIntent",
      args: { projectPath: vprPath },
    });
    if (!q.ok) throw new Error("query failed");
    const edit = await handleCommand(runtime, {
      action: "edit_notes",
      contextId: String(q.data.contextId),
      args: { projectPath: vprPath, trackIndex: 0, edits: [{ noteIndex: 0, number: 65 }] },
    });
    expect(edit.ok).toBe(true);
    await expect(fs.access(lockFile)).rejects.toMatchObject({ code: "ENOENT" });

    // 2. 写入当前存活 PID 的锁：绝不抢锁，报错附带 owner 元数据
    await fs.writeFile(
      lockFile,
      JSON.stringify({
        pid: process.pid,
        startedAt: new Date().toISOString(),
        host: os.hostname(),
        projectPath: vprPath,
        action: "edit_notes",
      }),
    );
    const q2 = await handleQuery(runtime, {
      action: "project_overview",
      contextMode: "writeIntent",
      args: { projectPath: vprPath },
    });
    if (!q2.ok) throw new Error("query failed");
    await expect(
      handleCommand(runtime, {
        action: "edit_notes",
        contextId: String(q2.data.contextId),
        args: { projectPath: vprPath, trackIndex: 0, edits: [{ noteIndex: 0, number: 66 }] },
      }),
    ).rejects.toMatchObject({
      code: "BRIDGE_BUSY",
      details: { owner: { pid: process.pid, action: "edit_notes" } },
    });

    // 3. 另放一个死锁，验证 doctor --clean-locks 只清死锁不碰活锁
    const staleOtherLock = path.join(runtime.config.locksDir, "proj_deadbeefdeadbeef.lock");
    await fs.writeFile(
      staleOtherLock,
      JSON.stringify({ pid: deadPid, startedAt: new Date().toISOString(), host: os.hostname() }),
    );
    expect(inspectLocks(runtime.config.stateDir, runtime.config.locksDir)).toHaveLength(2);

    const docRes = await runCliCommand(["doctor", "--clean-locks", "--json"], {
      runtime,
      cwd: dir,
      configCandidatesOverride: [],
    });
    expect(docRes?.exitCode).toBe(0);
    const docJson = parseStdout(docRes!.stdout);
    const locksReport = (docJson.data as Record<string, unknown>).locks as {
      removed: string[];
      activeCount: number;
      staleCount: number;
    };
    expect(locksReport.removed).toContain(staleOtherLock);
    expect(locksReport.activeCount).toBe(1);
    await expect(fs.access(staleOtherLock)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fs.access(lockFile)).resolves.toBeUndefined();
    await fs.unlink(lockFile);
  });

  it("defers --out directory creation, blocks case-variant stateDir on Windows, expands review summary, and uses user-level default stateDir", async () => {
    const { dir, vprPath, freshRuntime } = await makeWorkspace();
    const runtime = freshRuntime();

    // 1. 失败命令不应提前建出 --out 父目录
    const missingDir = path.join(dir, "never-created");
    const failedOut = await runCliCommand(
      [
        "command",
        "edit_notes",
        "--project",
        vprPath,
        "--set",
        "trackIndex=0",
        "--set",
        'edits=[{"noteIndex":0,"number":66}]',
        "--out",
        path.join(missingDir, "res.json"),
      ],
      { runtime, cwd: dir },
    );
    expect(failedOut?.exitCode).toBe(1);
    await expect(fs.access(missingDir)).rejects.toMatchObject({ code: "ENOENT" });

    // 2. 尚未创建 stateDir 时，大小写变体路径在 Windows 上也必须被拦截
    if (process.platform === "win32") {
      const upperStateOut = await runCliCommand(
        ["query", "project_overview", "--project", vprPath, "--out", ".V6-BRIDGE/leak.json"],
        { runtime, cwd: dir },
      );
      expect(upperStateOut?.exitCode).toBe(1);
      expect((parseStdout(upperStateOut!.stdout).error as Record<string, unknown>).code).toBe("INVALID_ARGS");
    }

    // 3. review preflight --summary 展开关键计数；track_notes --fields slice --summary 仍保留切片摘要
    const pfSummary = await runCliCommand(
      ["review", "preflight", "--project", vprPath, "--summary"],
      { runtime, cwd: dir },
    );
    expect(pfSummary?.exitCode).toBe(0);
    const pfData = parseStdout(pfSummary!.stdout).data as { report: Record<string, unknown> };
    expect(typeof pfData.report.passed).toBe("boolean");
    expect(typeof pfData.report.errorCount).toBe("number");

    const sliceSummary = await runCliCommand(
      ["query", "track_notes", "--project", vprPath, "--set", "trackIndex=0", "--fields", "slice", "--summary"],
      { runtime, cwd: dir },
    );
    expect(sliceSummary?.exitCode).toBe(0);
    const slData = parseStdout(sliceSummary!.stdout).data as { slice: Record<string, unknown> };
    expect(slData.slice.trackIndex).toBe(0);
    expect(typeof slData.slice.returnedNotes).toBe("number");

    // 4. 默认 stateDir 位于稳定用户级目录（不依赖 cwd）
    const defDir = getDefaultStateDir();
    expect(path.isAbsolute(defDir)).toBe(true);
    expect(defDir).not.toBe(path.join(dir, ".v6-bridge"));

    // 5. 流式 SHA-256 与 readVprArchive 哈希一致
    const streamSha = await computeFileSha256(vprPath);
    const archive = await readVprArchive(vprPath);
    expect(streamSha).toBe(archive.sha256);

    // 6. CLI 子命令下 --full 不再被静默吞掉
    const entry = path.resolve("dist/src/index.js");
    const fullFlagRes = await promisify(execFile)(
      process.execPath,
      [entry, "query", "project_overview", "--project", vprPath, "--full"],
      { cwd: dir, env: { ...process.env, V6MCP_STATE_DIR: runtime.config.stateDir } },
    ).then(
      (r) => ({ code: 0, stdout: r.stdout }),
      (e: { code?: number; stdout?: string }) => ({ code: e.code ?? 1, stdout: e.stdout ?? "" }),
    );
    expect(fullFlagRes.code).toBe(1);
    expect((parseStdout(fullFlagRes.stdout).error as Record<string, unknown>).code).toBe("INVALID_ARGS");
  });
});

describe("v1.2 server primitives: noteFields, conditional tuning + dryRun, and field-level diff verification", () => {
  it("projects requested noteFields (including dotted aiExp.*) while preserving noteIndex and matching full output", async () => {
    const { vprPath, freshRuntime } = await makeWorkspace();
    const runtime = freshRuntime();

    const full = await handleQuery(runtime, {
      action: "track_notes",
      args: { projectPath: vprPath, trackIndex: 0, includeAiExp: true },
    });
    const projected = await handleQuery(runtime, {
      action: "track_notes",
      args: {
        projectPath: vprPath,
        trackIndex: 0,
        noteFields: ["duration", "lyric", "aiExp.vibratoFollowingDepth"],
      },
    });
    expect(full.ok && projected.ok).toBe(true);
    if (!full.ok || !projected.ok) return;

    const fullNotes = ((full.data.slice as { parts: Array<{ notes: Array<Record<string, unknown>> }> }).parts[0]!).notes;
    const projPart = (projected.data.slice as {
      parts: Array<{ noteFields: string[]; notes: Array<Record<string, unknown>> }>;
    }).parts[0]!;
    expect(projPart.noteFields).toEqual(["noteIndex", "duration", "lyric", "aiExp.vibratoFollowingDepth"]);
    expect(projPart.notes.length).toBe(fullNotes.length);

    for (let i = 0; i < fullNotes.length; i++) {
      const p = projPart.notes[i]!;
      const f = fullNotes[i]!;
      expect(Object.keys(p).sort()).toEqual(["aiExp", "duration", "lyric", "noteIndex"]);
      expect(p.noteIndex).toBe(f.noteIndex);
      expect(p.duration).toBe(f.duration);
      expect(p.lyric).toBe(f.lyric);
      expect(p.aiExp).toEqual({
        vibratoFollowingDepth: (f.aiExp as Record<string, number>).vibratoFollowingDepth,
      });
    }

    // 校验非法字段与 dense 互斥
    await expect(
      handleQuery(runtime, {
        action: "track_notes",
        args: { projectPath: vprPath, trackIndex: 0, noteFields: ["nope"] },
      }),
    ).rejects.toMatchObject({ code: "INVALID_ARGS" });
    await expect(
      handleQuery(runtime, {
        action: "track_notes",
        args: { projectPath: vprPath, trackIndex: 0, dense: true, noteFields: ["lyric"] },
      }),
    ).rejects.toMatchObject({ code: "INVALID_ARGS" });
  });

  it("supports conditional tune_ai_expression with dryRun preview, zero unintended edits, and expectedChangedFields check", async () => {
    const { vprPath, freshRuntime } = await makeWorkspace();
    const runtime = freshRuntime();

    // 先把第 0 个音符拉长到 960 tick，第 1 个音符保持短音 480 tick
    const q0 = await handleQuery(runtime, {
      action: "track_notes",
      contextMode: "writeIntent",
      args: { projectPath: vprPath, trackIndex: 0, includeAiExp: true },
    });
    if (!q0.ok) throw new Error("query failed");
    const prep = await handleCommand(runtime, {
      action: "edit_notes",
      contextId: String(q0.data.contextId),
      args: {
        projectPath: vprPath,
        trackIndex: 0,
        edits: [
          { noteIndex: 0, duration: 960 },
          { noteIndex: 1, duration: 240 },
        ],
      },
    });
    expect(prep.ok).toBe(true);
    if (!prep.ok) return;
    expect((prep.data.diff as { fieldChanges?: Record<string, number> }).fieldChanges).toMatchObject({
      duration: expect.any(Number),
    });

    const beforeSha = await computeFileSha256(vprPath);
    const beforeArchive = await readVprArchive(vprPath);
    const beforeNotes = (
      beforeArchive.sequence.tracks[0]!.parts[0] as { notes: Array<Record<string, unknown>> }
    ).notes;
    const expectedLongCount = beforeNotes.filter((n) => Number(n.duration) >= 720).length;
    expect(expectedLongCount).toBeGreaterThanOrEqual(1);
    expect(expectedLongCount).toBeLessThan(beforeNotes.length);

    const q1 = await handleQuery(runtime, {
      action: "project_overview",
      contextMode: "writeIntent",
      args: { projectPath: vprPath },
    });
    if (!q1.ok) throw new Error("query failed");
    const ctxId = String(q1.data.contextId);

    // 1. dryRun=true 预览：只命中 duration>=720 的音符，不改盘、不建快照、不消费 contextId
    const preview = await handleCommand(runtime, {
      action: "tune_ai_expression",
      contextId: ctxId,
      args: {
        projectPath: vprPath,
        trackIndex: 0,
        where: { minDuration: 720 },
        aiExpSet: { vibratoFollowingDepth: 0.78 },
        expectedChangedFields: ["aiExp.vibratoFollowingDepth"],
        dryRun: true,
      },
    });
    expect(preview.ok).toBe(true);
    if (!preview.ok) return;
    expect(preview.data.dryRun).toBe(true);
    expect(preview.data.contextIdPreserved).toBe(true);
    expect(await computeFileSha256(vprPath)).toBe(beforeSha);

    const previewDiff = preview.data.diff as {
      fieldChanges?: Record<string, number>;
      nonTargetFieldChanges?: Record<string, number>;
      byPart?: Array<{ trackIndex: number; partIndex: number; notesModified: number }>;
    };
    expect(previewDiff.fieldChanges).toEqual({ "aiExp.vibratoFollowingDepth": expectedLongCount });
    expect(previewDiff.nonTargetFieldChanges).toEqual({});
    expect(previewDiff.byPart?.[0]?.notesModified).toBe(expectedLongCount);

    // 2. 用同一个 contextId 正式提交，并验证未命中音符完全不变
    const commit = await handleCommand(runtime, {
      action: "tune_ai_expression",
      contextId: ctxId,
      args: {
        projectPath: vprPath,
        trackIndex: 0,
        where: { minDuration: 720 },
        aiExpSet: { vibratoFollowingDepth: 0.78 },
        expectedChangedFields: ["aiExp.vibratoFollowingDepth"],
      },
    });
    expect(commit.ok).toBe(true);
    if (!commit.ok) return;
    const commitDiff = commit.data.diff as {
      fieldChanges?: Record<string, number>;
      nonTargetFieldChanges?: Record<string, number>;
    };
    expect(commitDiff.fieldChanges).toEqual({ "aiExp.vibratoFollowingDepth": expectedLongCount });
    expect(commitDiff.nonTargetFieldChanges).toEqual({});

    const afterArchive = await readVprArchive(vprPath);
    const afterNotes = (
      afterArchive.sequence.tracks[0]!.parts[0] as { notes: Array<Record<string, unknown>> }
    ).notes;
    for (let i = 0; i < afterNotes.length; i++) {
      if (Number(beforeNotes[i]!.duration) >= 720) {
        expect((afterNotes[i]!.aiExp as Record<string, number>).vibratoFollowingDepth).toBe(0.78);
      } else {
        // 未命中音符与改前完全一致
        expect(afterNotes[i]).toEqual(beforeNotes[i]);
      }
    }

    // 3. 验证 expectedChangedFields 能精准揪出非目标字段变动
    const q2 = await handleQuery(runtime, {
      action: "project_overview",
      contextMode: "writeIntent",
      args: { projectPath: vprPath },
    });
    if (!q2.ok) throw new Error("query failed");
    const batchPreview = await handleCommand(runtime, {
      action: "batch",
      contextId: String(q2.data.contextId),
      args: {
        projectPath: vprPath,
        dryRun: true,
        expectedChangedFields: ["aiExp.amplitudeStart"],
        operations: [
          {
            action: "tune_ai_expression",
            args: {
              trackIndex: 0,
              aiExpSet: { amplitudeStart: 0.62, amplitudeEnd: 0.41 },
            },
          },
        ],
      },
    });
    expect(batchPreview.ok).toBe(true);
    if (!batchPreview.ok) return;
    const bDiff = batchPreview.data.diff as {
      fieldChanges?: Record<string, number>;
      nonTargetFieldChanges?: Record<string, number>;
    };
    expect(bDiff.fieldChanges?.["aiExp.amplitudeStart"]).toBe(afterNotes.length);
    expect(bDiff.nonTargetFieldChanges).toEqual({ "aiExp.amplitudeEnd": afterNotes.length });
  });
});
