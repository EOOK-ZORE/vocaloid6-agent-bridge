# vocaloid6-agent-bridge

[English](README.md) | [简体中文](README_CN.md)

A local [Model Context Protocol (MCP)](https://modelcontextprotocol.io/) server for **VOCALOID6** (`.vpr` / VOCALOID:AI). Through lossless native `.vpr` round-tripping, optimistic concurrency guards, and a `File → Revert` hot-reload workflow, it enables any `stdio` MCP host to safely draft, refine, and audit VOCALOID6 projects—bridging the gap left by VOCALOID6's lack of an official live scripting API and engineering-grade VOCALOID:AI MCP tooling.

[![CI](https://github.com/EOOK-ZORE/vocaloid6-agent-bridge/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/EOOK-ZORE/vocaloid6-agent-bridge/actions/workflows/ci.yml) ![status](https://img.shields.io/badge/status-v1.1.0%20Release-brightgreen) ![platform](https://img.shields.io/badge/platform-Windows-green) ![runtime](https://img.shields.io/badge/Node.js-20.10%2B-blue) ![vpr](https://img.shields.io/badge/VPR-6.5.1%20verified-orange) ![license](https://img.shields.io/badge/license-MIT-blue)

> **Current Status**: **Streamlined Core (v1.2 in progress)** — verified on live **VOCALOID6 `6.12.0.1`** with focus on lossless `.vpr` round-tripping, optimistic locking & tiered snapshots, atomic `batch` transactions, server-side `noteFields`/`where`/`diff` filtering, dual-channel voicebank/Style indexing, audio track & multi-part management, `.svp`/`.mid` score interop, static preflight & BS.1770 dry-vocal QC, window-aware reload guidance, and Agent CLI. Creative/rule-heavy modules better handled by the Agent itself (melody drafting, harmony generation, lyric syllabification, niche score XML, and experimental TS audio alignment) have been removed from runtime code and captured as ideas in [docs/ideas-and-deferred.md](docs/ideas-and-deferred.md).

## Core Features

- **Lossless `.vpr` Round-Tripping & Audio Track Management**: Native modeling of `type: 0` (Classic), `type: 1` (Audio, with anti-clipping 16-bit PCM WAV import, resampling, mix controls & orphan asset cleanup), and `type: 2` (VOCALOID:AI) tracks with 100% pass-through preservation of unknown JSON fields and bundled `Project/Audio/` assets
- **Guarded Editing, Tiered Snapshots & Atomic `batch` Transactions**: Read/write separation (`readOnly` / `writeIntent`) with streaming SHA-256 fingerprinting (`contextId`) and centralized PID locks, lightweight `json_delta` tiered snapshots + CAS audio blobs for large projects, single-`contextId` `batch` transactions (up to 50 steps), `dryRun` preview, `expectedChangedFields` diff verification, and one-step rollback
- **Dual-Channel Voicebank & Style Registry**: Automatic Windows registry discovery for installed third-party/extension V6 AI voicebanks, paired with single-file or recursive directory template `.vpr` scanning for built-in encrypted `.vtb2` voices, Style preset dictionaries (`stylePresetID` / `midiEffects`), and per-voicebank comfort pitch ranges
- **VOCALOID:AI Expression, Structure & Curve Tuning**: Support for all 12 note-level `aiExp` parameters (with `where` filters, `dryRun` preview, and `neutral` reset), `isAiVibratoEnabled`, part-level `VoiceColor(S5*)`, `Take`, `Breath`, `SingingSkill`, multi-part structural commands (`add_track`, `create_part`, `split_part`, `set_style`, `transpose`), and bounded range-based automation curve edits
- **Low-Friction Multilingual Lyrics & Cross-Engine Score Interop**: `set_lyrics` accepts Agent-prepared per-note arrays (`0`=JA, `1`=EN, `4`=ZH) while enforcing the non-empty `phoneme` gate, non-JA `"-"` lock, and AI `langIDs` sync; inspect/import/export support for native Synthesizer V (`.svp`) and standard MIDI (`.mid`)
- **Objective QC & Window-Aware CLI**: Static preflight checks (`preflight`) and watch-folder BS.1770 LUFS/LRA/clipping/silence QC (`wav_basic` / `watch_folder`), paired with `doctor` / `inspect` / `preflight` / `open` CLI subcommands and window-title-aware `File → Revert` guidance

### Aggregated Tool Surface

Inspired by [`synthv-agent-bridge`](https://github.com/SynthVCopilot/synthv-agent-bridge), capabilities are consolidated into 6 core MCP tools with just-in-time action schema discovery to keep context overhead low:

| Tool | Responsibility |
| --- | --- |
| `v6_status` | Inspect local VOCALOID6 environment, running instance state, registered voicebanks, active working copy, and watch-folder health |
| `v6_describe` | Return a compact capability index or on-demand parameter schema and constraints for a single `action` |
| `v6_query` | Bounded reads (track/bar slicing, field projection, compact views); `writeIntent` mode issues a fresh `contextId` |
| `v6_command` | Guarded atomic writes (drafting, editing notes/lyrics/AI parameters/curves, score import, snapshot rollback) |
| `v6_review` | Read-only static preflight checks (empty-phoneme guard, overlaps, range, unconverted kanji warnings) and watch-folder WAV objective QC |
| `v6_editor` | State-aware helper to open working copies in VOCALOID6 or guide a running instance to hot-reload via `File → Revert` |

### Three Access Modes (pick by client capability)

All three modes share one dispatch layer (`src/tools/dispatch.ts`), so optimistic locking, the phoneme gate, and snapshots behave identically:

| Mode | Launch | Always-on context | Best for |
| --- | --- | --- | --- |
| **Agent CLI** (recommended) | `node dist/src/index.js query/command/...` | 0 (SKILL.md loaded on demand) | Shell-capable agents: Antigravity, Claude Code, Codex, Cursor |
| **Lite MCP** | `node dist/src/index.js --lite` or `V6MCP_TOOL_PROFILE=lite` | 1 `v6` tool (~30% of full schema) | Chat clients that can only use MCP, e.g. Claude Desktop |
| **Full MCP** | `node dist/src/index.js` | 6 aggregated tools | Clients that benefit from per-responsibility tool listings |

- Both MCP profiles and the CLI return **compact JSON** by default (~30% fewer characters than indented output); set `V6MCP_PRETTY_JSON=1` or pass `--pretty` to indent.
- The default state directory lives at a stable user-level location (`%LOCALAPPDATA%\vocaloid6-agent-bridge` on Windows, `~/.v6-bridge` elsewhere; override with `V6MCP_STATE_DIR`), so running the global `vocaloid6-agent-bridge` command from any song directory shares contexts, voicebank caches, locks, and snapshots without cluttering project folders.
- Each CLI call is a separate process, so `writeIntent` contexts are persisted to `stateDir/contexts.json` (12h TTL, configurable via `V6MCP_CONTEXT_TTL_MINUTES`). Writes verify `.vpr` integrity via streaming SHA-256 and re-verify before atomic replacement.
- To mix modes (context from MCP, write via CLI), set `V6MCP_PERSIST_CONTEXTS=1` on the MCP process and share the same `V6MCP_STATE_DIR`.
- Both MCP and CLI benefit from server-side **`noteFields` projection**, conditional **`tune_ai_expression` (`where` + `dryRun`)**, and structured post-write **`diff.fieldChanges` / `byPart` / `nonTargetFieldChanges`** verification.

## How It Works

Unlike Synthesizer V Studio 2 Pro, VOCALOID6 provides no public live scripting API. Rather than DLL injection, voicebank decryption, or fragile UI blind-clicking, this project builds a reliable workflow around **lossless `.vpr` file collaboration + native `File → Revert` hot-reload + manual export watch-folder feedback**:

```
MCP Host (Claude Code / Codex / Antigravity)
  ──MCP stdio──► vocaloid6-agent-bridge (TypeScript)
                   ├─ Optimistic lock + snapshot + atomic write ──► Working copy .vpr
                   └─ Watch-folder listener + objective QC ◄────── Manual export dry .wav
                                                                     ▲
  Working copy .vpr ──Open / File→Revert hot-reload──► VOCALOID6 Editor
```

1. **Sync before editing**: Save in VOCALOID6 (`Ctrl+S`), then `v6_query(writeIntent)` reads the target bar slice and binds a `contextId` to the current file SHA-256
2. **Guarded write**: `v6_command` verifies fingerprint freshness, blocks invalid fields, archives a local snapshot, and atomically replaces the `.vpr` via a temporary file
3. **Fast audition**: Because VOCALOID6 holds no file lock after loading, triggering `File → Revert` (optionally bound to a custom shortcut via `FileRevertCommand`) reloads the updated project from disk in ~1 second without restarting the editor
4. **Objective QC loop**: Exporting dry vocals manually to the configured watch folder automatically links the WAV to the corresponding `.vpr` revision and returns structured acoustic diagnostics

## Requirements

- Windows with a legitimate local installation of **VOCALOID6 Editor**
- **Node.js 20.10+** (native Windows runtime; no WSL2 or Python/PyTorch required)
- Any standard `stdio` MCP host (Claude Code, Codex, Antigravity, Cursor, etc.)
- Verified host baseline: **VOCALOID6 Editor `6.12.0.1`** (`.vpr` format `6.5.1`)

## Verified Constraints & Pitfalls

Confirmed on a live **VOCALOID6 `6.12.0.1`** host; all implementation phases must enforce these invariants:

1. **Track `type` enum**: `0` = Classic VOCALOID track, `1` = Audio track, `2` = **VOCALOID:AI track** (not `1`)
2. **`phoneme` must never be `""`, `null`, or omitted**: VOCALOID6 opens the project without an error dialog, but **silently drops every note missing a valid non-empty `phoneme`**
3. **Automatic G2PA trigger rule**: Writing any non-empty placeholder string (e.g., `"a"`) with `isProtected: false` triggers VOCALOID6's built-in 5-language `G2PAManager_*` on load to recompute proper X-SAMPA phonemes; set `isProtected: true` when locking explicit overrides
4. **G2PA input boundaries**: Japanese kanji (e.g., `桜`) and Chinese hanzi (e.g., `你`) fall back to `'a'`; multi-syllable English words on a single note (e.g., `hello`) fall back to `'u:'`. Preprocessing must handle **Japanese kanji-to-kana, English syllabification, and Chinese hanzi-to-pinyin** before writing
5. **Multilingual scoping**: AI tracks declare enabled languages at the part level (`part.aiVoice.langIDs`: `0`=JA, `1`=EN, `4`=ZH) and switch per note via **note-level `langID`** within the same part; classic tracks are single-language at the part level (`part.voice.langID`)
6. **No file lock & single-instance behavior**: VOCALOID6 releases the `.vpr` handle immediately after load, allowing atomic disk replacement and clean reload via `File → Revert`. However, VOCALOID6 is single-instance—launching `VOCALOID6.exe <path>` while already running exits silently without switching or reloading the project, and cold launches may show a modal update prompt

## Roadmap

| Phase | Milestone | Status |
| --- | --- | --- |
| **Phase 0** | TypeScript repo scaffolding, dependency setup, VPR 6.5.1 schema spec, sanitized `.vpr` fixtures | Done |
| **Phase 1 (MVP)** | Lossless `.vpr` round-trip, 6 aggregated MCP tools, optimistic lock & snapshots, dual-channel voicebank index, Japanese drafting & basic editing | Done (v0.1.0) |
| **Phase 2** | Full V6 AI parameters (`aiExp` / `VoiceColor(S5*)` / `Take` / `Breath`) & range curves, fine Japanese alignment, English support, score import & harmony tracks | Done (v0.2.0, live V6 verified) |
| **Phase 3** | Static preflight diagnostics, watch-folder lightweight audio QC (duration/silence/clipping/LUFS), Chinese & multilingual singing, decoupled external composer hook | Done (v0.3.0, live trilingual V6 verified) |
| **Phase 4** | Score-to-audio alignment analysis (F0 pitch & timing deviation), Agent Skill guidelines, cross-engine workflow with `synthv-agent-bridge` | Done (v1.0.0) |
| **v1.1 (P0–P2)** | Audio track management & anti-clipping WAV import, native `.svp` importer, multi-part structural commands, tiered snapshots & `batch` tx, Style preset & comfort-range registry, window-aware `v6_editor`, and CLI subcommands | Done (v1.1.0) |

### Quick Start & Scripts

```powershell
npm install
npm run check       # Run typecheck, build, full test suite, smoke & hygiene checks
npm run typecheck   # Strict TypeScript type-checking
npm run build       # Compile to dist/
npm test            # Run Vitest unit & stdio MCP e2e tests
npm run doctor      # Inspect local VOCALOID6, voicebanks & MCP host config registrations
npm start           # Start MCP stdio server
```

Shortcuts for humans (all supporting `--json`; run `npm run build && npm link` once to invoke `vocaloid6-agent-bridge` from any folder):

```powershell
vocaloid6-agent-bridge doctor [--clean-locks]     # Environment, voicebanks, locks & MCP host config check
vocaloid6-agent-bridge inspect song.vpr           # Inspect .vpr overview or .svp/.mid scores
vocaloid6-agent-bridge preflight song.vpr         # Run static project preflight (--min-pitch / --max-pitch / --strict)
vocaloid6-agent-bridge open song.vpr              # Window-title-aware VOCALOID6 launch or Revert/Open guidance
```

Agent CLI (six-verb JSON interface sharing the same guards as MCP, exit code 0/1):

```powershell
# 1. Read projected note fields and issue a write context (or use --out to write full JSON outside bridge state)
vocaloid6-agent-bridge query track_notes --project song.vpr --set trackIndex=0 --set 'noteFields=["noteIndex","pos","duration","lyric","aiExp.vibratoFollowingDepth"]' --write
# 2. Apply atomic batch mutations (supports where filters, dryRun preview & expectedChangedFields verification)
vocaloid6-agent-bridge command batch --project song.vpr --context <contextId> --args-file ops.json --summary
# 3. Preflight and reload guidance
vocaloid6-agent-bridge review preflight --project song.vpr --summary
vocaloid6-agent-bridge editor open_or_reload --project song.vpr
```

Use `describe --list` for action names, `describe edit_notes --brief` for argument names, or omit the flag for full details. `--summary` returns a compact summary preserving context IDs, `diff` field counts, preflight counts, and warnings. `--out` only creates new JSON files outside bridge state (deferring directory creation until success). If saving the result fails after a committed write, stdout includes the full result and a warning—do not repeat the mutation.

Project writes are mutually exclusive via centralized metadata locks under `stateDir/locks/` (leaving song folders clean). Live locks are never stolen by age; locks left behind by confirmed-dead local PIDs are safely auto-reclaimed via atomic rename-then-unlink, and `vocaloid6-agent-bridge doctor --clean-locks` can inspect and clean stale locks on demand. Avoid saving in the editor during a write, since external editors do not honor bridge locks.

> Windows PowerShell 5.1 strips double quotes from inline JSON passed to native programs; prefer `--args-file`, `--args -` (stdin), or `--set key=value`.

## Known Limitations

- Because VOCALOID6 has no official live scripting API, editing follows a turn-based `Save → Atomic Write → Revert` cycle rather than live in-editor selection, viewport, playback, or native `Ctrl+Z` control
- Saving projects and exporting dry vocals remain explicit user actions in VOCALOID6; fragile GUI blind-clicking exports are intentionally out of scope
- Unsaved manual edits in VOCALOID6—or saving in VOCALOID6 without running `Revert` after an MCP write—can diverge memory and disk state (mitigated by working copies, `contextId` guards, and automatic local snapshots)
- This repository contains no VOCALOID6 binaries, voicebanks, activation data, or copyrighted audio

## Directory Structure

```
vocaloid6-agent-bridge/
├── .github/                  CI matrix workflow, issue/PR templates & Dependabot config
├── docs/
│   ├── cross-engine-workflow.md  Bidirectional collaboration guide with synthv-agent-bridge
│   ├── ideas-and-deferred.md     Design boundaries, removed-module rationale & deferred ideas
│   ├── milestone-v1.0.0.md   v1.0.0 summary, live workflow findings & v1.1 delivery status
│   ├── project-plan.md       Project plan & verified V6.12.0.1 / VPR 6.5.1 baseline (简体中文)
│   ├── prompt-cookbook.md    Prompt examples for drafting, tuning, multilingual & audio QC
│   └── vpr-6.5.1-schema.md   Verified VPR 6.5.1 format & guardrails specification
├── scripts/
│   └── ci-check.mjs          Repository hygiene & CLI --doctor smoke verification
├── skills/
│   └── vocaloid6-agent-bridge/SKILL.md  Agent CLI quick guide
├── src/
│   ├── index.ts              CLI / MCP stdio entry
│   ├── cli.ts                MCP host registration diagnostics & doctor / preflight / inspect / open CLI
│   ├── server.ts             McpServer registering the 6 aggregated tools
│   ├── runtime.ts            Runtime container, active project binding & unified error envelope
│   ├── config.ts             Externalized environment, ZIP policy & state directory config
│   ├── version.ts            Single-source package version loader
│   ├── types/                VPR 6.5.1 schema-tolerant & protocol types
│   ├── vpr/                  Lossless ZIP archive, audio tracks, structural edits, phoneme gate & diff
│   ├── guard/                Optimistic SHA-256 context guard & tiered local snapshot/CAS rollback store
│   ├── voicebanks/           Dual-channel registry (Windows registry + template/Style/comfort-range cache)
│   ├── tuning/               VOCALOID:AI 12-param aiExp, where filters, midiEffects & bounded range curves
│   ├── score/                Native .svp & standard MIDI (.mid) import and SMF MIDI export
│   ├── review/               Static preflight diagnostics & watch-folder BS.1770 objective QC
│   ├── editor/               Window-title-aware VOCALOID6 launcher & File → Revert/Open guidance
│   └── tools/                v6_status / v6_describe / v6_query / v6_command / v6_review / v6_editor
├── tests/                    Vitest unit tests, stdio MCP e2e tests & sanitized .vpr fixture
├── CHANGELOG.md              Release history
├── CONTRIBUTING.md           Local verification workflow & VPR 6.5.1 guardrails
├── package.json              Node.js 20+ ESM package config
├── tsconfig.json             Strict TypeScript compiler config
├── vitest.config.ts          Vitest config
└── LICENSE                   MIT License
```

## Documentation

| Document | Contents |
| --- | --- |
| [ideas-and-deferred.md](docs/ideas-and-deferred.md) | Scope boundaries and deferred ideas for drafting, harmony, lyric rules & audio alignment |
| [milestone-v1.2.md](docs/milestone-v1.2.md) | v1.2 development progress, token benchmarks and next steps (简体中文) |
| [milestone-v1.0.0.md](docs/milestone-v1.0.0.md) | v1.0.0 milestone summary, live workflow findings, and v1.1+ roadmap backlog (简体中文) |
| [project-plan.md](docs/project-plan.md) | Full background, scope boundaries, architecture, 8-module breakdown, phased acceptance criteria, and live V6 findings (简体中文) |
| [vpr-6.5.1-schema.md](docs/vpr-6.5.1-schema.md) | Verified VPR 6.5.1 archive structure, track types, phoneme gate, `aiExp` and `midiEffects` reference |
| [cross-engine-workflow.md](docs/cross-engine-workflow.md) | Bidirectional score exchange & collaboration workflow with `synthv-agent-bridge` |
| [prompt-cookbook.md](docs/prompt-cookbook.md) | Ready-to-use prompt examples for drafting, tuning, multilingual singing, and deep audio QC |
| [SKILL.md](skills/vocaloid6-agent-bridge/SKILL.md) | Agent CLI quick guide with separate [shortcut and tuning workflows](skills/vocaloid6-agent-bridge/references/workflows.md) |
| [CHANGELOG.md](CHANGELOG.md) | Release history and upcoming v1.1+ planned changes |
| [CONTRIBUTING.md](CONTRIBUTING.md) | Local verification workflow, VPR 6.5.1 guardrails, and contribution guidelines |

## Acknowledgements & License

Released under the **MIT License** (see [LICENSE](LICENSE)) as an independent, clean-room TypeScript implementation. Architecture and workflow ideas were inspired by:

- [`LinNew233/vocaloid6-mcp`](https://github.com/LinNew233/vocaloid6-mcp) — pioneering community exploration of VOCALOID6 MCP workflows
- [`SynthVCopilot/synthv-agent-bridge`](https://github.com/SynthVCopilot/synthv-agent-bridge) — benchmark design for compact aggregated MCP tools, `writeIntent` optimistic locks, and clear responsibility boundaries
- [`N0zoM1z0/vocaloid-mcp`](https://github.com/N0zoM1z0/vocaloid-mcp) (MIT) — engineering reference for Japanese mora alignment, preflight diagnostics, and objective audio quality loops

VOCALOID and VOCALOID6 are trademarks or registered trademarks of Yamaha Corporation. This independent open-source project is not affiliated with or endorsed by Yamaha Corporation.
