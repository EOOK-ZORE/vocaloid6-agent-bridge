# v1.2 开发进展、Token 实测与后续计划

当前为开发分支，尚未发布。具备终端权限的 Agent 优先使用 [Skill + CLI](../skills/vocaloid6-agent-bridge/SKILL.md)。MCP 默认保留六工具接口，提供 `--lite` 单工具入口。

## 已完成

### 接入层与 CLI / Skill
- **Agent CLI 与双轨分工**：保留面向人类的快捷子命令（`doctor` / `preflight` / `inspect` / `open`）与面向 Agent 的统一六动词 JSON 接口（`status` / `describe` / `query` / `command` / `review` / `editor`）。通过 `describe --list`、`describe <action> --brief` 和 `--summary`（支持 `slice`、`diff`、`preflight`、`wav_basic` 摘要展开）控制返回量。
- **全局 Skill 与用户级默认状态目录**：[SKILL.md](../skills/vocaloid6-agent-bridge/SKILL.md) 改为默认调用全局命令 `vocaloid6-agent-bridge`（配合 `npm link`），不再假设必须位于源码仓库根目录；详细调教说明拆至[按需参考页](../skills/vocaloid6-agent-bridge/references/workflows.md)。默认 `stateDir` 改为稳定用户级目录（Windows 为 `%LOCALAPPDATA%\vocaloid6-agent-bridge`，其他平台为 `~/.v6-bridge`，仍支持 `V6MCP_STATE_DIR` 覆盖），跨工程目录执行 CLI 时凭证、声库缓存与快照自动互通，不污染音乐工程文件夹。
- **`--out` 安全写入**：仅允许新建状态目录外（含 Windows 大小写与 junction/symlink 归一化校验）的新 `.json` 文件，且延迟至操作成功后才建父目录，命令失败不留空目录。操作已成功但结果文件写出失败时保留成功结果并附警告，防止客户端重复写入。

### 跨进程并发守卫、死锁自愈与大工程 IO 优化
- **集中式元数据锁与死锁自愈**：工程写锁统一存放在 `stateDir/locks/proj_<hash>.lock`（不污染用户 `.vpr` 目录、避开网盘同步干扰），锁内记录 `pid` / `startedAt` / `host` / `projectPath` / `action` 元数据。绝不凭锁龄超时强抢活锁；仅在 `process.kill(pid, 0)` 确认本机持有进程已退出（`ESRCH`）时通过两步原子回收（`rename → unlink`）自动解除死锁。`doctor` 新增锁巡检，`doctor --clean-locks` 可安全清理确认已死 PID 的残留锁。
- **持久化凭证并发加固**：`contexts.json` 读写补充 Windows `EPERM`/`EBUSY`/`EACCES` 短暂重试与失败 `.tmp` 清理；校验合法动作后才加锁，避免错误参数触发建锁。
- **大伴奏工程流式 SHA-256 与减半 IO**：`computeFileSha256` 改为 `fs.createReadStream` 流式计算；写前乐观锁首步校验拆分为先验令牌、单次 `readVprArchive` 读盘后直接复用其 SHA-256 核对，避免数百 MB 含伴奏 `.vpr` 重复整盘读入内存；`beforeReplace` 替换前继续走流式二次校验防打包期间外部保存覆盖。

### 服务端上下文减负三件套（CLI 与纯 MCP 双向受益）
- **服务端写前后字段级差异核对**：`computeSequenceDiff` 升级返回全工程 `fieldChanges`（如 `aiExp.amplitudeStart: 625`）、仅含变动 Part 的 `byPart` 明细与 `trackLevelChanges`；支持可选 `expectedChangedFields` 检出 `nonTargetFieldChanges`，无需写后再全量回读核对。
- **音符内部字段筛选（`noteFields`）**：`track_notes` 支持 `noteFields`（含点分 `aiExp.<key>` 如 `aiExp.vibratoFollowingDepth`），始终保留稳定定位字段 `noteIndex`，与全量投影一致。
- **按条件批量调教与 `dryRun` 预览**：`tune_ai_expression` 支持 `where` 条件过滤（`minDuration` / `maxDuration` / `minPitch` / `maxPitch` / `lyricIn` / `lyricNotIn` / `lyricPattern` / `langID` / `isProtected` / `isAiVibratoEnabled` / `aiExp` 区间阈值），未命中音符严格零改动；`tune_ai_expression` 与 `batch` 均支持 `dryRun: true` 内存预览（零打包、零快照、零写盘、保留 `contextId` 供确认后直接复用）。

