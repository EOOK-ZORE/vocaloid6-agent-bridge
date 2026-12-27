---
name: vocaloid6-agent-bridge
description: 通过 vocaloid6-agent-bridge（Agent CLI 或 MCP）安全地起稿、微创精修、多语种对齐、和声编排并客观质检 VOCALOID6 (.vpr / VOCALOID:AI) 工程。
---

# VOCALOID6 Agent Bridge

优先使用 CLI，无需同时挂载 MCP。以下 PowerShell 示例从仓库根目录运行，首次使用先 npm run build。跨进程保持同一工作目录或固定 V6MCP_STATE_DIR。

```powershell
$b = 'dist/src/index.js'
node $b describe --list
node $b describe edit_notes --brief
```

已知动作时跳过目录。需要类型和约束时用 describe <动作>。起稿、歌词、AI 调教、和声、回滚和 WAV 质检按需查阅 [工作流](references/workflows.md)。

## 修改已有工程

先确认用户已在 V6 中 Ctrl+S。按小节读取目标切片，先看摘要。以下路径和区间按任务替换。

```powershell
node $b query track_notes --project song.vpr --set trackIndex=0 --set barStart=1 --set barEnd=4 --write --out tmp/notes.json
node $b command batch --project song.vpr --context $id --args-file ops.json --summary
node $b review preflight --project song.vpr
node $b editor open_or_reload --project song.vpr
```

- 将查询返回的 data.contextId 赋给 $id。用脚本读新建的 JSON，按 describe batch 生成 ops.json。避免整段回传或逐音符调用。小查询可用 --fields 或 --set dense=true。
- --out 只用状态目录外的新 .json 路径。--summary 仅返回摘要。检查 ok 与 warnings，已成功的操作不要重试。STALE_CONTEXT 或 BRIDGE_BUSY 时等写入结束，再读最新切片重新规划。
- 禁止给音频轨写人声。phoneme 不得为空，普通音符用 "a" 和 isProtected=false，指定读音或中英文延音 "-" 时锁定 isProtected=true。
- 根据窗口指引提示用户对当前目标执行 File → Revert，其他情况用 File → Open。
- 仅支持 MCP 时用 Lite 的 v6(tool, action, args)，查询设 contextMode=writeIntent，命令带 contextId。完整 MCP 保留 v6_query 等六个工具。
