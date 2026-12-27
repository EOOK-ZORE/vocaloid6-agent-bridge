## 变更摘要 / Summary

<!-- 请简述本次 PR 解决的问题或新增的功能 -->

## 关联 Issue / Related Issues

<!-- 例如：Closes #12 -->

## 变更类型 / Type of Change

- [ ] 新功能（feat）
- [ ] 问题修复（fix）
- [ ] 文档更新（docs）
- [ ] 重构或性能优化（refactor / perf）
- [ ] CI / 构建 / 测试基础设施（ci / chore / test）

## 自检清单 / Checklist

- [ ] 已运行 `npm run check`（`typecheck` + `build` + `test` 全部通过）
- [ ] 遵守 VPR 6.5.1 写入红线（所有音符 `phoneme` 非空，无静默丢音符风险）
- [ ] 未改动既有音频轨及未知 JSON 字段的无损透传行为
- [ ] 未提交任何私人 `.vpr`、声库文件、版权音频或 `.v6-bridge/` 运行态目录
- [ ] 如涉及新增工具/参数或行为变更，已同步更新文档与 `v6_describe` Schema
