# Changelog

All notable changes to `vocaloid6-agent-bridge` will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added
- **Server-side diff verification, note field projection, and conditional tuning**:
  - `computeSequenceDiff` now reports project-wide `fieldChanges`, changed-only `byPart` breakdowns, `trackLevelChanges`, and optional `nonTargetFieldChanges` (via `expectedChangedFields`) so callers can verify zero unintended edits without re-reading full note lists.
  - `track_notes` supports `noteFields` (including dotted `aiExp.<key>` paths while always preserving `noteIndex`).
  - `tune_ai_expression` supports `where` filtering (`minDuration`/`maxDuration`, `minPitch`/`maxPitch`, `lyricIn`/`lyricNotIn`/`lyricPattern`, `langID`, `isProtected`, `isAiVibratoEnabled`, and `aiExp` range predicates) with zero impact on unmatched notes; both `tune_ai_expression` and `batch` support `dryRun: true` in-memory preview without writing disk, creating snapshots, or consuming `contextId`.
- **Centralized metadata locks & stale-lock recovery**: Project write locks now live in `stateDir/locks/proj_<hash>.lock` (keeping user project folders clean), store `pid`/`startedAt`/`host`/`projectPath`/`action` metadata, never steal live locks by age, and safely auto-reclaim confirmed-dead local PIDs via atomic rename-then-unlink. `doctor` now inspects locks and supports `--clean-locks`.
- On-demand Skill reference (`references/workflows.md`), global CLI-first `SKILL.md`, CLI discovery via `describe --list` and `describe <action> --brief`, and expanded `--summary` views (`slice`, `diff`, `preflight`, `wav_basic`).
- **Agent CLI (`src/cli.ts`, `src/tools/dispatch.ts`)**: New `status` / `describe` / `query` / `command` / `review` / `editor` subcommands alongside human shortcuts (`doctor` / `preflight` / `inspect` / `open`), sharing the same guarded dispatcher as MCP. Supports `--args-file`, `--args @file`, `--args -` (stdin), inline JSON, `--set key=value`, `--project`, `--context`, `--write`, `--must-change`, `--fields`, and safe `--out <file>` creation outside bridge state (deferred directory creation, Windows case-insensitive boundary checks, and post-commit warning fallback).
- **Cross-process write contexts (`src/guard/context.ts`)**: `ContextGuard` persists `writeIntent` tokens to `stateDir/contexts.json` (atomic tmp+rename with Windows transient-error retry and `.tmp` cleanup, 12h TTL via `V6MCP_CONTEXT_TTL_MINUTES`). Enabled automatically for the CLI, opt-in for MCP via `V6MCP_PERSIST_CONTEXTS=1`.
- **Lite MCP profile (`src/server.ts`)**: `--lite` or `V6MCP_TOOL_PROFILE=lite` registers a single `v6` tool (`tool` enum + `action` + `args`), shrinking the always-on `tools/list` payload by ~74% for MCP-only chat clients.

### Changed
- **Default state directory**: Moved default `stateDir` from `./.v6-bridge` to a stable user-level directory (`%LOCALAPPDATA%\vocaloid6-agent-bridge` on Windows, `~/.v6-bridge` elsewhere; override with `V6MCP_STATE_DIR`) so global CLI / Skill invocations share voicebank cache, snapshots, locks, and contexts across project folders.
- **Streaming SHA-256 & reduced large-VPR I/O**: `computeFileSha256` now streams via `fs.createReadStream`, and guarded mutations verify token metadata before reading the archive once and reusing `archive.sha256` for initial optimistic lock checks (while keeping streaming re-verification in `beforeReplace`).
- MCP and CLI responses are now compact JSON by default (~30% fewer characters); set `V6MCP_PRETTY_JSON=1` or pass `--pretty` for indented output.
- CLI flags `--full` / `--lite` are now only consumed when starting the MCP stdio server and are no longer silently stripped from CLI subcommands.
- **Streamlined `set_lyrics` & `tune_ai_expression` (`src/tools/command.ts`, `src/tuning/ai-params.ts`)**: `set_lyrics` now directly accepts Agent-prepared per-note `lyrics` arrays (`string | { lyric, phoneme?, isProtected?, langID? }`) while keeping the non-empty `phoneme` gate, non-JA `"-"` lock, and AI `langIDs` sync; `tune_ai_expression` keeps only `preset: "neutral"` for mechanical reset and leaves tuning values to explicit `aiExpSet` / `aiExpDelta` + `where` filters.

