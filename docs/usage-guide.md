# Usage Guide & Access Mode Selection

[English](usage-guide.md) | [简体中文](usage-guide_CN.md)

This guide explains **how to choose between Agent CLI, Lite MCP, and Full MCP**, why adding an MCP server is not always free for an AI agent, and how to set up and operate `vocaloid6-agent-bridge` smoothly alongside VOCALOID6 Editor.

---

## 1. Why Agent CLI First? (Understanding MCP Overhead)

All three access modes share the same dispatch layer, optimistic locking, `phoneme` gate, and tiered snapshots. The real difference is **how much overhead each mode adds to your AI agent**.

Adding an MCP server is not zero-cost:

1. **Always-on tool schema overhead (even on unrelated tasks)**
   - Once registered in an MCP host, the server's tool definitions are typically injected into every turn of every conversation—even when you are writing code or chatting about something unrelated to music (unless your host supports lazy/on-demand MCP tool loading).
   - Measured with `o200k_base` in [milestone-v1.2.md](milestone-v1.2.md): **Full MCP** costs ~`1,191` tokens of tool schemas, **Lite MCP** costs ~`314` tokens, while **Skill + Agent CLI** costs **`0` always-on tokens** (`SKILL.md` is loaded only when you actually work on a VOCALOID6 project).
2. **Tool-list bloat, routing distraction, and extra background processes**
   - Every additional MCP server expands the agent's tool surface and spawns another local child process. Across a workspace with many MCP servers, a crowded tool list can degrade tool selection accuracy and slow down host startup.
3. **Avoid mounting both Skill + CLI and MCP at the same time**
   - If your agent already has shell access and the bridge Skill, registering the MCP server as well adds tool-surface noise with no capability gain.
   - Worse, the agent may alternate between CLI and MCP calls; unless the MCP process sets `V6MCP_PERSIST_CONTEXTS=1` and shares the same `V6MCP_STATE_DIR`, `contextId` tokens issued by one side will not be recognized by the other.
4. **Large payload return cost vs. local script processing**
   - Tool schemas are only the smaller part of the bill; the biggest context consumer is **raw note arrays entering chat history**. In the v1.2 benchmark on a 625-note project, naive full-track reads before and after editing consumed ~`233k` tokens over MCP versus ~`4.2k` tokens via CLI `--out` + a local summary script.
   - **Important nuance**: v1.2 added server-side context reduction (`noteFields` projection, `where` filters + `dryRun`, and structured `diff` summaries) that benefits pure MCP hosts too. For routine targeted edits, Lite MCP + server-side filtering is already lean. However, whenever you need full-song custom statistics, batch cross-track audits, or Python/Node audio analysis against reference WAVs, **Agent CLI + local scripts** remains dramatically lighter and more capable.

### Quick Decision Table

| Your Agent Host | Recommended Mode | Should you register MCP? |
| --- | --- | --- |
| Shell-capable agent (Antigravity, Claude Code, Codex, Cursor, Windsurf, Gemini CLI) | **Skill + Agent CLI** | **No** — avoid unnecessary always-on overhead and duplicate tool paths |
| MCP-only chat client without shell access (e.g. Claude Desktop) | **Lite MCP (`--lite`)** | **Yes** — exposes only 1 `v6` tool to minimize schema footprint |
| MCP-only client where UI tool separation or model routing works better with distinct tools | **Full MCP** | **Yes** — exposes 6 role-grouped tools (`v6_status` .. `v6_editor`) |

---

## 2. Mode A: Skill + Agent CLI Setup (Recommended)

### Step 1: Build and link the global command

```powershell
npm install
npm run build
npm link
vocaloid6-agent-bridge doctor
```

`npm link` exposes `vocaloid6-agent-bridge` globally so the agent can invoke it from any song folder without hardcoding repository paths.

### Step 2: Install the Skill for your agent

Copy (or symlink) the repository's `skills/vocaloid6-agent-bridge/` folder—containing [SKILL.md](../skills/vocaloid6-agent-bridge/SKILL.md) and [references/workflows.md](../skills/vocaloid6-agent-bridge/references/workflows.md)—into your host's skills directory. For example:

- **Cross-agent skills folder**: `%USERPROFILE%\.agents\skills\vocaloid6-agent-bridge`
- **Host-specific skills folder**: copy `skills/vocaloid6-agent-bridge/` to the skills path used by Claude Code, Codex, Cursor, or Antigravity.

Once the Skill is installed and `vocaloid6-agent-bridge doctor` passes, **you do not need to register an MCP entry**.

### PowerShell 5.1 Tip

Windows PowerShell 5.1 strips double quotes from inline JSON arguments passed to native executables. When calling CLI commands manually or from an agent:

- Prefer `--args-file ops.json` or `--args -` (stdin) for complex payloads.
- Use `--set key=value` for simple parameters (e.g. `--set trackIndex=0 --set barStart=1 --set barEnd=8`).

---

## 3. Mode B: MCP (`stdio`) Setup (Only When Needed)

Use MCP only if your host cannot run shell commands (or you explicitly prefer MCP integration).

### Option 1: Lite MCP (Recommended for MCP hosts)

Exposes a single `v6(tool, action, args)` tool (~`314` tokens) with full access to `noteFields`, `where`, `dryRun`, and `diff`:

```json
{
  "mcpServers": {
    "vocaloid6-agent-bridge": {
      "command": "node",
      "args": [
        "C:/path/to/vocaloid6-agent-bridge/dist/src/index.js",
        "--lite"
      ]
    }
  }
}
```

