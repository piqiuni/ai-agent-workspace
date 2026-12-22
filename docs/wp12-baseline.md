# WP12.1 Gateway 资源与生命周期实测基线报告

- 测量日期：2026-12-04
- 工作包：WP12.1（对应 [ADR 0026](adr/0026-rust-core-migration-metrics-and-pilot-criteria.md)，GitHub Issue `#66` / 父 `#13`）
- 基线代码提交：`966a4a8`（M4 Wave 1 合入前 `origin/main`；Gateway 版本 `0.1.30`）
- 基准脚本：[scripts/bench-wp12-gateway.mjs](../scripts/bench-wp12-gateway.mjs)（配套单测：[scripts/bench-wp12-gateway.test.mjs](../scripts/bench-wp12-gateway.test.mjs)）
- 运行命令：`npm run build:server && npm run bench:wp12 -- --runs=5 --json`
- 运行模式：`dist`（`server/dist/index.js`），严格隔离临时 `CODEX_HUB_DATA` 与随机回环端口，零外部模型请求，不读取用户真实配置与会话。

## 1. 测试主机与采集口径

| 项目 | 实测环境 |
| --- | --- |
| 操作系统 | Windows_NT 10.0.26300（`win32` / `x64`） |
| CPU | Intel(R) Core(TM) Ultra 9 285H，16 logical processors |
| 可见内存 | 31.49 GiB |
| Node.js | `v24.13.0` |
| 运行模式与入口 | `dist` / `server/dist/index.js`（Gateway `0.1.30`） |
| 采样参数 | `runs=5`（冷启动与崩溃恢复各 5 轮），空闲预热 `5000 ms`，稳态采样 `8` 次（间隔 `1000 ms`） |

采集方法严格遵循 [ADR 0026](adr/0026-rust-core-migration-metrics-and-pilot-criteria.md) 第 1 节：

1. **`cold_start_ms`**：每轮分配全新随机回环端口与空 `CODEX_HUB_DATA`，从 `spawn` Node Gateway 子进程起以 `25 ms` 轮询 `GET http://127.0.0.1:<port>/api/health`，直至返回 HTTP `200` 且 `{ ok: true, product: "ai-agent-workspace" }`；结束后通过 stdin `shutdown\n` 优雅退出并校验残留孤儿进程数与端口释放。
2. **`idle_rss_mib`**：在最后一轮冷启动就绪后预热 `5 s`，以 `1 s` 间隔采样 `8` 次 Gateway 进程树内存（Windows 记录 `WorkingSet64` 与 `PrivateMemorySize64`，POSIX 记录 `RSS`），取中位数（单位 `MiB`）。
3. **`steady_child_processes`**：同步记录空闲稳态进程树进程数众数（基于父子 PID 与进程启动时间 `StartTime` 归属，排除 `conhost.exe` 与采样器），并统计优雅退出后与崩溃恢复后的残留孤儿进程总数。基准隔离环境显式设置 `SOVREL_DISABLE_WINDOWS_IMAGE_PREWARM=1`，避免 Windows 图片读取器的可选预热 helper 混入 Node Gateway 核心进程树；该 helper 的长生命周期与关闭回收由附件专项测试单独覆盖。
4. **`crash_recovery_ms`**：每轮先拉起受控 Gateway 至健康态，随后注入非优雅终止（Windows `TerminateProcess` / POSIX `SIGKILL`），测量从监督循环捕获进程退出事件起、在**同一端口与同一 `CODEX_HUB_DATA`** 上重启新实例并通过 `/api/health`（此时启动期 `recoverAbandoned*` 已同步完成）的墙钟耗时，同时审计崩溃旧树与恢复后退出时的孤儿进程与端口泄漏。

## 2. 本机实测结果与 ADR 0026 门槛逐项评估

| # | 指标标识 | 本机实测值（`N=5`） | ADR 0026 门槛 | 判定 | 余量 / 观察说明 |
| --- | --- | --- | --- | --- | --- |
| 1 | `cold_start_ms` | `p50 = 1097.82 ms`<br>`p95 = 1150.25 ms`<br>`min = 973.86 ms` / `max = 1152.89 ms` / `mean = 1075.69 ms` | `p50 <= 1500 ms`<br>`p95 <= 2500 ms` | **PASS** | `p50` 余量约 `26.8%`，`p95` 余量约 `54.0%`，5 轮样本分布稳定（`[1152.89, 1097.82, 1139.66, 1014.21, 973.86]` ms） |
| 2 | `idle_rss_mib` | Working Set 中位数：`63.34 MiB`（区间 `62.86–73.73 MiB`）<br>Private Bytes 中位数：`36.67 MiB`（区间 `36.54–52.27 MiB`） | Working Set `<= 80 MiB`<br>Private Bytes `<= 50 MiB` | **PASS** | Working Set 余量约 `20.8%`，Private Bytes 余量约 `26.7%`；首采样存在 V8 启动期未回收堆毛刺（max `52.27 MiB`），随后快速收敛稳定在 `~36.6 MiB` |
| 3 | `steady_child_processes` | 空闲常驻进程数众数：`1`（min `1` / max `1`）<br>优雅退出孤儿：`0`<br>崩溃恢复孤儿：`0` | 空闲 `<= 1`<br>残留孤儿 `== 0` | **PASS** | 空闲态严格单进程（仅 Gateway 主进程），10 次进程生命周期回收（5 次优雅退出 + 5 次强杀恢复后退出）零孤儿残留 |
| 4 | `crash_recovery_ms` | `p50 = 794.45 ms`<br>`p95 = 819.30 ms`<br>`min = 703.82 ms` / `max = 824.99 ms` / `mean = 776.29 ms`<br>`portLeaks = 0`，`restartStormDetected = false` | `p50 <= 3000 ms`<br>`p95 <= 5000 ms`<br>零端口泄漏、有界无风暴 | **PASS** | `p50` 仅为门槛的 `26.5%`，`p95` 仅为门槛的 `16.4%`；强杀后端口即时释放并原端口无冲突拉起，5 轮样本 `[703.82, 796.55, 824.99, 794.45, 761.66]` ms |

