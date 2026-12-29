## 关联 Issue

<!-- 合入后自动关单请用 Closes #编号；阶段性提交请用 Refs #编号 -->
- Closes #

## 改动摘要

- 

## 非目标与边界确认

- [ ] 改动严格限定在关联 Issue 声明的范围内，未夹带无关修改
- [ ] 遵循现有 ADR 与安全边界（ADR 0017 原生优先/不滥用 ACP、ADR 0018 远程安全边界、ADR 0019 候选分支不自动 merge/push、ADR 0022 任务中心只读不可变）
- [ ] 新增/修改的源码文件遵守 800 行红线（或已在本 PR 内拆分）
- [ ] 未提交任何密钥、Cookie、SSH 私钥、真实 token 或个人 `.env`

## 验证结果

> 仅勾选**实际运行并通过**的命令；未运行项请明确注明原因。

- [ ] `npm run typecheck`
- [ ] `npm test`（记录通过数，例如 `990/990`）
- [ ] `npm run build`（记录主 chunk 大小）
- [ ] `cargo test --lib`（涉及 `src-tauri/` 时必跑）
- [ ] 现有 Browser / Tauri smoke（注明脚本名）：
- [ ] **UI 改动必检**：已附实机截图或 Playwright 截图断言（例如 `npm run smoke:ci-core-ui` 或对应 smoke 断言结果）
- [ ] 未运行项及原因：

## 文档同步

- [ ] 如变更 API / UI / 架构决策，已同步更新 `docs/API.md`、`docs/UI.md` 或 `docs/adr/`
- [ ] 阶段性里程碑变更已同步 `docs/progress.md` 与 GitHub Issue 评论