### Removed
- **Rule-heavy / creative modules moved out of runtime code** (rationale and deferred design ideas documented in [docs/ideas-and-deferred.md](docs/ideas-and-deferred.md)):
  - Removed built-in melody drafting & external HTTP composer provider (`src/compose/`, `compose_draft`, `V6MCP_EXTERNAL_COMPOSER_*`).
  - Removed fixed-interval harmony generator (`src/harmony/`, `generate_harmony`).
  - Removed server-side lyric syllabification / kanji / pinyin rule engine (`src/lyrics/`, `prepare_lyrics`) and dropped the `pinyin-pro` runtime dependency.
  - Removed subjective AI expression presets (`natural_ballad`, `bright_pop`, `breathy_intimate`, `dramatic_chorus`).
  - Removed low-frequency XML score parsers (`src/score/musicxml.ts`, `src/score/vsqx.ts`), focusing score interop on `.svp` and `.mid`.
  - Removed experimental pure-TS `score_audio_align` (`src/review/score-audio-align.ts`), keeping `preflight`, `wav_basic` (BS.1770), and `watch_folder`.

## [1.1.0] - 2026-12-28

### Added (v1.1 P0 — Complete Cover & Multi-Part Production Loop)
- **Audio Track Management (`src/vpr/audio-track.ts`)**: Added `add_audio_track`, `remove_audio_track`, and `set_track_mix` actions supporting 16/24/32-bit PCM & 32-bit IEEE Float WAV conversion to native 16-bit PCM with automatic peak anti-clipping, linear resampling, millisecond `region.end` calculation, orphan `Project/Audio/*.wav` pruning, and faster WAV ZIP packing (`DEFLATE level 1`).
- **Native Synthesizer V (`.svp`) Importer (`src/score/svp.ts`)**: Added zero-dependency `.svp` parser to `inspect_score` and `import_score`, preserving multi-section note groups as non-overlapping named VPR parts, mapping safe Japanese phoneme overrides (`w a`, `o`, `M`, `N\`, `Sil`), and optionally importing linked instrumental/reference audio tracks with anti-clipping protection. Fixed default `import_score` handling of `"-"` extensions and Japanese sokuon `"っ"` (`Sil`).
- **Structural Commands & Multi-Part Routing (`src/vpr/structure.ts`)**: Added `add_track`, `delete_track`, `create_part`, `rename_part`, `split_part`, `delete_part`, `set_style`, and `transpose`; upgraded `tune_ai_expression`, `set_midi_effects`, `generate_harmony`, and `score_audio_align` to support `partIndex: "all"` and automatic cross-part bar routing.

### Added (v1.1 P1 — Large-Project Performance, Batch Transactions & Tuning Precision)
- **Tiered Snapshots, Audio ZIP Policy & Atomic `batch` (`src/guard/snapshot.ts`, `src/vpr/archive.ts`, `src/tools/command.ts`)**: Upgraded `SnapshotStore` to automatically write lightweight `json_delta` sequence snapshots + SHA-256 audio manifests for audio-heavy `.vpr` projects, deduplicating removed/changed audio into content-addressed `blobs/` with automatic GC on eviction; defaulted audio ZIP entries to `STORE` (configurable via `V6MCP_AUDIO_ZIP_COMPRESSION=DEFLATE_FAST`) and eliminated redundant double-packing; added the `batch` composite transaction command to execute up to 50 guarded mutations atomically under one `contextId`.
- **Template Directory Scanner & Style Preset Dictionary (`src/voicebanks/registry.ts`, `src/vpr/structure.ts`, `src/tools/status.ts`)**: Extended `import_template_voicebanks` to scan a single `.vpr` or recursively scan a project directory, collecting and caching `styleName / stylePresetID / midiEffects` alongside voicebank `compID`s; wired cached Style presets across `set_style` (with optional `applyMidiEffects: true`), `add_track`, `create_part`, `import_score`, and `v6_status`.
- **Japanese Singing Pronunciation Hints & Per-Voicebank Comfort Range Preflight (`src/review/preflight.ts`, `src/voicebanks/registry.ts`)**: Added `info`-level preflight advisories for unlocked Japanese particles (`は`/`へ`) and O-row long-vowel trailing `う` (e.g., `しょう`/`ような`), plus per-voicebank comfort pitch range validation backed by built-in voicebank profiles and the new `configure_voicebank` command.

### Added (v1.1 P2 — Window-Aware Editor Guidance & CLI Diagnostics)
- **Window-Title-Aware `v6_editor` (`src/editor/vocaloid6.ts`, `src/tools/editor.ts`)**: Added UTF-8 Windows `MainWindowTitle` detection for running `VOCALOID6.exe` processes (with `tasklist.exe` fallback), distinguishing `target_open` (with unsaved `*` warning and `File → Revert` guidance), `other_project_open` / `untitled_open` (`File → Open` guidance to prevent misleading `Revert`), and `unknown`; surfaced `activeWindowTitle` in `v6_status` and `revert_guide`.
- **MCP Host Registration Self-Check & Lightweight CLI Subcommands (`src/cli.ts`, `src/index.ts`)**: Enhanced `doctor` / `--doctor` to automatically inspect common MCP host config files (Antigravity, Gemini CLI, Claude Desktop, Claude Code, Cursor, VS Code, Windsurf, plus `--config <path>`) for missing/disabled/mismatched registrations; added `preflight <file.vpr>` (with `--strict` exit-code gating), `inspect <file.vpr|score>`, and `open <file.vpr>` CLI subcommands with `--json` output while keeping default zero-arg MCP `stdio` startup unchanged.

### Changed
- **Unified Version Source & Repository Hygiene (`src/version.ts`, `.github/dependabot.yml`, `.github/workflows/ci.yml`)**: Consolidated runtime, CLI, and MCP server version reporting to read directly from `package.json`; upgraded `zod` to `^4.6.7` and GitHub Actions (`actions/checkout`, `actions/setup-node`) to `v7`; grouped Dependabot updates and pinned `@types/node` / `typescript` / `vitest` major upgrades to keep branch noise low and Node 20/22 LTS type safety intact.

## [1.0.0] - 2026-12-27

### Added
- **Phase 0 (Foundation)**: Independent TypeScript (ESM, Node.js 20+) repository, MIT license, VPR `6.5.1` schema specification ([docs/vpr-6.5.1-schema.md](docs/vpr-6.5.1-schema.md)), and sanitized multi-track `.vpr` regression fixtures.
- **Phase 1 (MVP Core)**:
  - Lossless `.vpr` ZIP archive reader/writer preserving unknown JSON fields and `Project/Audio/` assets, with strict non-empty `phoneme` write gate (`assertValidPhonemeGate`).
  - Optimistic concurrency guard (`writeIntent` + SHA-256 `contextId`), local pre-write snapshot archive, atomic file replacement, structured diffs, and one-step `rollback`.
  - Dual-channel voicebank discovery (Windows registry scan + template `.vpr` cache import for built-in `.vtb2` voices).
  - Pure-TypeScript structured melody drafting (`compose_draft`), Japanese mora preprocessing with G2PA triggering, and state-aware VOCALOID6 launcher / `File → Revert` reload guidance.
- **Phase 2 (AI Expression & Score Workflows)**:
  - Note-level 12-parameter `aiExp` tuning, presets, long-note vibrato, and part-level `midiEffects` (`VoiceColor(S5*)`, `Breath`, `Take`, `SingingSkill`, `RobotVoice`).
  - Bounded range curve operations (`query_curve`, `transform_curve`: `replace`, `ramp`, `offset`, `smooth`, `clear`).
  - Fine Japanese alignment (mora/sokuon/melisma) and English multi-syllable alignment with protected `"-"` extensions.
  - Read-only score inspection (`inspect_score`) and monophonic cleaned import (`import_score`) for MIDI, MusicXML, and VSQX, plus diatonic harmony AI track generation (`generate_harmony`).
- **Phase 3 (Multilingual & Watch-Folder QC)**:
  - Chinese hanzi-to-pinyin alignment (`pinyin-pro` + custom polyphone overrides) and in-part JA/EN/ZH trilingual singing via note-level `langID`.
  - 11-category static project preflight (`preflight`).
  - Watch-folder WAV monitoring linked to `.vpr` revisions and lightweight BS.1770 loudness / silence / clipping / channel balance QC (`wav_basic`).
  - Pluggable external HTTP composer provider interface with graceful fallback to built-in drafting.
- **Phase 4 (Deep Alignment QC & Cross-Engine Ecosystem)**:
  - Score-to-audio alignment diagnostics (`score_audio_align`) using YIN F0 contour and amplitude envelope to detect pitch deviations (cents + IQR confidence), timing onset/offset shifts (ms), and missing notes.
  - Standard SMF Format 1 MIDI export (`export_score`) with tempo, time signature, and UTF-8 lyrics for bidirectional collaboration with `synthv-agent-bridge`.
  - Consolidated 6-tool MCP server (`v6_status`, `v6_describe`, `v6_query`, `v6_command`, `v6_review`, `v6_editor`), `--doctor` environment check, companion Agent Skill ([skills/vocaloid6-agent-bridge/SKILL.md](skills/vocaloid6-agent-bridge/SKILL.md)), cross-engine guide, and prompt cookbook.
  - Comprehensive Vitest unit & real `stdio` MCP end-to-end test suite (7 test files, 25 tests passing) and live VOCALOID6 `6.12.0.1` verification.
