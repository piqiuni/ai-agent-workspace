# 开发约定

## 当前状态（2026-12-02）

- 仓库：[piqiuni/ai-agent-workspace](https://github.com/piqiuni/ai-agent-workspace)（公开）。
- SSH Claude/Codex PTY：已在 WSL 隔离 sshd + 远端 app-server 拓扑验收；真实开发机 Tier-2、真实账号与外部模型未验收。
- Windows 安装：0.1.20 候选完成 14/14 隔离验收；真实注册式安装/升级/卸载、托盘 Quit 与已安装 App 桌面首启未验收。工作树版本元数据为 0.1.21，尚无构建/验收记录。
- 进度与阻塞：见 `docs/progress.md`；工作包与验收见 `docs/development-plan.md`。

## 开始任务前

1. 阅读本文件、`docs/ai-agent-workspace-design.md`、`docs/development-plan.md` 和 `docs/progress.md`。
2. 明确当前 GitHub Issue、工作包、验收条件和受影响模块。一次只推进一个可验收工作包，除非用户明确要求扩大范围。
3. 检查工作区和 Git 状态，保留已有改动；不覆盖、清理或回滚用户已有内容。

## 文档权威顺序

- 产品意图与权限边界以 `docs/ai-agent-workspace-design.md` 为准。
- 具体待办与验收以 `docs/development-plan.md` 为准。
- 实际进度以 `docs/progress.md` 为准；代码完成但进度文档未更新，不算完成交接。
- 调研资料不高于产品规范；采用参考实现前核对其当前源码、协议和许可证。
- 新的架构取舍记录到 `docs/adr/`，再同步更新设计或开发计划。

## 实现原则

- 复用当前 `codex-hub` 控制面和 API，优先做小步兼容改动。
- 桌面与网页共用 `web/` 的 React UI。浏览器负责快速验证，Tauri dev 负责原生能力验证；只有发布验收才构建安装包。
- 通过 Provider capability 声明差异，不能假设所有 CLI 都支持同样的读取、发送、打断或审批能力。
- 保持 CLI 的原生 `/`、`@`、会话身份和认证。工作台引用默认只读；写入必须由用户显式委派，并在执行层限定工作区。
- ACP 是可选 Adapter，不作为跨主机传输、会话主权或 Gateway 的前置依赖。
- Gateway 持有 SSH 能力；网页端不接触 SSH 私钥或任意本地文件路径。
- 不把密钥、Cookie、SSH 私钥、真实 token 或个人 `.env` 写入仓库、日志和文档。

## 交付要求

- 运行与改动匹配的类型检查、单元测试和必要的桌面/浏览器验证；无法验证的部分要明确说明。
- 更新任务状态、验收结果、测试结果和下一步到 `docs/progress.md`。
- 用户要求讨论、审阅或给建议时，先提供分析，不擅自改代码；用户明确要求实现后再执行。
- 不自动创建公开仓库、发布 Release、部署生产或合并 PR，除非用户明确要求。
