---
name: vocaloid6-agent-bridge
description: 通过 vocaloid6-agent-bridge（Agent CLI 或 MCP）安全地起稿、微创精修、多语种对齐、和声编排并客观质检 VOCALOID6 (.vpr / VOCALOID:AI) 工程。
---

# VOCALOID6 Agent Bridge

具备终端权限的 Agent 优先使用全局命令 `vocaloid6-agent-bridge`（在仓库执行 `npm run build && npm link` 即可在任意音乐工程目录调用；未全局安装时可用 `node <repo>/dist/src/index.js`）。状态目录默认位于用户级目录（Windows 为 `%LOCALAPPDATA%\vocaloid6-agent-bridge`，其他平台为 `~/.v6-bridge`），可用 `V6MCP_STATE_DIR` 覆盖，跨工程目录保持凭证、声库缓存与快照互通。

```powershell
vocaloid6-agent-bridge describe --list
vocaloid6-agent-bridge describe tune_ai_expression --brief
```

已知动作时跳过目录。需要类型和约束时用 `describe <动作>`。起稿、歌词、AI 调教、和声、回滚和 WAV 质检按需查阅 [工作流](references/workflows.md)。

## 修改已有工程

先确认用户已在 V6 中 `Ctrl+S`。优先用服务端筛选（`noteFields`）、条件批量调教（`where` + `dryRun`）与服务端差异统计（`expectedChangedFields`）把大块音符数据留在服务端；仅需本地脚本做复杂自定义加工时再用 `--out`。

```powershell
# 1. 按需投影字段并签发写凭证（或直接用 project_overview --write 获取 contextId）
vocaloid6-agent-bridge query track_notes --project song.vpr --set trackIndex=0 --set barStart=1 --set barEnd=8 --set 'noteFields=["noteIndex","pos","duration","lyric","aiExp.vibratoFollowingDepth"]' --write

# 2. 规则明确时直接条件预览（dryRun=true 不写盘、不耗凭证）再正式落盘
vocaloid6-agent-bridge command batch --project song.vpr --context $id --args-file ops.json --summary

# 3. 复杂脚本加工时把完整结果落盘到状态目录外的新 .json
vocaloid6-agent-bridge query track_notes --project song.vpr --set trackIndex=0 --write --out tmp/notes.json

# 4. 体检与热重载指引
vocaloid6-agent-bridge review preflight --project song.vpr --summary
vocaloid6-agent-bridge editor open_or_reload --project song.vpr
```

- 将查询返回的 `data.contextId` 赋给 `$id`。`batch` / `tune_ai_expression` 写完后会返回 `diff.fieldChanges`、`diff.byPart` 与可选 `diff.nonTargetFieldChanges`，无需再全量回读核对。
- `--out` 只用状态目录外的新 `.json` 路径。`--summary` 仅返回紧凑摘要（含 `contextId`、`diff` 与 `preflight` 计数）。检查 `ok` 与 `warnings`，已成功的操作不要重试。
- 遇到 `STALE_CONTEXT` 或 `BRIDGE_BUSY` 时等写入结束再重读最新切片；异常退出残留死锁会自动按 PID 探活回收，也可用 `vocaloid6-agent-bridge doctor --clean-locks` 巡检清理。
- 禁止给音频轨写人声。`phoneme` 不得为空，普通音符用 `"a"` 且 `isProtected=false`，指定读音或中英文延音 `"-"` 时锁定 `isProtected=true`。
- 根据窗口指引提示用户对当前目标执行 `File → Revert`，其他情况用 `File → Open`。
- 仅支持 MCP 时用 Lite 的 `v6(tool, action, args)`（同样支持 `noteFields`、`where`、`dryRun` 与 `expectedChangedFields`）；完整 MCP 保留 `v6_query` 等六个工具。
