#!/usr/bin/env node
import path from "node:path";
import { fileURLToPath } from "node:url";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { runCliCommand } from "./cli.js";
import { BridgeRuntime } from "./runtime.js";
import { createVocaloid6McpServer, resolveServerProfile } from "./server.js";
import { BRIDGE_VERSION } from "./version.js";

async function main(): Promise<void> {
  const { profile, rest } = resolveServerProfile(process.argv.slice(2));
  const cliArgs = rest;
  const entryPath = path.resolve(fileURLToPath(import.meta.url));

  const cliResult = await runCliCommand(cliArgs, { entryPath });
  if (cliResult !== null) {
    if (cliResult.stdout) {
      process.stdout.write(cliResult.stdout);
    }
    if (cliResult.stderr) {
      process.stderr.write(cliResult.stderr);
    }
    if (cliResult.exitCode !== 0) {
      process.exitCode = cliResult.exitCode;
    }
    return;
  }

  const runtime = new BridgeRuntime();
  const server = createVocaloid6McpServer(runtime, { profile });
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error(
    `[vocaloid6-agent-bridge] MCP stdio server started (v${BRIDGE_VERSION}, VPR 6.5.1 baseline, ${profile} profile)`,
  );
}

main().catch((err) => {
  console.error("[vocaloid6-agent-bridge] Fatal startup error:", err);
  process.exit(1);
});
