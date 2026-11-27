# 资源与进程基线

- 测量日期：2026-11-28
- 工作包：WP0.5
- 实测代码与首轮报告提交：`2696c28`
- 测量脚本：`scripts/measure-resource-baseline.mjs`
- 运行命令：`npm run baseline:resources`
- 范围：当前 Node Hub、共享 React Web UI、Agent connector 的合成基线；不是未来 Tauri 桌面包或真实模型任务的性能验收。

## 测试主机

| 项目 | 实测 |
| --- | --- |
| 操作系统 | Windows 11 Pro，build 26300 |
| CPU | Intel Core Ultra 9 285H，16 logical processors |
| 可见内存 | 31.49 GiB |
| Node.js / npm | Node 24.13.0 / npm 11.6.2 |
| UI 测试浏览器 | Microsoft Edge 158.0.4370.33，headless |
| Provider 历史 | 不读取用户的 Codex/AGY 配置、会话或凭据 |

## 方法

脚本为每轮测量创建独立临时目录、Hub 数据库、随机登录凭据、Agent token 与 `CODEX_HOME`。Agent 连接到本地 JSON-RPC 测试替身；合成对话通过产品真实 Hub API、SSE 和 React UI 打开，不调用模型，也不触碰真实会话。

每种状态预热 8 秒，再按 1 秒间隔采 8 次。内存数字为进程树汇总的中位数，单位 MiB（1024 × 1024 字节）；进程数取采样众数。分别记录 Working Set（驻留物理内存近似值）与 Private Bytes（私有提交内存）。测量包含 Hub、Edge、Agent connector 和替代 Codex app-server 的 Node fixture；排除采样器、测量脚本进程、`conhost` 和无关系统进程。

脚本按父子 PID 与进程启动时间选取进程树，避免 PID 复用把无关进程算入结果。测试结束会关闭进程并删除本轮临时目录。

## 结果

| 状态 | 汇总进程数 | Working Set | Private Bytes |
| --- | ---: | ---: | ---: |
| Hub 空闲，已完成一次隔离登录；无浏览器和 Agent | 1 | 55.8 MiB | 30.0 MiB |
| 打开一条合成对话；1 个 Agent connector 与 1 个 app-server fixture | 11 | 690.1 MiB | 383.4 MiB |
| 保持对话打开；3 个在线 Agent connector 与 3 个 app-server fixture | 14 | 905.8 MiB | 494.5 MiB |

典型进程组读数：

| 进程组 | 打开一条对话：Working Set / Private Bytes | 三个 Agent：Working Set / Private Bytes |
| --- | ---: | ---: |
| Hub Node | 59.5 / 65.2 MiB | 61.1 / 66.5 MiB |
| Edge headless 进程树 | 520.0 / 260.9 MiB | 510.0 / 252.3 MiB |
| 每个 Agent connector | 约 56 / 30 MiB | 约 56 / 30 MiB |
| 每个 app-server fixture | 约 55 / 28 MiB | 约 55 / 28 MiB |

## 解释与限制

- Hub 空闲的 30.0 MiB Private Bytes 只代表 Hub Node 服务，不包含桌面窗口、WebView 或 Gateway。
- Edge headless 的进程树是打开会话状态的主要开销。这不能直接代表 Tauri/WebView2：WP1.1–WP1.5 需要在真实桌面壳里另测。
- Agent 场景只验证 connector 在线和读取合成会话；没有 Codex/AGY 模型推理、真实 CLI 进程或两个服务预览。因此三 Agent 场景的 494.5 MiB Private Bytes 不能据此判定 600 MiB 目标通过。
- 当前设计目标仍是初始目标，不是已验收的发布门槛。后续需明确用 Private Bytes、Working Set，还是分别设两条门槛；再由 Tauri 实测单会话，并在真实 Provider/服务预览可安全启动后测量任务与预览负载。

## 后续校准

1. WP1.5 在 Windows Tauri 桌面壳中重跑空闲与单会话测量。
2. WP3/WP8 加入真实 Provider CLI 进程与受控任务测量；不把无推理 fixture 当作 Agent 任务负载。
3. WP5 加入两个本机服务预览后，重新评估三 Agent 与两预览的目标。
