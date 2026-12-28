import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

/**
 * 轻量 stdio JSON-RPC 客户端，直接与真实编译后的 dist/src/index.js 通信，验证 MCP 协议闭环。
 */
class StdioMcpClient {
  private readonly proc;
  private buffer = "";
  private readonly pending = new Map<number, (msg: Record<string, unknown>) => void>();
  private nextId = 1;

  constructor(entryJs: string, env: Record<string, string>) {
    this.proc = spawn(process.execPath, [entryJs], {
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
        const id = msg.id;
        if (typeof id === "number" && this.pending.has(id)) {
          const resolve = this.pending.get(id)!;
          this.pending.delete(id);
          resolve(msg);
        }
      }
    });
  }

  request(method: string, params?: Record<string, unknown>): Promise<Record<string, unknown>> {
    const id = this.nextId++;
    const payload = { jsonrpc: "2.0", id, method, params: params ?? {} };
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP 请求超时: ${method}`));
      }, 8000);
      this.pending.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      this.proc.stdin.write(`${JSON.stringify(payload)}\n`);
    });
  }

  notify(method: string, params?: Record<string, unknown>): void {
    this.proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params: params ?? {} })}\n`);
  }

  async close(): Promise<void> {
    this.proc.kill();
    await new Promise((r) => setTimeout(r, 100));
  }
}

describe("MCP stdio 真实子进程端到端集成测试", () => {
  it("完成 initialize、列出全部 6 个聚合工具并跑通起稿 → writeIntent → 编辑 → 预检闭环", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "v6bridge-mcp-e2e-"));
    tempDirs.push(dir);
    const projectPath = path.join(dir, "e2e_song.vpr");
    const entryJs = path.resolve(process.cwd(), "dist", "src", "index.js");

    const client = new StdioMcpClient(entryJs, {
      V6MCP_STATE_DIR: path.join(dir, ".v6-bridge"),
    });

    try {
      const init = await client.request("initialize", {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "vitest-e2e", version: "0.1.0" },
      });
      expect((init.result as Record<string, unknown>).serverInfo).toMatchObject({
        name: "vocaloid6-agent-bridge",
      });
      client.notify("notifications/initialized");

      // 1. tools/list 检查全部 6 个聚合工具
      const listResp = await client.request("tools/list");
      const tools = ((listResp.result as { tools: Array<{ name: string }> }).tools).map((t) => t.name);
      expect(tools.sort()).toEqual([
        "v6_command",
        "v6_describe",
        "v6_editor",
        "v6_query",
        "v6_review",
        "v6_status",
      ]);

      const callTool = async (name: string, args: Record<string, unknown>) => {
        const resp = await client.request("tools/call", { name, arguments: args });
        const content = (resp.result as { content: Array<{ text: string }> }).content;
        return JSON.parse(content[0]!.text) as Record<string, unknown>;
      };

      // 2. v6_describe
      const desc = await callTool("v6_describe", { action: "edit_notes" });
      expect(desc.ok).toBe(true);

      // 3. v6_command(create_project) + add_notes
      const created = await callTool("v6_command", {
        action: "create_project",
        args: {
          projectPath,
          bpm: 120,
          voice: "BLPN54Z9CDYTPLCB",
        },
      });
      expect(created.ok).toBe(true);

      const q0 = await callTool("v6_query", {
        action: "project_overview",
        contextMode: "writeIntent",
        args: { projectPath },
      });
      expect(q0.ok).toBe(true);
      const addRes = await callTool("v6_command", {
        action: "add_notes",
        contextId: String((q0.data as Record<string, unknown>).contextId),
        args: {
          projectPath,
          trackIndex: 0,
          notes: [
            { pos: 0, duration: 480, number: 64, lyric: "さ", phoneme: "a", isProtected: false },
            { pos: 480, duration: 480, number: 66, lyric: "く", phoneme: "a", isProtected: false },
          ],
        },
      });
      expect(addRes.ok).toBe(true);

      // 4. v6_query(track_notes, writeIntent)
      const query = await callTool("v6_query", {
        action: "track_notes",
        contextMode: "writeIntent",
        args: { projectPath, trackIndex: 0 },
      });
      expect(query.ok).toBe(true);
      const contextId = (query.data as Record<string, unknown>).contextId as string;
      expect(contextId.startsWith("v6w_")).toBe(true);

      // 5. v6_command(edit_notes)
      const edit = await callTool("v6_command", {
        action: "edit_notes",
        contextId,
        expectedEffect: "mustChange",
        args: {
          projectPath,
          trackIndex: 0,
          edits: [{ noteIndex: 0, number: 67, lyric: "は", phoneme: "a", isProtected: false }],
        },
      });
      expect(edit.ok).toBe(true);
      expect((edit.data as Record<string, unknown>).snapshotId).toBeTruthy();

      // 6. v6_review(preflight)
      const review = await callTool("v6_review", {
        operation: "preflight",
        args: { projectPath },
      });
      expect(review.ok).toBe(true);
      const report = (review.data as { report: { passed: boolean; errorCount: number } }).report;
      expect(report.passed).toBe(true);
      expect(report.errorCount).toBe(0);
    } finally {
      await client.close();
    }
  });
});
