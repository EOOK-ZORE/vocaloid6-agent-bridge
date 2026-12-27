# vocaloid6-agent-bridge

> A local, agent-native [Model Context Protocol (MCP)](https://modelcontextprotocol.io/) server for **VOCALOID6** (`.vpr` / VOCALOID:AI), designed for lossless project round-tripping, guarded editing, fast hot-reload iteration, and staged audio quality feedback.

> **Status**: Phase 0 — Initial repository & architecture planning (`v0.3` verified baseline against VOCALOID6 `6.12.0.1` / `.vpr` `6.5.1`).

---

## Core Design Principles

- **Native `.vpr` Lossless Round-Trip**: Full support for VOCALOID6 `type: 0` (Classic), `type: 1` (Audio, read-only protected), and `type: 2` (VOCALOID:AI) tracks, while transparently preserving unknown JSON fields and bundled audio assets.
- **Guarded Editing & Local Undo Stack**: Inspired by `synthv-agent-bridge`, uses a compact aggregated MCP tool surface, `readOnly` / `writeIntent` state fingerprinting (`contextId`), atomic disk writes, automatic snapshots, and one-step rollback.
- **Fast Hot-Reload Workflow**: Verified that VOCALOID6 holds no exclusive Windows file lock after loading and reloads external disk updates cleanly via `File → Revert` (`FileRevertCommand`).
- **G2PA-First Multi-Language Alignment**: Prioritized rollout (**Japanese → English → Chinese**), leveraging VOCALOID6's built-in `G2PAManager_*` via verified non-empty placeholder + `isProtected: false` rules (and explicit phoneme locking with `isProtected: true`).
- **Pragmatic Scope**: Keeps lightweight TypeScript composition scaffolding in early phases (with optional external model provider hooks), avoids fragile UI blind-clicking exports, and adds staged watch-folder audio QC (lightweight metrics first, then score-to-audio F0 pitch & timing deviation analysis).
- **Clean-Room & Compliant**: Respects Yamaha VOCALOID6 licensing boundaries (no DLL injection, no `.vtb2` decryption) and distributes no third-party voicebanks, binaries, or copyrighted song audio.

## Documentation

- [Project Plan & Verified V6.5.1 Baseline (简体中文)](docs/project-plan.md)

## Requirements (Planned)

- Windows with a legitimate local installation of **VOCALOID6 Editor**
- **Node.js 20.10+**
- Any standard `stdio` MCP host (Claude Code, Codex, Antigravity, Cursor, etc.)

## Acknowledgements

This is an independent, clean-room TypeScript implementation inspired by prior community exploration and engineering benchmarks:

- [`LinNew233/vocaloid6-mcp`](https://github.com/LinNew233/vocaloid6-mcp) — pioneering community exploration of VOCALOID6 MCP workflows.
- [`SynthVCopilot/synthv-agent-bridge`](https://github.com/SynthVCopilot/synthv-agent-bridge) — architectural inspiration for compact aggregated MCP tools, `writeIntent` optimistic concurrency guards, and clear responsibility boundaries.
- [`N0zoM1z0/vocaloid-mcp`](https://github.com/N0zoM1z0/vocaloid-mcp) (MIT) — engineering reference for Japanese mora alignment, preflight diagnostics, and objective audio quality loops.

VOCALOID and VOCALOID6 are trademarks or registered trademarks of Yamaha Corporation. This independent project is not affiliated with or endorsed by Yamaha Corporation.

## License

[MIT](LICENSE)
