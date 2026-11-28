# ADR 0003: App 管理 Gateway 生命周期

- 状态：已接受
- 日期：2026-11-28
- 范围：WP1.3

## 决策

Windows Tauri App 负责本机 Gateway/Node sidecar 的启动、探活、重启和显式退出回收。Gateway 默认只监听 `127.0.0.1:8060`，App 使用同源 Gateway API；开发模式仍由 Vite 提供 React 页面，Gateway 只承载 API。

发布包内置 Node runtime、编译后的 Hub、网页资源和生产依赖，不要求用户预装 Node。Tauri 的资源准备脚本在构建前生成 `gateway/runtime`、`gateway/server`、`gateway/web` 和生产依赖目录。

窗口关闭只隐藏主窗口，托盘菜单的 `Quit` 才触发 App 退出和 Gateway 停止。Gateway 通过 `/api/health` 检查响应状态、产品标识和 JSON body，避免误接管其他占用 8060 端口的服务。

## 原因

- 浏览器是最快的 UI 验证入口，不应因桌面壳而重复维护一套前端。
- Gateway 进程必须不依赖用户手工启动命令，也不能因误关窗口中断运行中的任务。
- 首次管理员创建只在桌面管理的 Gateway 上开启，并通过 SQLite `BEGIN IMMEDIATE` 保证并发请求只有一个成功。
- Rust 线程需要持续读取 Gateway 状态，因此状态快照与 `Child` 锁分离；Gateway 启动失败或崩溃会在 UI 中显示可重试错误。

## 已知限制

- 本轮只完成 Windows Tauri 生命周期；托盘单实例、全局快捷键和安装升级专项验收属于 WP1.4/WP1.5。
- 开发模式仍需要本机 Node、依赖和 Rust 工具链；发布包才是自带 Node 的独立分发形态。
- 若 App 进程被操作系统强制终止，无法执行 graceful shutdown；下次启动会重新探测并复用或报告端口冲突。
