# 贡献指南 / Contributing to vocaloid6-agent-bridge

欢迎向 **vocaloid6-agent-bridge** 贡献代码、测试样本、文档或问题反馈！本项目采用 **MIT License** 独立清洁室实现，提交代码前请留意以下规范。

## 1. 本地开发环境准备

- **Node.js**：`20.10+`（推荐 LTS 20 或 22）
- **操作系统**：Windows（真机联调 VOCALOID6 时必需；纯单元测试与构建支持跨平台运行）

```powershell
npm ci
npm run check     # 依次执行 typecheck、build 与全套 Vitest 测试
npm run doctor    # 自检本机 VOCALOID6 与声库环境
```

## 2. 必须遵守的工程红线

1. **绝不违反 VPR `phoneme` 红线**：写入 `.vpr` 的每个音符都必须带有非空 `phoneme`（常规通过 `"a"` + `isProtected: false` 触发官方 G2PA，显式覆写时设 `isProtected: true`），严禁空串 `""`、`null` 或省略键。
2. **保持无损往返**：不得丢弃 `Project/sequence.json` 中的未知字段，也不得丢失 `Project/Audio/` 中的既有音频资产。
3. **禁止提交私人与受版权保护素材**：仓库内严禁提交私人 `.vpr` 工程、商业声库数据、激活信息或受版权保护的音频文件（仅允许最小化脱敏夹具位于 `tests/fixtures/`）。
4. **保持聚合工具与职责边界**：新增能力优先作为现有 6 个聚合工具（`v6_status` / `v6_describe` / `v6_query` / `v6_command` / `v6_review` / `v6_editor`）的 `action` 接入并补齐 `src/tools/describe.ts` Schema；同时遵守 [docs/ideas-and-deferred.md](docs/ideas-and-deferred.md) 的设计边界，不在 Bridge 内硬编码应由 Agent 自主决策的创意或主观规则。

## 3. 提交与 PR 规范

- 推荐使用 [Conventional Commits](https://www.conventionalcommits.org/) 风格提交信息，例如：
  - `feat(score): add native .svp importer`
  - `fix(vpr): preserve sokuon Sil phoneme during import`
  - `docs: update v1.1 roadmap`
  - `ci: add Windows and Ubuntu test matrix`
- 提交 PR 前请确保本地运行 `npm run check` 全绿，且新功能或 Bug 修复均附带对应 Vitest 回归测试。