### 与 WP0.5 基线（`docs/resource-baseline.md`）对比

| 维度 | WP0.5（`2696c28`，2026-11-28） | WP12.1（`966a4a8`，2026-12-04） | 变化 |
| --- | ---: | ---: | ---: |
| 空闲常驻进程数 | `1` | `1` | `0`（持平） |
| 空闲 Working Set（中位数） | `55.8 MiB` | `63.34 MiB` | `+7.54 MiB`（`+13.5%`） |
| 空闲 Private Bytes（中位数） | `30.0 MiB` | `36.67 MiB` | `+6.67 MiB`（`+22.2%`） |
| 冷启动耗时 / 崩溃恢复耗时 | 未纳入 WP0.5 | `p50 1097.82 ms` / `p50 794.45 ms` | 首次固化自动化基线 |

> [!NOTE]
> M1–M3 期间 Node Hub 陆续增加了多 Provider 路由、委派运行时与审阅控制器、Profile/SecretBundle 持久化、终端 PTY 桥接等能力，空闲内存较 WP0.5 增长约 `7.5 MiB` Working Set / `6.7 MiB` Private Bytes，仍显著低于 ADR 0026 设定的 `80 / 50 MiB` 触发线。

## 3. ADR 0026 试点触发结论（`pilotRecommendation`）

基准脚本输出的机器判定结论为：

- **`ok`**：`true`（4/4 量化门禁全部通过）
- **`pilotRecommendation.triggerRustPilot`**：`false`
- **`pilotRecommendation.decision`**：`stay_on_node_hub`
- **`failedMetrics`**：`[]`

**结论**：**当前不因性能/资源指标触发向 Rust 核心迁移。** 按 [ADR 0026](adr/0026-rust-core-migration-metrics-and-pilot-criteria.md) 第 2 节原则，严禁在无量化超标证据的情况下以“统一 Rust 栈”为由重写 Node Hub 的 Express 路由、SQLite 业务层或完整服务端。

## 4. 后续 WP12.2 建议

1. **维持当前 Node Hub 主干，先将 `bench:wp12` 纳入 M4 回归护栏**：
   - 在 M4 后续功能（如插件清单发现、协作时间线、更多 Provider 适配）合入后，定期在同机重跑 `npm run bench:wp12 -- --runs=5 --json`，重点盯防 `cold_start_ms p50`（当前 `1097.82 ms`，距 `1500 ms` 红线余量 `~402 ms`）与 `idle_rss_mib`（Working Set `63.34 / 80 MiB`，Private `36.67 / 50 MiB`）出现缓慢膨胀。
   - 若未来某次提交引入指标超标，按 ADR 0026 要求先做至少两次连续复现，并优先评估 Node 侧低成本优化（如路由/重量依赖延迟加载、减少启动期同步 I/O）。
2. **WP12.2 试点仅以平台可靠性证据推进「Gateway 生命周期与进程监督」深化**：
   - 即使纯指标未超标，如桌面端在真实 Windows 环境下出现 Gateway 崩溃后需手动重启、端口冲突诊断不足或 Windows Job Object 边缘回收缺陷等**平台可靠性证据**，WP12.2 可按 ADR 0026 候选次序首位聚焦深化 `src-tauri/src/gateway.rs` + `job.rs`（崩溃监听、有界指数退避自动恢复、端口冲突可观测诊断），而不触碰 Node 业务路由。
   - 任何 WP12.2+ Rust 试点 PR 合并前必须满足：全量 Hub API 契约测试（`npm test`）零退化、提供一键特性开关 `SOVREL_RUST_PILOT_<MODULE>=0|1`（默认 `0` 可无损回退）、并附带同机开关 `0` vs `1` 的 `npm run bench:wp12 -- --runs=5 --json` 量化对比数据。
3. **补充多平台与真实负载校准**：
   - 本次基线覆盖 Windows 11（`dist` 模式空载单 Gateway）。建议后续在 Linux / macOS CI runner 上使用同一脚本采集 POSIX `RSS` 基线，并在桌面端 Tauri + WebView2 真实负载下结合 [docs/resource-baseline.md](resource-baseline.md) 持续校准。

## 5. 复现命令与机器可读摘要

```bash
npm run build:server
npm run bench:wp12 -- --runs=5 --json
node --test scripts/bench-wp12-gateway.test.mjs
```

> 若需快速冒烟核对，可运行 `npm run bench:wp12 -- --runs=3 --json`；正式对比报告建议保持默认 `--runs=5`（满足 ADR 0026 `N >= 5` 要求）。
