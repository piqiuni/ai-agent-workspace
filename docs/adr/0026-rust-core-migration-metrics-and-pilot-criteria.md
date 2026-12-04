# ADR 0026: WP12 Rust 核心渐进迁移量化门禁与试点准则

- Status: Accepted
- Date: 2026-12-04
- Work package: WP12
- Related ADRs: [ADR 0003](0003-gateway-lifecycle.md), [ADR 0004](0004-single-instance-window-state.md), [ADR 0006](0006-remote-codex-pty-shared-transport.md), [ADR 0014](0014-codex-ssh-pty-topology.md), [ADR 0017](0017-acp-adapter-and-gateway-worker-dispatch.md), [ADR 0024](0024-profile-v1-and-secret-bundle-v1-crypto.md)

## Context

Sovrel 当前采用 **Tauri Rust 桌面壳 + 托管 Node Gateway/Hub** 混合架构：

- Rust 侧已承接单实例/窗口状态（[ADR 0004](0004-single-instance-window-state.md)）、托管 Gateway 生命周期与 Windows Job Object 回收（`src-tauri/src/gateway.rs` / `job.rs`，[ADR 0003](0003-gateway-lifecycle.md)）、注意力托盘监控、以及设备身份与端到端密文加解密（[ADR 0024](0024-profile-v1-and-secret-bundle-v1-crypto.md)）；
- Node Hub（Express + SQLite + SSE/WebSocket + `node-pty`）承载全部 API 路由、Provider 适配、委派调度与远端 Agent 协议。
- WP0.5 已记录首轮合成资源基线（[docs/resource-baseline.md](../resource-baseline.md)）：空闲 Node Hub 单进程约 `55.8 MiB` Working Set / `30.0 MiB` Private Bytes。

[docs/development-plan.md](../development-plan.md) 将 WP12 定义为“Rust 核心渐进迁移”，并明确规定**禁止一次性重写整个 Node Hub**。在缺乏可自动复现的量化基线与回退条件前启动迁移，会导致大量无证据重写、破坏已验收的 Hub API 契约并引入双栈维护负担。

本 ADR 固化 **WP12.1 量化迁移门禁**：确立 4 项可自动采集的核心指标、目标阈值、模块试点准入顺序，以及强制契约测试与一键回退退出条件。

## Decision

### 1. 4 项可自动采集核心指标（WP12.1 门禁）

所有迁移前后对比必须由隔离、可重复执行的自动化基准脚本采集（不读取用户真实 `CODEX_HUB_DATA`、不发起外部模型请求、使用临时目录与随机空闲回环端口），输出机器可读 JSON 与 Markdown 摘要：

| # | 指标标识 | 指标定义与采集口径 | 参考基线（WP0.5 / 当前 Node Hub） | 目标门槛（触发评估线） |
| --- | --- | --- | --- | --- |
| 1 | `cold_start_ms` | **Gateway 冷启动至 `/api/health` 耗时**：从 `spawn` Gateway 子进程至 `GET http://127.0.0.1:<port>/api/health` 返回 HTTP `200` 且 `{ ok: true, product: "ai-agent-workspace" }` 的墙钟耗时（至少 `N >= 5` 轮，记录 `p50` / `p95` / `max`） | 由 WP12.1 基准脚本首次固化实测值 | `p50 <= 1500 ms`，`p95 <= 2500 ms` |
| 2 | `idle_rss_mib` | **稳定空闲 RSS 内存**：Gateway 就绪后预热稳定（默认 `5–8s`），按 `1s` 间隔采样至少 `8` 次，取 Gateway 进程树驻留内存（POSIX `RSS` / Windows `Working Set`，Windows 同步记录 `Private Bytes`）中位数（单位 `MiB`） | `55.8 MiB` Working Set / `30.0 MiB` Private Bytes（单进程，[resource-baseline.md](../resource-baseline.md)） | `Working Set (RSS) <= 80 MiB`（`Private Bytes <= 50 MiB`） |
| 3 | `steady_child_processes` | **常驻子进程数**：无活跃终端/Worker 的空闲稳定态下，按父子 PID 与启动时间归属统计的 Gateway 进程树常驻进程总数众数（排除采样器、`conhost` 与无关系统进程）；同时记录正常关闭与异常终止后的残留孤儿进程数 | `1`（仅 Gateway 主进程，0 孤儿） | 空闲态进程树总数 `<= 1`；关闭/恢复后残留孤儿进程严格 `== 0` |
| 4 | `crash_recovery_ms` | **异常退出后有界恢复耗时**：向运行中的受控 Gateway 注入非优雅终止（Windows `TerminateProcess` / POSIX `SIGKILL`），测量从进程退出被监督循环检测到新实例拉起、通过 `/api/health` 且完成启动期 abandoned runs 回收（`recoverAbandoned*`）的墙钟耗时（多次记录 `p50` / `p95`） | 由 WP12.1 基准脚本首次固化实测值（受 `STARTUP_TIMEOUT = 30s` 约束） | `p50 <= 3000 ms`，`p95 <= 5000 ms`；端口无泄漏、旧进程树完全回收、退避有界无重启风暴 |

> [!NOTE]
> 每次运行基准须同时记录主机环境元数据（OS/Build、CPU、Node 版本、Git SHA、运行模式 `dist`）以保证跨提交可比性；单次单机异常毛刺不作为迁移立项依据，需至少连续两次复现或在目标工作负载下稳定复现。

---

### 2. 试点准入准则（严禁为“Rust 化”一次性重写 Node Hub）