### 核心边界瘦身与去堆料
- 移除替 Agent 写死创意/语言规则或低 ROI 的外围模块：`compose_draft`（含外部作曲 Provider）、`generate_harmony`、`prepare_lyrics`（及 `pinyin-pro` 依赖）、主观 AI 曲风预设、MusicXML/VSQX 解析器与实验性纯 TS `score_audio_align`；`set_lyrics` 简化为直接接收 Agent 切分好的逐音符 `lyrics` 数组。
- 源码净精简 10 个模块、约 4,000 行，运行时依赖缩减为 3 个（`@modelcontextprotocol/sdk`、`jszip`、`zod`）；所有移出方向与改进构想统一沉淀至 [ideas-and-deferred.md](ideas-and-deferred.md)。

## 真实工程对照（基线测量）

约 92.5 MB 的私人工程包含两条 AI 人声轨、两条音频轨、8 个声乐 Part 和 625 个音符。每组从独立副本开始。仓库只保留统计结果。

| 写入前后各读取一次两条人声轨 | Skill + CLI | Lite MCP | 完整 MCP |
| --- | ---: | ---: | ---: |
| 全量读取 | 4,224 | 233,194 | 234,056 |
| 每轨仅取前 8 个音符 | 4,219 | 12,304 | 13,159 |
| 其中一次性 Skill 或工具定义 | 555 | 314 | 1,191 |
| 其中全量组四次音符查询返回 | 809 | 228,560 | 228,562 |

全量组中，Lite 将工具定义缩短了约 74%，整个任务只减少约 0.37%。逐音符返回的表现力参数（以及写后为了核对再次全量回读）占据了绝大部分上下文。基于这一测量结论，v1.2 直接将**字段级差异核对**、**`noteFields` 音符字段筛选**与 **`where` 条件批量调教 + `dryRun` 预览**下沉到服务端，使纯 MCP 与 CLI 客户端无需全量传输音符也能完成筛选、调教与核对闭环；复杂自定义脚本加工则继续通过 CLI `--out` 在本地闭环。

### 基线测试方法与边界

1. 各入口查询 `tune_ai_expression`、`batch` 参数和工程概览，执行预检。
2. 使用 `track_notes` 读取两轨，设置 `includeAiExp=true`，全量组上限 700，抽样组上限 8。最后一次写前查询签发凭证。
3. 一次 `batch` 调整两轨全部 Part 的起音、收尾力度和至少 720 tick 长音的尾颤深度。两组写入范围相同。
4. 再次预检并读取音符，查询最近快照和 `revert_guide`。CLI 用 `--out` 保存音符与体检数据，用本地脚本统计。MCP 直接计入返回文本。
5. 六份输出音序一致，仅两项力度各 625 处及尾颤深度 43 处改变。两份音频资源哈希不变。预检均为 0 错误、0 警告、5 条提示。未测试音频渲染或听感。

使用 tiktoken 0.14.0 的 `o200k_base` 逐条编码一次。CLI 计入 Skill、命令、辅助脚本、参数文件和终端输出，未加载的参考页另需 1,653 Token。MCP 计入一次工具定义、调用名称、参数和结果正文。未调用模型 API，未计入宿主包装、缓存、历史重传、推理或独立校验代码。客户端截断和延迟加载会影响实际占用。

## 后续计划

以下为剩余待开发项，按实测收益排序：

| 优先级 | 工作 | 验收标准 |
| --- | --- | --- |
| P1 | 用合成夹具建立可重复的 Token 基准脚本 | 分开统计工具定义、请求和返回量，对比三种入口及服务端新原语（`noteFields` / `where` / `diff`）前后的收益，记录分词器、截断策略和数据规模 |
| P2 | 评估是否为混用宿主按需提供 MCP 本地文件输出开关 | 仅在显式配置白名单输出目录（如 `V6MCP_OUTPUT_DIR`）时启用；默认关闭，不增加纯 MCP 客户端的工具面与路径风险 |
