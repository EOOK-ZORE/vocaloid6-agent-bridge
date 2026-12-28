# vocaloid6-agent-bridge

[English](README.md) | [简体中文](README_CN.md)

A safe, low-overhead project bridge for **VOCALOID6** (`.vpr` / VOCALOID:AI), exposing both an **Agent CLI** and a local **MCP (`stdio`)** server. Through lossless native `.vpr` round-tripping, optimistic & PID locking, tiered snapshots, server-side filtering, and a `File → Revert` hot-reload loop, it lets AI agents inspect, edit, and audit VOCALOID6 projects reliably.

[![CI](https://github.com/EOOK-ZORE/vocaloid6-agent-bridge/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/EOOK-ZORE/vocaloid6-agent-bridge/actions/workflows/ci.yml) ![platform](https://img.shields.io/badge/platform-Windows-green) ![runtime](https://img.shields.io/badge/Node.js-20.10%2B-blue) ![vpr](https://img.shields.io/badge/VPR-6.5.1%20verified-orange) ![license](https://img.shields.io/badge/license-MIT-blue)

> **Design Scope**: Decisions an agent naturally handles better—melody writing, harmony arrangement, lyric syllabification/readings, and subjective tuning aesthetics—are left to the agent instead of hardcoded rules. The bridge focuses strictly on **lossless `.vpr` I/O, protocol guardrails, atomic batch transactions, and objective QC**. See [docs/ideas-and-deferred.md](docs/ideas-and-deferred.md).

## Quick Start

### Requirements

- Windows with a local legitimate installation of **VOCALOID6 Editor** (verified baseline: `6.12.0.1` / `.vpr 6.5.1`)
- **Node.js 20.10+** (native Windows runtime; 3 lightweight runtime dependencies; no Python or WSL2 required)

### Install & Verify

```powershell
npm install
npm run build
npm link                          # Install global `vocaloid6-agent-bridge` command for use in any song folder
vocaloid6-agent-bridge doctor     # Check VOCALOID6, voicebanks, locks & MCP host registrations
```

### Choose an Access Mode

All three modes share one dispatch layer (`src/tools/dispatch.ts`) with identical optimistic locks, phoneme gates, and snapshots:

| Mode | Launch / Invocation | Always-on context | Best for |
| --- | --- | --- | --- |
| **Agent CLI** (recommended) | `vocaloid6-agent-bridge <tool> [action] ...` | 0 (`SKILL.md` loaded on demand) | Shell-capable agents (Antigravity, Claude Code, Codex, Cursor) |
| **Lite MCP** | `node dist/src/index.js --lite` (or `V6MCP_TOOL_PROFILE=lite`) | 1 `v6` tool | MCP-only chat clients (e.g. Claude Desktop) |
| **Full MCP** | `node dist/src/index.js` | 6 aggregated tools | MCP clients that benefit from per-role tool listings |

> **Note on MCP Overhead**: Registering an MCP server is not free—in hosts without lazy tool loading, its tool schemas stay in context even on unrelated tasks (~1,191 tokens for Full MCP vs. ~314 for Lite MCP), expand the tool list, and keep an extra background process running. If your agent has shell access, install **Skill + Agent CLI** only and **do not mount MCP redundantly**; reserve MCP (preferring `--lite`) for MCP-only hosts. See [docs/usage-guide.md](docs/usage-guide.md) for Skill installation, MCP JSON snippets, and workflow setup.

### Typical Editing Loop (Agent CLI)

```powershell
# 1. Project only needed fields and issue a write context (after pressing Ctrl+S in VOCALOID6)
vocaloid6-agent-bridge query track_notes --project song.vpr --set trackIndex=0 --set barStart=1 --set barEnd=8 --set 'noteFields=["noteIndex","pos","duration","lyric","aiExp.vibratoFollowingDepth"]' --write

# 2. Apply atomic batch writes (supports dryRun preview, where filters & expectedChangedFields checks)
vocaloid6-agent-bridge command batch --project song.vpr --context <contextId> --args-file ops.json --summary

# 3. Run static preflight & window-aware reload guidance (File → Revert in VOCALOID6 to audition in ~1s)
vocaloid6-agent-bridge review preflight --project song.vpr --summary
vocaloid6-agent-bridge editor open_or_reload --project song.vpr
```

Human shortcuts (all support `--json`):

```powershell
vocaloid6-agent-bridge doctor [--clean-locks]     # Inspect environment, voicebanks, stale locks & MCP configs
vocaloid6-agent-bridge inspect song.vpr           # Summarize a .vpr project or .svp/.mid score
vocaloid6-agent-bridge preflight song.vpr         # Static preflight (--min-pitch / --max-pitch / --strict)
vocaloid6-agent-bridge open song.vpr              # Launch VOCALOID6 or print Revert/Open guidance
```

> Windows PowerShell 5.1 strips double quotes from inline JSON passed to native programs; prefer `--args-file`, `--args -` (stdin), or `--set key=value`.

## Core Capabilities

- **Lossless `.vpr` 6.5.1 Core & Audio Tracks**: Full support for Classic (`type: 0`), Audio (`type: 1`, 16/24/32-bit PCM & 32-bit Float WAV anti-clipping import, resampling, mix controls & orphan asset cleanup), and VOCALOID:AI (`type: 2`) tracks; 100% pass-through preservation of unknown JSON fields and bundled audio with zero-recompression `STORE` packaging.
- **Concurrency Guards, Tiered Snapshots & Atomic `batch`**: Streaming SHA-256 `writeIntent` optimistic locks + centralized PID write locks (safe stale-lock recovery for confirmed-dead local PIDs); automatic lightweight `json_delta` snapshots + content-addressed `blobs/` deduplication for large audio projects; up to 50 operations per atomic `batch` with one-step `rollback`.
- **Server-Side Context Reduction (CLI & Pure MCP)**: `track_notes` supports `noteFields` projection (including dotted `aiExp.<key>`); `tune_ai_expression` supports `where` filters + `dryRun` preview; every mutation returns structured `diff.fieldChanges` / `byPart` / `nonTargetFieldChanges` to eliminate redundant post-write full reads.
- **Dual-Channel Voicebanks, Structure & Cross-Engine Interop**: Combines Windows registry discovery with template `.vpr` scanning to index voicebanks, Style preset dictionaries (`stylePresetID` / `midiEffects`), and comfort pitch ranges; supports Track/Part management, transpose, bounded curve transforms, low-friction `set_lyrics`, and bidirectional Synthesizer V (`.svp`) / MIDI (`.mid`) score exchange.
- **Objective QC & Window-Aware Reload**: `preflight` checks empty phonemes, overlaps, per-voicebank pitch ranges, unconverted kanji/polysyllabic English traps, and Japanese pronunciation hints; `wav_basic` measures BS.1770 LUFS/LRA, clipping, silence, and channel balance on watch-folder dry vocals; `open_or_reload` inspects window titles to distinguish `File → Revert` from `File → Open`.

## How It Works

Because VOCALOID6 exposes no public live scripting API, this bridge avoids DLL injection, voicebank decryption, or fragile GUI automation in favor of **lossless `.vpr` collaboration + `File → Revert` hot-reload + watch-folder audio QC**:

```
Agent (CLI / MCP stdio)
  ──► vocaloid6-agent-bridge (TypeScript)
        ├─ Optimistic + PID lock + tiered snapshot + atomic write ──► Working copy .vpr
        └─ Watch-folder listener + BS.1770 objective QC          ◄─── Manual export dry .wav
                                                                        ▲
  Working copy .vpr ── Open / File → Revert (~1s hot-reload) ────────► VOCALOID6 Editor
```

1. **Sync before editing**: Press `Ctrl+S` in VOCALOID6, then `query(..., writeIntent)` reads a bounded slice and binds a `contextId` to the file's SHA-256.
2. **Atomic write**: `command` validates the context and phoneme gate, archives a local snapshot, and atomically replaces the `.vpr`.
3. **1-second audition**: VOCALOID6 releases the file lock after loading—trigger `File → Revert` (tip: bind `FileRevertCommand` in `Preferences → Shortcuts`) to reload from disk immediately.
4. **Objective feedback**: Export dry vocals to `stateDir/watch/`; `review(wav_basic)` binds the WAV to the `.vpr` revision and reports loudness/clipping/silence metrics.

## Tool Surface

Bridge state lives in a stable user-level directory (`%LOCALAPPDATA%\vocaloid6-agent-bridge` on Windows, `~/.v6-bridge` elsewhere; override via `V6MCP_STATE_DIR`), sharing contexts, locks, voicebank caches, and snapshots across song folders without cluttering project directories.

| Tool | Responsibilities & Key Actions |
| --- | --- |
| `v6_status` | Local VOCALOID6 process & window title, indexed voicebanks & comfort ranges, Style dictionary, active project & watch folder |
| `v6_describe` | Compact action index (`--list`) or on-demand schema for a single action (`describe <action> [--brief]`) |
| `v6_query` | `project_overview`, `track_notes` (`noteFields`/`dense`), `query_curve`, `list_snapshots`, `inspect_score` |
| `v6_command` | `create_project`, `batch`, `add/edit/delete_notes`, `set_lyrics`, `set_voice/style/midi_effects/controllers`, `tune_ai_expression` (`where`/`dryRun`/`neutral`), `transform_curve`, `transpose`, track/part/audio-track ops, `import/export_score` (`.svp`/`.mid`), `import_template_voicebanks`, `configure_voicebank`, `rollback` |
| `v6_review` | `preflight` (static checks), `wav_basic` (BS.1770 dry-vocal QC), `watch_folder` (revision linking) |
| `v6_editor` | `bind_project`, `open_or_reload` (window-aware `Revert` / `Open` guidance), `revert_guide` |

- Outputs **compact JSON** by default (use `V6MCP_PRETTY_JSON=1` or `--pretty` to indent); CLI also supports `--summary` and `--out <new.json>` for writing full payloads outside bridge state.
- For mixed MCP + CLI workflows, set `V6MCP_PERSIST_CONTEXTS=1` on the MCP process and share `V6MCP_STATE_DIR`.

## Verified VOCALOID6 Constraints & Limitations

Confirmed on live **VOCALOID6 `6.12.0.1`** and enforced by bridge guardrails:

1. **Track `type` enum**: `0` = Classic, `1` = Audio (read-only against vocal edits), `2` = **VOCALOID:AI**.
2. **Non-empty `phoneme` gate**: `""`, `null`, or missing `phoneme` causes VOCALOID6 to **silently drop notes** with no error dialog; use `"a"` + `isProtected: false` for native `G2PAManager_*`, or lock `isProtected: true` for explicit phonemes and non-Japanese `"-"` sustain notes.
3. **G2PA input boundaries**: Raw Japanese kanji and Chinese hanzi fall back to `'a'`, and multi-syllable English words on a single note fall back to `'u:'`; agents should supply kana, split English syllables, or pinyin before writing.
4. **Turn-based workflow**: Without a live scripting API, the bridge cannot read editor selection, control playback, trigger native `Ctrl+Z`, or save/render on the user's behalf. Avoid saving in VOCALOID6 while a bridge write is running (use `rollback` to recover if states diverge).
5. **Clean repository**: Contains no VOCALOID6 binaries, voicebanks, activation data, or copyrighted audio.

## Development & Verification

```powershell
npm run check       # Run typecheck, build, full Vitest suite, smoke-doctor & hygiene checks
npm run typecheck   # Strict TypeScript type-checking
npm test            # Vitest unit & stdio MCP end-to-end tests
```

## Documentation

| Document | Contents |
| --- | --- |
| [usage-guide.md](docs/usage-guide.md) | Access mode selection, MCP overhead analysis, Skill/MCP setup & daily workflow ([中文](docs/usage-guide_CN.md)) |
| [prompt-cookbook.md](docs/prompt-cookbook.md) | Ready-to-use prompts for drafting, lyrics, AI expression tuning, QC & `.svp`/`.mid` exchange (简体中文) |
| [ideas-and-deferred.md](docs/ideas-and-deferred.md) | Design boundaries, rationale for removed modules, and deferred ideas (简体中文) |
| [SKILL.md](skills/vocaloid6-agent-bridge/SKILL.md) | Agent CLI quick guide & [workflow reference](skills/vocaloid6-agent-bridge/references/workflows.md) |
| [vpr-6.5.1-schema.md](docs/vpr-6.5.1-schema.md) | Verified VPR 6.5.1 archive format, track types, phoneme gate & parameters |
| [milestone-v1.2.md](docs/milestone-v1.2.md) | v1.2 lock hardening, token benchmarks & server-side context reduction |
| [cross-engine-workflow.md](docs/cross-engine-workflow.md) | Bidirectional `.svp` / `.mid` workflow with `synthv-agent-bridge` |
| [milestone-v1.0.0.md](docs/milestone-v1.0.0.md) | Early live-host findings & project history |
| [CHANGELOG.md](CHANGELOG.md) / [CONTRIBUTING.md](CONTRIBUTING.md) | Release history & contribution guardrails |

## Acknowledgements & License

Released under the **MIT License** (see [LICENSE](LICENSE)) as an independent, clean-room TypeScript implementation. Inspired by [`LinNew233/vocaloid6-mcp`](https://github.com/LinNew233/vocaloid6-mcp), [`SynthVCopilot/synthv-agent-bridge`](https://github.com/SynthVCopilot/synthv-agent-bridge), and [`N0zoM1z0/vocaloid-mcp`](https://github.com/N0zoM1z0/vocaloid-mcp).

VOCALOID and VOCALOID6 are trademarks or registered trademarks of Yamaha Corporation. This project is not affiliated with or endorsed by Yamaha Corporation.