1. **禁止全量重写**：严禁以统一语言栈或主观性能偏好为由一次性重写 Node Hub 的 Express 路由层、SQLite 业务模型或完整服务端。
2. **证据驱动准入**：仅当满足以下任一条件，且纯 Node 侧低成本优化无法消除问题时，才允许立项单一模块迁入 Rust：
   - **指标超标触发**：上述 4 项指标中至少 1 项在稳定复现基线上超出目标门槛；
   - **明确瓶颈或平台可靠性证据**：经 profiling、故障日志或平台实测证实存在 Node 侧难以根治的结构性瓶颈（例如 Windows ConPTY / Job 句柄回收可靠性、OS 原生系统集成、高吞吐底层 I/O 或低开销常驻监督进程）。
3. **候选模块评估次序（对齐 WP12.2）**：
   1. **Gateway 生命周期与进程监督**（优先深化 `src-tauri/src/gateway.rs` + `job.rs` 的崩溃检测、端口冲突诊断与有界自动恢复）；
   2. **Host Registry / 本地轻量健康探测**（无状态或低耦合读路径）；
   3. **PTY 宿主桥接与本机系统集成**（ConPTY / POSIX PTY 信号回收与权限边界）；
   - 复杂业务编排、HTTP/JSON 聚合与高频迭代路由保持在 Node Hub，直至前序试点全部完成验证并确认净收益。

---

### 3. 单模块迁移硬约束、契约测试与一键回退

每个获准进入试点的 Rust 模块，在合并前必须同时满足以下 4 项硬约束：

1. **Hub API 契约测试零退化**：
   - 既有 Hub API 契约测试（`npm test` 覆盖的全部 `server/test/*.test.ts` 与 `web/test/*.test.ts`）以及对应专项 smoke 必须 100% 通过；
   - 对外 HTTP 状态码、JSON 字段、错误码、CSRF/鉴权边界、脱敏输出防火墙与 SQLite 数据目录格式保持向后兼容，不允许“迁入 Rust 同时静默变更契约”。
2. **一键特性开关回退**：
   - 每个迁移模块必须由显式特性开关控制（约定环境变量 `SOVREL_RUST_PILOT_<MODULE>=0|1`，试点合入初期默认 `0`，经基线验证与稳定期后再评估默认开启）；
   - 将开关置回 `0` 并重启即可无损切回既有 Node 实现，无需数据迁移、无需清理用户 `CODEX_HUB_DATA` 或重新配对设备。
3. **迁移前后量化对比报告**：
   - 试点 PR 必须附带同一主机、同一基准脚本在开关 `0` vs `1` 下的 4 项指标对比数据，以及构建耗时与安装包体积变化（delta）。
4. **可观测边界**：
   - Rust 侧日志与错误诊断须沿用脱敏红线（不落明文凭据、Cookie、Token、私钥或完整用户 prompt）。

---

### 4. 退出与停止条件（Rollback / Stop Criteria）

试点推进中若触发以下任一条件，必须**立即将特性开关回退至 `0`（Node 实现）并停止扩大该模块迁移范围**：

1. **收益不达标**：目标指标改善幅度低于 `15%` 且未解决明确的平台可靠性缺陷，却显著增加跨语言维护或发布打包复杂度；
2. **契约或安全回归**：任意 Hub API 契约测试、Windows/POSIX 跨平台测试、CSRF/鉴权或输出脱敏测试失败；
3. **生命周期与恢复缺陷**：异常退出恢复后出现孤儿进程（`> 0`）、端口占用死锁、重启风暴或数据库/运行态记录损坏；
4. **构建与分发失控**：导致桌面包体积、Rust 编译耗时或跨平台 CI 失败率不可控膨胀且无明确缓解方案。

## Non-goals

- 不在本 ADR 中启动任何 Node 业务路由向 Rust 的实际代码重写。
- 不替换 SQLite 存储格式或改变现有设备身份/密钥库契约（[ADR 0024](0024-profile-v1-and-secret-bundle-v1-crypto.md)）。
- 不将单机合成基准等同于真实模型推理或全量桌面 WebView2 验收（仍需配合 [docs/resource-baseline.md](../resource-baseline.md) 中的真实负载校准）。

## Consequences

- **正收益**：WP12 从主观“要不要重写”转化为客观、可自动化复现的量化门禁；每次试点范围小、风险有界、可一键回退，保障既有 M1–M4 交付成果零退化。
- **成本**：需在 WP12.1 维护一套隔离基准脚本与基线文档，但该脚本本身同样可用于捕获日常提交引入的启动变慢、内存泄漏或孤儿进程回归。

## Acceptance Gates

1. 落地隔离自动化基准脚本（`scripts/bench-wp12-gateway.mjs`）及配套单测（`scripts/bench-wp12-gateway.test.mjs`），可一次性采集并校验上述 4 项指标（`cold_start_ms`、`idle_rss_mib`、`steady_child_processes`、`crash_recovery_ms`），退出后零残留进程、零残留临时目录。
2. 产出首份 WP12.1 Node Hub 实测基线报告（`docs/wp12-baseline.md`），记录当前 4 项指标实测值与目标阈值比对结论（明确当前是否触发试点迁入）。
3. 后续任一 WP12.2–WP12.4 模块试点 PR 必须附带开关 `0` vs `1` 基线对比、全绿 Hub API 契约测试与一键回退验证。

## References

- [docs/resource-baseline.md](../resource-baseline.md)
- [docs/development-plan.md](../development-plan.md)（WP12）
- [src-tauri/src/gateway.rs](../../src-tauri/src/gateway.rs)
- [src-tauri/src/job.rs](../../src-tauri/src/job.rs)