> You can also set `"env": { "V6MCP_TOOL_PROFILE": "lite" }` instead of passing `--lite`.

### Option 2: Full MCP (6 tools)

Omit `--lite` to expose `v6_status`, `v6_describe`, `v6_query`, `v6_command`, `v6_review`, and `v6_editor`:

```json
{
  "mcpServers": {
    "vocaloid6-agent-bridge": {
      "command": "node",
      "args": [
        "C:/path/to/vocaloid6-agent-bridge/dist/src/index.js"
      ]
    }
  }
}
```

### Verify Registration

Run `vocaloid6-agent-bridge doctor` to verify MCP config syntax, compiled entry paths, and whether entries are enabled across common host config files (Claude Desktop, Claude Code, Antigravity, Cursor, VS Code, Windsurf, Gemini CLI).

### Mixing MCP + CLI (Only if explicitly required)

If you intentionally share a workflow between MCP and CLI, enable persistent contexts on the MCP server and ensure both sides use the same `stateDir`:

```json
{
  "mcpServers": {
    "vocaloid6-agent-bridge": {
      "command": "node",
      "args": [
        "C:/path/to/vocaloid6-agent-bridge/dist/src/index.js",
        "--lite"
      ],
      "env": {
        "V6MCP_PERSIST_CONTEXTS": "1"
      }
    }
  }
}
```

If you later switch back to pure Skill + CLI, remove or disable the `vocaloid6-agent-bridge` entry from your MCP config so the host no longer pays always-on schema and process overhead.

---

## 4. Daily Human–Agent Workflow with VOCALOID6

### One-Time VOCALOID6 Shortcut Setup (~1s Hot-Reload)

1. Open **VOCALOID6 Editor** → `Preferences` → `Shortcuts`.
2. Search for **`FileRevertCommand`**.
3. Bind a convenient shortcut (for example, `Ctrl+Shift+R`).

### Turn-Based Editing Loop

1. **Save in VOCALOID6 (`Ctrl+S`)** before asking the agent to inspect or edit the project.
2. **Give a concrete instruction** (see [prompt-cookbook.md](prompt-cookbook.md) for ready-to-use prompts—from creating a draft and splitting lyrics to conditional AI expression tuning and cross-engine `.svp`/`.mid` conversion).
3. **Hot-reload & audition**: After the bridge writes atomically, press your `FileRevertCommand` shortcut (or `File → Revert`) in VOCALOID6 to reload from disk in ~1 second. If VOCALOID6 is currently open to a different project, follow the bridge's `File → Open` prompt instead.
4. **Instant rollback**: Not happy with the result? Ask the agent to run `rollback` to restore the pre-edit snapshot.
5. **Dry-vocal objective QC (optional)**: Export a dry vocal WAV to the bridge watch folder (default `%LOCALAPPDATA%\vocaloid6-agent-bridge\watch` on Windows) and ask the agent to run `wav_basic` for BS.1770 LUFS/LRA, clipping, silence, and channel balance diagnostics.

---

## 5. Key Environment Variables & Troubleshooting

### Common Environment Variables

| Variable | Default | Purpose |
| --- | --- | --- |
| `V6MCP_STATE_DIR` | `%LOCALAPPDATA%\vocaloid6-agent-bridge` (Windows) / `~/.v6-bridge` | Shared directory for snapshots, locks, voicebank cache, watch folder, and persisted contexts |
| `V6MCP_TOOL_PROFILE` | `full` | Set `lite` for single-tool MCP mode (overridden by CLI `--lite` / `--full`) |
| `V6MCP_PERSIST_CONTEXTS` | `false` | Set `1` on MCP servers when sharing `contextId` tokens with CLI calls |
| `V6MCP_PRETTY_JSON` | `false` | Set `1` to pretty-print JSON output (compact JSON is default to save tokens) |
| `V6MCP_WATCH_DIR` | `<stateDir>/watch` | Custom watch folder for exported dry-vocal `.wav` files |
| `V6MCP_EDITOR_EXE` | Auto-detected | Override path to `VOCALOID6.exe` if installed in a non-standard location |
| `V6MCP_PROJECT_PATH` | Unset | Optional default `.vpr` path bound on startup |
| `V6MCP_MAX_SNAPSHOTS` | `30` | Maximum local snapshots retained per project |
| `V6MCP_AUDIO_ZIP_COMPRESSION` | `STORE` | Packaging strategy for `Project/Audio/*` entries (`STORE` or `DEFLATE_FAST`) |

### Common Issues

- **`STALE_CONTEXT`**: The `.vpr` file changed on disk since the write context was issued (for example, you pressed `Ctrl+S` again or another write completed). Re-read a small slice with `--write` / `writeIntent` and retry.
- **`BRIDGE_BUSY` or stale lock after a crash**: Wait for an active write to finish. Confirmed-dead local PID locks are recovered automatically; you can also inspect or clean dead locks manually with `vocaloid6-agent-bridge doctor --clean-locks`.
- **Silent missing notes in VOCALOID6**: Never bypass the non-empty `phoneme` rule. Regular notes should keep `"a"` with `isProtected: false` so native `G2PAManager_*` computes phonemes; explicit phonemes or non-Japanese sustain `"-"` notes must set `isProtected: true`.
- **Voicebanks missing from `status`**: Built-in `.vtb2` voicebanks without registry metadata can be indexed by saving a minimal template `.vpr` in VOCALOID6 and running `import_template_voicebanks`.
