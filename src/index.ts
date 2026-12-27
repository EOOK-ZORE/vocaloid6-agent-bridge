#!/usr/bin/env node
import path from "node:path";
import { fileURLToPath } from "node:url";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { BridgeRuntime } from "./runtime.js";
import { createVocaloid6McpServer } from "./server.js";
import { handleStatus } from "./tools/status.js";

async function runDoctor(): Promise<void> {
  const runtime = new BridgeRuntime();
  const status = await handleStatus(runtime, { includeUnindexedBuiltins: true });
  const jsonOnly = process.argv.includes("--json");

  if (jsonOnly || !status.ok) {
    process.stdout.write(`${JSON.stringify(status, null, 2)}\n`);
    return;
  }

  const entryPath = path.resolve(fileURLToPath(import.meta.url));
  const data = status.data as {
    bridge: { version: string; nodeVersion: string; stateDir: string; watchDir: string };
    editor: { installed: boolean; editorExe: string | null; editorVersion: string | null; isRunning: boolean; pids: number[] };
    voicebanks: { usableCount: number; total: number; items: Array<{ compID: string; name: string; usable: boolean; source: string }> };
    composerProvider: { defaultEngine: string; externalConfigured: boolean; externalUrl: string | null };
    watchFolder: { dir: string; wavCount: number };
  };

  const lines: string[] = [
    `=== vocaloid6-agent-bridge doctor (v${data.bridge.version}) ===`,
    `Node.js       : ${data.bridge.nodeVersion}`,
    `VOCALOID6     : ${data.editor.installed ? `Installed (${data.editor.editorVersion ?? "unknown"})` : "NOT FOUND"}`,
    `  Exe         : ${data.editor.editorExe ?? "-"}`,
    `  Running     : ${data.editor.isRunning ? `Yes (PID: ${data.editor.pids.join(", ")})` : "No"}`,
    `Voicebanks    : ${data.voicebanks.usableCount} usable / ${data.voicebanks.total} total`,
    ...data.voicebanks.items
      .filter((v) => v.usable)
      .map((v) => `  [OK] ${v.name} (${v.compID}) [${v.source}]`),
    `Composer      : ${data.composerProvider.defaultEngine}${data.composerProvider.externalUrl ? ` -> ${data.composerProvider.externalUrl}` : ""}`,
    `Watch Folder  : ${data.watchFolder.dir} (${data.watchFolder.wavCount} WAVs)`,
    `State Dir     : ${data.bridge.stateDir}`,
    "",
    "MCP Host Config Snippet:",
    JSON.stringify(
      {
        "vocaloid6-agent-bridge": {
          command: "node",
          args: [entryPath],
        },
      },
      null,
      2,
    ),
    "",
    "Tip: Run `npm run doctor -- --json` for machine-readable JSON output.",
  ];
  process.stdout.write(`${lines.join("\n")}\n`);
}

async function main(): Promise<void> {
  if (process.argv.includes("--doctor")) {
    await runDoctor();
    return;
  }

  const runtime = new BridgeRuntime();
  const server = createVocaloid6McpServer(runtime);
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("[vocaloid6-agent-bridge] MCP stdio server started (v1.0.0, VPR 6.5.1 baseline)");
}

main().catch((err) => {
  console.error("[vocaloid6-agent-bridge] Fatal startup error:", err);
  process.exit(1);
});
