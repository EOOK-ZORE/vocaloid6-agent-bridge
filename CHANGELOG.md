# Changelog

All notable changes to `vocaloid6-agent-bridge` will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Planned (v1.1+)
- Audio track (`type: 1`) import/management with automatic 32-bit float → 16-bit PCM anti-clipping conversion and track mixer controls (`volume`, `panpot`, `mute`, `solo`)
- Native Synthesizer V (`.svp`) score importer preserving note groups as named VPR parts and common phoneme overrides
- Multi-part structural operations (`create_part`, `split_part`, `set_style`, `transpose`) and cross-part routing (`partIndex: "all"`)
- JSON-only delta snapshots for audio-heavy `.vpr` projects, faster ZIP audio packaging, and atomic `batch` mutations
- Template scanner extension for caching voicebank Style preset GUIDs (`styleName` / `stylePresetID`)
- Window-title-aware `v6_editor` reload guidance on Windows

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
