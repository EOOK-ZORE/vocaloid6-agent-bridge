import { promisify } from "node:util";
import { execFile, spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { vi, afterEach, describe, expect, it } from "vitest";
import { runCliCommand } from "../src/cli.js";
import { BridgeRuntime } from "../src/runtime.js";
import { handleCommand } from "../src/tools/command.js";
import { handleQuery } from "../src/tools/query.js";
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

    const lyrics = await cli(["query", "prepare_lyrics", "--args", "-"], {
      readStdin: async () => JSON.stringify({ text: "さくら" }),
    });
    expect(lyrics?.exitCode).toBe(0);
    expect((parseStdout(lyrics!.stdout).data as Record<string, unknown>).unitCount).toBe(3);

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

    const badJson = await cli(["query", "prepare_lyrics", "--args", "{text:x}"]);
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
