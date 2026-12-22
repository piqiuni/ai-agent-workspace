# 移动端与 Windows Gateway P2P 运行时可行性评估

- Date: 2026-12-23
- Issue: #461（P2P-01）
- Parent: #460（零配置 Relay 优先与自动 P2P 直连加速）
- Base: `b48e2a542430ccfef24ccbd7498001812b1a1bc6`
- Branch / worktree: `spike/issue-461-p2p-runtime` / `worktrees/issue-461-p2p-runtime`
- Status: **Conditional Go**。可锁定运行时方向并进入 P2P-02；Android 安装包与真机网络链路尚
  未完成，不能据此宣称 V4/V5 已验收。
- Architecture decision: [ADR 0041](../adr/0041-relay-first-p2p-acceleration.md)

## 1. 结论

### 1.1 推荐运行时

| 角色 | 推荐 | 固定基线 | 结论 |
| --- | --- | --- | --- |
| 移动端 | `react-native-webrtc` | `155.0.2` | 主选。Expo SDK 58 自定义开发构建可在 ASCII 路径完成 `prebuild`；仍须完成实际 APK/IPA 与真机清理验证 |
| Expo 接入 | 自有数据通道配置插件，参考 `@config-plugins/react-native-webrtc` | `15.0.2` | 主选其原生依赖接入方式；不应原样沿用默认媒体权限和 iOS camera/mic plist 文案 |
| Windows Gateway | `node-datachannel` | `0.33.7`（该 tag 的 CMake 固定 `libdatachannel v0.24.6`） | 主选。环回吞吐、单消息上限、启动开销和安装体积均优于 `werift`；需要内置 `cleanup()` 生命周期及 MPL-2.0 法务确认 |

**主方案：`react-native-webrtc@155.0.2` + `node-datachannel@0.33.7`。** 这是本次候选中
唯一同时满足现有移动端自定义开发构建路径、Windows Node Gateway 运行边界和可靠有序二进制
DataChannel 的组合。它只承载现有 Noise 端到端加密帧，不引入新的 VPN 或生产 TURN。

### 1.2 备用方案

**备用方案：`react-native-webrtc@155.0.2` + `werift@0.29.4`。** 当下列任一条件触发时切换：

- 法务或供应链不接受 Windows 侧预编译原生 `.node` 二进制；
- `node_datachannel.node` 的 Windows 签名、杀毒误报、ABI 覆盖或升级流程无法通过发布门禁；
- 实际 Gateway 打包后无法可靠控制其原生生命周期或残留线程。

`werift` 是纯 TypeScript 实现，MIT 主体许可更简单，Windows 集成无原生编译步骤；但本机环回
吞吐约为 `node-datachannel` 的 22%，DataChannel 单消息上限只有 64 KiB，安装体积和启动
RSS 更大，且默认 ICE gathering 会阻塞 `setLocalDescription()`。切换到它时仍须重新验证
P2P-02 的 Noise 分帧边界。

### 1.3 不采用的方向

- **LiveKit React Native + `@livekit/rtc-node`**：成熟、版本固定好，但 `Room.connect(url,
  token)` 依赖 LiveKit 服务器/SFU 和访问 token，不是手机上直连 Windows Gateway 的 P2P
  控制面。采用它会新增默认中心媒体服务，超出 #460 的“Relay 保证可用、WebRTC 后台尝试直连”
  边界。其底层的 `@livekit/react-native-webrtc@150.2.0` 虽是 libwebrtc fork，但 Expo/权限
  接入围绕 LiveKit SDK 组织，独立数据通道 P2P 仍需自行拆除 Room/SFU 依赖，本次不将其作为
  主移动运行时。
- **`@roamhq/wrtc@0.10.0` 作为 Windows 主运行时**：基于较旧的 WebRTC M106 代际，Node 版本
  和维护面落后，不作为候选。
- **Expo Go 直连证据**：Expo Go 不包含自定义 WebRTC 原生模块；它只能载入 JS 页面和模拟状态，
  不能证明候选收集、直连、加密帧或资源释放。

## 2. 已冻结的架构边界

本评估严格服从 #460、ADR 0038、ADR 0039 及
`docs/mobile/native-runtime-contract.md`：

1. Relay 始终先接通并保持可用；WebRTC 只在后台尝试。首次可用不等待 ICE，不要求用户选择模式。
2. 直连只承载同一个 `mobile-protocol-v1` 和同一套 Noise 端到端加密帧。WebRTC DTLS 只保护
   单跳，不能替代设备/ Gateway 双方认证。
3. 不能在现有 Relay Noise 会话上“热迁移”密钥。直连必须使用新临时密钥和绑定 P2P 路由
   类型的 `Noise_IK` 握手。
4. DataChannel 必须是可靠、有序二进制通道；每一条 DataChannel 消息只能送入一个完整的
   Noise 记录，接收侧不得把半个消息或拼接消息交给 Noise。
5. 当前 `packages/mobile-e2ee/src/framing.rs` 的常量是：Noise 消息上限 `65,535` 字节、
   AEAD tag 16 字节、记录头 12 字节，因此单条应用载荷上限为 **65,507 字节**。Rust
   framing 会在记录头、载荷和 tag 之外再加 4 字节大端外层长度，所以 65,507 字节载荷
   对应 **4 + 12 + 65,507 + 16 = 65,539 字节外层帧**。现有 TypeScript
   `RustNoiseSession.open()` 却把接收外层帧限制在 65,535 字节，即有效应用载荷上限为
   `65,535 - 4 - 12 - 16 = 65,503` 字节；同时 `seal()` 仍接受 65,507 字节并会收到 Rust
   生成的 65,539 字节帧，两个边界目前不一致。`werift` 的 DataChannel 声明上限为
   65,536 字节，无法容纳 65,539 字节帧；`node-datachannel` 的 262,144 字节可以。P2P-02
   必须明确统一 TypeScript/Rust 边界或定义 P2P 分帧（见第 4、8 节）。
6. 当前 `packages/mobile-e2ee/src/binding.rs` / `noise_gateway.rs` 只接受 `relay` 和
   `ssh` 两种 route；`parse_binding` 对其他类型直接返回 `invalid_binding`。P2P 路由绑定
   必须由 P2P-02 扩展，不能复用现有 `relay` 标签伪装。
7. 只有实际连通、端到端认证和连续质量样本通过，且没有在途/未知写操作时才能切换。未知
   写结果只允许用原 `operationId` 做只读 `operation.status` 核对，不能换路重放。
8. 初版不默认增加 TURN；自建 STUN 是地址发现，不能保证打洞成功。UDP 失败必须无感继续走
   Relay。
9. 不绕过 iOS/Android 系统 VPN、强制代理或企业防火墙；不要求用户配置端口、代理或安装
   Tailscale/WireGuard/FRP。

## 3. 候选版本、维护与许可

核对日期为 2026-12-23。npm 下载量为 2026-12-15 至 2026-12-21 的七日统计；GitHub 数据来自
当日 `gh api`。

| 组件 | 固定版本 | 许可证（包/底层） | 发布与仓库活跃度 | 结论 |
| --- | --- | --- | --- | --- |
| `react-native-webrtc` | `155.0.2` | MIT（wrapper）；Android 原生 `org.jitsi:webrtc` 为 Maven POM 声明的 Apache-2.0 + MIT，并须附带 WebRTC 第三方 notices | 2026-12-03 发布；GitHub 4,997 stars / 1,340 forks，2026-12-05 有推送；周下载 1,448,065 | 主移动运行时 |
| `@config-plugins/react-native-webrtc` | `15.0.2` | MIT | 2026-12-10 更新；周下载 925,879；peer `expo >=56` | 只复用其集成逻辑，生产采用数据通道专用权限策略 |
| Android Jitsi 原生依赖（声明值） | `org.jitsi:webrtc:155.+`；Maven metadata 当前 latest `155.0.1` | Maven POM：**Apache-2.0 AND MIT**；上游 WebRTC 源树另有 BSD-3-Clause `LICENSE`、`PATENTS` 和第三方组件 notices | 包内 Gradle 使用动态 `+`；本次未产出 APK，但已核对 Maven metadata/POM 与上游 v155.0.1 许可文件 | 必须显式锁 exact（当前可锁 `155.0.1`），并随发行包交付完整第三方 notices |
| iOS 原生依赖（声明值） | `JitsiWebRTC ~> 155.0.0` | 动态补丁范围，交付前须写入 `Podfile.lock` | podspec 声明 iOS 14.0+ | 必须锁 exact，待 macOS/Xcode 验证 |
| `node-datachannel` | `0.33.7` | MPL-2.0；底层 `libdatachannel v0.24.6` 为 MPL-2.0 | 2026-11-29 发布；GitHub 424 stars / 83 forks，2026-12-21 有推送；周下载 622,490 | 主 Windows Gateway 运行时 |
| `paullouisageneau/libdatachannel` | `v0.24.6` | MPL-2.0 | 2026-09-26 发布；GitHub 2,814 stars / 627 forks，2026-12-21 有推送 | 由 `node-datachannel@0.33.7` 的 CMake 固定；需继续跟踪安全更新 |
| `werift` | `0.29.4` | MIT；其依赖 `mediabunny@1.66.8` 为 MPL-2.0 | 2026-12-12 发布；GitHub 656 stars / 61 forks，2026-12-21 有推送；周下载 754,931 | Windows Gateway 备选 |
| `@livekit/react-native` | `3.2.0` | Apache-2.0 | 2026-11-17 发布；GitHub 294 stars / 77 forks；周下载 1,010,566 | 因 SFU 架构不采用 |
| `@livekit/react-native-webrtc` | `150.2.0` | MIT；Android `io.github.webrtc-sdk:android-prefixed:150.7871.04` 与 iOS `LiveKitWebRTC = 150.7871.04` | 2026-11-17 更新；GitHub 26 stars / 38 forks；周下载 1,032,950 | 仅作 LiveKit fork 对照 |
| `livekit-client` | `2.26.3`（由 `^2.20.0` 解析） | Apache-2.0 | 周下载 9,462,695 | LiveKit `Room.connect` 需要 URL + token/SFU |

**许可证判断**：

- 主方案和备用方案都间接包含 MPL-2.0 代码：`node-datachannel` → `libdatachannel`，
  `werift` → `mediabunny`。因此“换成 werift 即可完全避开 MPL”并不成立；P2P-02/发布审查
  必须确认 Windows Gateway 分发时保留许可声明并提供 MPL 文件对应的源码可得方式。
- `react-native-webrtc` 包本身是 MIT；Android 原生依赖 `org.jitsi:webrtc` 的 Maven
  metadata 当前 latest 为 `155.0.1`，其 POM 同时声明 Apache-2.0 与 MIT。上游
  `jitsi/webrtc@v155.0.1` 的 `LICENSE` 是 WebRTC project authors 的 BSD-3-Clause，仓库还
  包含 `PATENTS` 和 WebRTC 的第三方组件 notices。实测的 23,408,577 字节
  `webrtc-155.0.1.aar` 顶层没有根 `LICENSE`/`NOTICE` 条目，因此发行方不能只随 AAR 交付，
  必须从固定源码/依赖 SBOM 收集并附带上游及第三方 notices；这是 P2P-06/发布合规硬门禁。
  原生 Jitsi 依赖仍使用动态版本范围，本次没有完成 APK/IPA 编译，不能把 `155.+` /
  `~> 155.0.0` 当作已固定的供应链结论。P2P-06 必须在 Gradle resolution / `Podfile.lock`
  中写成 exact（Android 当前可锁 `155.0.1`），并把解析结果和 notices bundle 回写本文或
  新 ADR。
- `node-datachannel@0.33.7` 的 tag `e572f9232c3b7d9525eff9a981192efd25690a7f` 在
  `CMakeLists.txt` 中固定 `libdatachannel GIT_TAG "v0.24.6"`，所以底层引擎版本可复核；
  npm 平台包仍是预编译二进制，发布前应校验 tarball integrity，并记录构建/签名链。

### 3.1 SBOM、依赖审计与安全更新

审计均在隔离实验目录执行，原始 JSON 未提交进仓库，哈希保存在第 10 节：

| 实验对象 | CycloneDX 结果 | `npm audit --json` | 直接包 OSV 查询 | 解释 |
| --- | --- | --- | --- | --- |
| `node-datachannel@0.33.7` | 3 components | 0 漏洞（3 prod / 9 optional） | 0 条 | npm SBOM 未填出 root/platform 的 license 字段，需用 registry/license 文件补齐；手动核对为 MPL-2.0 |
| `werift@0.29.4` | 15 components（13 MIT、1 BSD-3、1 MPL-2） | 0 漏洞（15 prod） | 0 条 | 无直接已知漏洞；仍须把 `mediabunny` MPL 纳入通知 |
| `react-native-webrtc` 最小 Expo 工程 | 455 components（408 MIT、22 ISC、5 Apache、4 BSD、2 MPL 等） | 11 high / 3 moderate / 0 critical | WebRTC 两个直接包 0 条 | 11 high 均落在 Expo 构建链的 `xcode → simple-plist → plist`（GHSA-rwwr-mcmf-whxp）等传递依赖；不是 WebRTC 业务源码漏洞，但构建机仍需受控 |
| LiveKit 最小 Expo 工程 | SBOM 生成失败 | 11 high / 2 moderate / 0 critical | 两个直接包 0 条 | `npm sbom` 报 `ESBOMPROBLEMS`：嵌套 `react-dom@19.3.1` 要求 `react ^19.3.1`，而 SDK 58 模板固定 `react@19.3.0`；同时存在同一 Expo build-tool 传递告警 |

这说明：

1. 两个 Windows 运行时当前都没有已知直接 npm 漏洞，且都在近两周有更新；但它们不是“免维护”
   依赖。P2P-02 应写入 SBOM、`npm audit`/OSV 定期检查和 libwebrtc/libdatachannel 安全
   更新升级责任人。
2. 升级 `react-native-webrtc` 必须同时复查 Android `155.+` 与 iOS `~> 155.0.0` 的解析，
   不能只锁外层 npm 版本。
3. LiveKit 的 peer dependency 冲突进一步增加了 Expo SDK 58 接入成本；其 SBOM 失败应在
   任何采用决定前解决。

## 4. Windows 运行时环回实测

### 4.1 方法

- 平台：Windows 10.0.26300、x64、Node `v24.13.0`、npm `11.6.2`。
- 两个 peer 均在**同一台 Windows 主机**上，通过本机 UDP host candidates 互连；不配置任何
  STUN/TURN（`iceServers: []`），输出候选仅见 host，未验证 srflx/relay 候选。
- 建立可靠有序二进制 DataChannel；收集脱敏 candidate 类型；测量 40 次 1 KiB echo RTT、
  16 KiB/65,507 B/64 KiB/256 KiB/512 KiB 单消息 echo、256 × 16 KiB 吞吐、10 次建立/关闭
  循环、100 ms 手动取消探针和进程退出行为。
- 每轮关闭 channel 和两个 PeerConnection；`node-datachannel` 在进程退出前显式调用
  `nodeDataChannel.cleanup()`。所有输出中的 IP 都在源脚本中替换为
  `redacted:<type>:<family>`，文档不记录真实地址。
- 这些数字只说明运行时 API、边界和本地开销；**不是**蜂窝/NAT/跨公网性能或成功率证据。

### 4.2 结果

| 指标 | `node-datachannel@0.33.7` | `werift@0.29.4` |
| --- | ---: | ---: |
| 本机候选（每侧，脱敏） | 3（IPv4×2、IPv6×1，均 host/UDP） | 4（IPv4×2、IPv6×2，均 host/UDP） |
| 首次建链 | 75 ms（另一轮 32–35 ms） | 365 ms（显式 `iceGatheringCompletion:"standard"`；默认 blocking 模式曾达 10.3 s/连接） |
| 1 KiB echo RTT p50 / p95 / max | 0.339 / 0.511 / 0.965 ms | 0.849 / 4.099 / 8.802 ms |
| 256 × 16 KiB 环回吞吐 | 4 MiB / 194 ms = **20.63 MiB/s** | 4 MiB / 862 ms = **4.64 MiB/s** |
| DataChannel `maxMessageSize` | **262,144 B** | **65,536 B** |
| 65,507 B 单消息 | 成功 | 成功 |
| 65,536 B 单消息 | 成功 | 超时（1 s 应用超时） |
| 262,144 B 单消息 | 成功（13 ms） | 抛出 `max-message-size exceeded: 262144 > 65536` |
| 524,288 B 单消息 | 抛出 `Message size exceeds limit` | 抛出 `max-message-size exceeded` |
| 10 次建链/关闭循环 | 10–14 ms/轮 | 176–215 ms/轮 |
| 进程内存（探针起止 heap / RSS） | heap 4.62 → 4.75 MB；RSS 54.9 → 72.2 MB；结束后 `activeAfter=["Immediate"]` | heap 12.26 → 19.43 MB；RSS 66.1 → 106.3 MB；结束后 `activeAfter=["PipeWrap"]` |
| Node 模块加载中位数（7 次） | 49.7 ms | 155.5 ms |
| 进程启动墙钟中位数（7 次） | 187.4 ms | 286.4 ms |
| 启动 RSS 中位数（7 次） | 47.6 MB | 60.5 MB |
| `node_modules` 安装体积 | 8.17 MB（182 文件；`.node` 7.45 MB） | 33.91 MB（1,798 文件；主包 18.88 MB） |
| 100 ms 手动取消探针（非失败事件） | 创建 DataChannel 后 `sleep(100)` 主动关闭，总 108 ms；`cleanup()` 后正常退出；`closeCompleted:true` 是探针硬编码值 | 创建 offer 后 `sleep(100)` 主动关闭，总 103 ms；正常退出；未观测到 `failed`/`disconnected` ICE 事件 |

表中 65,507 B 及其它“单消息”测试是**裸 DataChannel 载荷**，不是完整 Noise 外层帧；
65,507 B 应用载荷经 Rust framing 后会是 65,539 B，超出 `werift` 的 65,536 B 声明上限
3 字节。
`activeAfter` 和 heap/RSS 只是 Node/libuv 粗粒度快照，不能证明原生 UDP socket 或线程已经释放；
多个建链周期后 RSS 上升可能是 allocator/预热或泄漏，必须用 native 资源和长周期测试区分。

### 4.3 关键发现

1. **64 KiB 边界必须成为共享合同的一部分。** 65,507 B 应用载荷 + 12 B 记录头 + 16 B AEAD
   tag + 4 B 外层长度 = **65,539 B 外层帧**。`node-datachannel` 的 262,144 B 上限可容纳；
   `werift` 的 65,536 B 上限不可容纳（本轮 65,536 B 裸发送还发生了超时）；现有 TS
   `open()` 最多允许 65,535 B 外层帧，即 65,503 B 应用载荷，而 `seal()`/Rust 仍可产生
   65,539 B 帧。`mobile-protocol-v1` 默认允许 256 KiB snapshot 页和 512 KiB 附件块，也都
   大于单条 Noise/DataChannel 消息。P2P-02 必须统一 TS/Rust 边界并定义版本化的 P2P 分帧/
   重组协议：每条 DataChannel 二进制消息恰好装一条完整 Noise 记录，在进入
   `mobile-protocol-v1` 前重组；不得把 512 KiB 直接塞进一条消息，也不得更改既有 Noise
   记录语义到处透传。
2. **`werift` 必须使用 trickle ICE。** 其 0.29.4 的默认 `iceGatheringCompletion:"blocking"`
   在本次 Windows 主机上每连接约 10.3 s；显式设为 `standard` 才回到上面的 365 ms 基线。
   这与 #460 的“直连尝试独立超时、不能阻塞 Relay”直接相关。
3. **`node-datachannel` 的 `cleanup()` 不能省略。** 单独调用 `PeerConnection.close()` 后，
   生命周期子进程在 8 s 观察窗口内没有退出；显式调用 `nodeDataChannel.cleanup()` 后，同一
   脚本在窗口内退出（exit 0）。`cleanup()` 是进程级清理，应只在 Gateway 退出/受控重建运行时
   时调用，不能作为每次 P2P 尝试的局部清理；局部尝试仍要关闭 channel/PC，并另行验证
   没有悬挂 socket/线程。
4. **只看候选或理论类型不能切换。** 两个实现的本地候选和 `datachannel-open` 都能在几十到
   几百毫秒内出现，但这不说明跨 NAT 可连；必须按 #460 做实际端到端帧测试和质量样本。
5. **100 ms 探针只是手动取消，不是观测到的 ICE 失败。** 两个探针都先创建连接/offer、
   `sleep(100)` 后主动调用 `close()`；`node-datachannel` 输出的 `closeCompleted:true` 甚至
   是硬编码字段。它们只说明脚本能在主动关闭后返回，不能证明协议栈发出了 `failed` 事件，
   不能证明 native socket/线程已释放，也不能证明并发 Relay 连接仍保持可用。失败事件、
   退避/重试上限、Relay 不阻塞和资源计数必须由 P2P-06/P2P-07 的新测试证明。

### 4.4 未测项目

- 未运行 `react-native-webrtc` 与两个 Gateway 实现的实际互操作（APK 未产出）。
- 未测 STUN candidate gathering、srflx、IPv6 跨网、符号 NAT/CGNAT、企业防火墙、UDP 被封、
  代理/VPN 接管和 Wi-Fi↔蜂窝切换；不能给出真实直连成功率或 p95 网络延迟。
- 未观测真实 ICE `failed`/超时事件：本轮所谓失败探针仅为 100 ms 后主动 `close()`（其中
  `node-datachannel` 的 `closeCompleted` 为硬编码 true），不能替代失败关闭、退避、重试上限、
  并发 Relay 保持或 native 资源计数验证。
- 未测 Noise + DataChannel 双重加密和 Windows Gateway Noise sidecar 的真实成本。现有
  `noise_gateway.rs` 通过 stdio JSON-lines 和十六进制字符串传输帧：每个二进制字节扩成两个
  十六进制字符，再加 JSON 和管道开销。P2P-06/P2P-07 必须在目标 ARM 手机上测这份开销，
  并把 sidecar IPC 改为二进制或有界批处理的权利留到 P2P-02 评审；在测出数据前不能把环回
  WebRTC 吞吐当成用户可用吞吐。
- 未完成 Windows Gateway 正式安装包的完整增量体积；上表只给出隔离运行时安装体积、冷加载
  与启动数据。P2P-07 合入前须记录签名包体的实际增量。

## 5. Expo/Android 构建实测与阻塞

### 5.1 实验工程与版本

使用 `create-expo-app@latest --template blank-typescript` 生成的空白 TypeScript 工程，但保持
与仓库一致的核心版本：

- `expo@~58.1.4`（实际安装 `58.1.4`）
- `react@19.3.0`、`react-native@0.88.2`、`expo-dev-client@58.0.23`
- 候选一：`react-native-webrtc@155.0.2` +
  `@config-plugins/react-native-webrtc@15.0.2`
- 候选二：`@livekit/react-native@3.2.0` + `@livekit/react-native-webrtc@150.2.0` +
  `@livekit/react-native-expo-plugin@1.2.0` + `livekit-client@2.26.3`
- 基线：同一模板仅加 `expo-dev-client@58.0.23`

实验工程均位于仓库外/忽略目录，未修改仓库 `mobile/`、`package.json` 或生产依赖。

### 5.2 `expo prebuild` 结果

- 在仓库中文工作树路径 `C:\Projects\AI创作\...` 下，`npx expo prebuild --platform android
  --no-install --clean` 失败：
  `AssertionError [ERR_ASSERTION]: [android.dangerous]: withAndroidDangerousBaseMod: Project
  file "MainApplication" does not exist in android project for root ...`。
- 相同依赖和配置复制到纯 ASCII 路径 `C:\Projects\p2p-runtime-spike\...` 后，基线、WebRTC、
  LiveKit 三套工程均完成 Android `prebuild`。这说明当前工具链存在 Windows 中文路径问题，
  或至少验证了必须把构建工作目录放在 ASCII 路径的可行绕行；发布构建必须把这一点写进
  P2P-06 的构建脚本/CI（在 ASCII 根目录生成或固定工作目录），不能假设开发机能用中文目录。
- ASCII 路径的 prebuild 生成清单（不是最终 APK merged manifest，因为 APK 未构建）如下：
  - 基线：`INTERNET`、`READ_EXTERNAL_STORAGE`、`SYSTEM_ALERT_WINDOW`、`VIBRATE`、
    `WRITE_EXTERNAL_STORAGE`。
  - `react-native-webrtc` 默认插件：在基线之外加入
    `ACCESS_NETWORK_STATE`、`BLUETOOTH`、`CAMERA`、`MODIFY_AUDIO_SETTINGS`、
    `RECORD_AUDIO`、`WAKE_LOCK`。数据通道不需要摄像头、麦克风、蓝牙或音频修改权限。
  - 使用 Expo `android.blockedPermissions` 移除 CAMERA/RECORD_AUDIO/BLUETOOTH/
    MODIFY_AUDIO_SETTINGS/SYSTEM_ALERT_WINDOW/WAKE_LOCK/存储/VIBRATE 后，生成清单只保留
    `INTERNET` 与 `ACCESS_NETWORK_STATE`，并对被移除项写入 `tools:node="remove"`。该做法
    方向正确，但仍须在完成后检查最终 merged manifest（本票未完成 APK）。
  - LiveKit 配置插件只添加 Pod source / 可选音频配置，没有给 Android 清单默认加相机/麦克风
    权限；其 `react-dom` peer 冲突见第 3.1 节。

### 5.3 Gradle 构建结果

实际尝试的是 `:app:assembleRelease`，最终**没有产出 APK 或 AAB**。失败链和限制如下：

1. 初始环境没有 Java/Gradle；Gradle 在未配置 JVM 代理时无法解析
   `org.gradle.toolchains.foojay-resolver-convention:1.0.0`。设置 Gradle JVM HTTP/HTTPS
   proxy 后依赖解析继续。
2. 在 JDK 17（Temurin `17.0.21.1+2`）和 Android SDK/NDK 下，Gradle 自动安装了
   NDK `27.1.12297006`、Build-Tools `37.0.0`、Platform `37.0`，随后在
   `:app:configureCMakeRelWithDebInfo[arm64-v8a]` 与
   `:expo-modules-core:configureCMakeRelWithDebInfo[arm64-v8a]` 的 prefab 阶段失败：
   JDK 17 的 `java` 不接受 AGP 生成的 `--enable-native-access ALL-UNNAMED` 参数。
3. 切换到 Microsoft OpenJDK `21.0.13.1` 后，Gradle 能为构建运行，但 Android Gradle
   plugin 的 Kotlin 设置插件要求 Java 17 toolchain；未把 JDK 17 路径注册给 toolchain
   发现时，foojay 下载 GitHub release asset 失败。随后准备同时提供 JDK 21 + JDK 17
   installation paths，但按协调器磁盘安全要求停止了构建；**没有把“能启动构建”写成
   “构建成功”**。
4. 本机 `C:` 当时因 SDK/NDK/Gradle 缓存和多个 `node_modules` 接近耗尽，协调器要求停止；
   所有重复 `node_modules`、生成 `android/` 与失败 build 输出已在报告前清理，保留了
   日志、清单、锁文件、SBOM、探针 JSON 与源码小文件。

下一次有足够磁盘的独立构建机应使用：ASCII 路径、JDK 21 作为 Gradle JVM、JDK 17 注册为
Kotlin toolchain、单一 Android SDK/NDK 缓存，并显式使用代理。命令形态见第 10 节。

### 5.4 MuMu 与真机边界

协调器提供的 MuMu 实例为 `SM-A536E`、Android 15/API 35、x86_64 + arm64-v8a；但本实验未
产出可安装 APK，且标准 adb 端口仍为 offline，因此**没有完成 MuMu 安装/界面/逻辑实测**。
即使后续构建成功，MuMu 只能证明构建、页面和逻辑状态，不能证明真实蜂窝网络直连成功率、
运营商 CGNAT、代理/VPN、iOS 本地网络权限或前后台行为。那些结论只能由 P2P-12 真机验收给出。

## 6. iOS、权限、代理与生命周期

### 6.1 iOS 构建边界

- 本机 Windows 实验环境没有 macOS/Xcode/CocoaPods，**未执行 iOS prebuild、pod install、
  xcodebuild archive、IPA 体积或模拟器/真机安装**。没有 iOS 证据不等于 iOS 可用。
- `react-native-webrtc@155.0.2` podspec 声明 iOS 14.0+，依赖
  `JitsiWebRTC ~> 155.0.0`；`@config-plugins/react-native-webrtc` 会在 Info.plist 写入
  `NSCameraUsageDescription` / `NSMicrophoneUsageDescription` 并关闭 bitcode。数据通道构建
  不应保留未使用的相机/麦克风权限文案；P2P-06 需要自有配置插件或后处理，确保只声明实际
  使用的能力。
- iOS 14+ 的 Local Network 隐私会影响本地网络候选和局域网直连。正式实现应声明有意义的
  `NSLocalNetworkUsageDescription`，由系统在首次需要的访问时授权；用户拒绝时仍必须可用
  Relay，不能要求改设置或重试到成功。是否还需要 Bonjour service 声明、拒绝时是阻断 host
  candidate 还是允许公网映射，须在真实 iPhone 上验证。
- 系统 VPN/代理和 iOS 后台挂起是平台行为，不由应用控制。普通前台进程无法保证后台常驻
  UDP/DataChannel 和直连；Push 唤醒后也必须重新认证、重连和 resync。P2P 不得承诺后台
  直连在线。

### 6.2 权限矩阵

| 项目 | Android | iOS |
| --- | --- | --- |
| 网络 | 只需 `INTERNET`；`ACCESS_NETWORK_STATE` 用于网络变化感知 | 无需额外摄像头/麦克风权限即可尝试数据通道；WSS 由 Relay 提供 |
| 数据通道媒体权限 | **不请求** CAMERA/RECORD_AUDIO/BLUETOOTH/MODIFY_AUDIO_SETTINGS | **不保留** camera/mic usage description，除非未来确需媒体功能 |
| 本地网络 | Android 普通 UDP/socket 不触发运行时本地网络授权 | iOS 14+ 需要系统 Local Network 授权；拒绝即保持 Relay |
| 特殊权限 | 不需要 VPN service、wireless debugging、overlay 或常驻前台服务 | 不需要 VPN/Packet Tunnel；后台网络由系统挂起 |

### 6.3 代理、VPN 与 NAT 限制

- 系统级 VPN（Android `VpnService` / iOS Network Extension）、强制代理、企业防火墙可以接管
  或阻断 App 的 UDP/TCP。普通 PAC/HTTP 代理未必接管原始 UDP，但平台策略和应用无权重写
  系统路由；不能承诺“绕过代理”。
- 移动系统在应用层通常不能阻止系统 VPN 捕获 WebRTC socket。最多只能检测连接失败、退出
  候选收集并保留 Relay，界面继续显示“正在通过中继连接”。
- STUN 只回答外部看到的地址；对称 NAT、CGNAT、UDP 被禁、企业 DNS/防火墙都可能使打洞失败。
  失败是正常分支，不是异常告警；初版不自动建 TURN，只有 #462 有证据证明 Relay 无法满足
  无缝恢复/兼容性时才另开票。

### 6.4 后台、前后台与网络切换

1. App 进入后台：立即停止新的 candidate/直连尝试，取消超时器和质量采样；在系统挂起前关闭
   DataChannel/`RTCPeerConnection`，保留可恢复的 Relay 重连状态，不假定 socket 仍有效。
2. App 回前台：先等待 Relay 重新认证与快照/resync，再创建全新的 PeerConnection、candidate
   集合和 Noise 会话代际；禁止复用后台前的旧候选或旧 Noise 密钥。
3. Wi-Fi↔蜂窝、VPN 开关、网络丢失：旧的 ICE generation 立即作废；关闭并释放旧 PC/DC，
   用退避/抖动重新评估。不能因为 ICE 库自动重启而把旧代际继续用于业务帧。
4. 清理要求：`pc.close()`、`dc.close()`、取消 candidate timers、清理 native handle 和
   Noise session；后台切换后不得保留候选探测循环或后台重连风暴。Node 探针只能证明
   Windows 运行时 API 能在约 0.1 s 内关闭；移动原生层是否释放线程/socket/句柄仍待
   P2P-06 真机验证。

## 7. 失败关闭与自动路径的运行时合同

P2P-02 应冻结以下行为，而不是留到 UI 实现时再决定：

- **Relay 永远先可用**：P2P 尝试不阻塞首连、不阻塞当前读取/写入，也不替换默认 Relay
  连接；失败后稳定回到“通过中继连接”，不出现等待打洞的空白页。
- **身份先于数据**：建立候选路径后先做新的 `Noise_IK`（P2P route binding、双方身份/
  key epoch/grant revision/代际/随机数）握手，再做加密回声和连续质量采样；DTLS 指纹只能
  作为 WebRTC 本地传输属性，不能作为 Gateway/设备授权依据。
- **写入安全**：切换只在没有 in-flight/未知写操作的边界进行；旧 Relay 在新路径认证成功前
  不主动断开。存在未知写结果时保留 `outcome_unknown`，只允许原 `operationId` 的只读
  状态查询，禁止换路重放。切换后订阅必须从快照/游标恢复，不能沿用旧 `connectionEpoch`。
- **路径状态机**：至少区分 `relay_only`、`probing`、`direct_verifying`、`direct`、
  `fallback`、`blocked`、`revoked`；用户界面只显示实际生效路径和简明原因，不暴露 IP、
  端口、候选类型或内部错误。
- **远程关闭与配额**：直连策略可由 Gateway/Relay 关闭；有最大并发尝试、独立超时、重试
  上限和退避，UDP 不可用或 policy 关闭时不能产生重连风暴。
- **权限拒绝**：Android/iOS 拒绝本地网络或其他可选权限时，不弹出重试死循环，直接保留
  Relay 并记录有界诊断。

## 8. P2P-02 必须锁定的输入

下列输入一旦按下表拍板，P2P-02 不需要重新做一轮广泛运行时选型：

1. **运行时与供应链**：锁定主方案
   `react-native-webrtc@155.0.2` + `node-datachannel@0.33.7`/`libdatachannel v0.24.6`，
   `werift@0.29.4` 为备选；明确 MPL-2.0 允许策略、每端 exact 原生版本锁定方式、SBOM/
   漏洞扫描和升级责任人。Android 必须把 `org.jitsi:webrtc:155.+` 覆盖成 exact（Maven
   metadata 当前为 `155.0.1`）；iOS 必须把 `JitsiWebRTC ~> 155.0.0` 写入 lockfile。发行
   合规包必须同时包含 wrapper MIT、Jitsi Maven POM 的 Apache-2.0 + MIT、WebRTC 上游
   BSD-3-Clause `LICENSE`/`PATENTS` 及完整第三方 notices。
2. **DataChannel 与 Noise 记录映射**：可靠有序 binary DataChannel；二进制消息与 Noise
   记录一一对应；定义 P2P 分帧/重组层（版本、stream/message ID、总长、offset、代际、
   seq/ACK、缺口/乱序/重复处理），并先解决 65,507 B 载荷 → 65,539 B Rust 外层帧、
   TS `open()` 65,535 B 外层帧（65,503 B 载荷）上限、`werift` 65,536 B 上限之间的不一致，
   同时为 256 KiB snapshot 页和 512 KiB 附件块提供合法路径。不得把 DTLS 当 Noise 替代品。
3. **P2P 绑定与握手**：扩展 `RouteBinding`，加入 P2P route/候选票据/代际绑定，明确
   `gatewayId`、`deviceId`、双方 key epoch、`grantRevision`、协议版本、能力摘要、随机数
   和候选票据的 transcript 字段；规定每次路径变化都新建 `Noise_IK`，旧 Relay Noise
   会话不可迁移。
4. **角色与信令**：固定手机/ Gateway 的 offer/answer、glare/tie-break、单 DataChannel
   标签、候选短时票据格式、TTL、数量上限、重放/撤回语义，以及 Relaying/STUN 与自建
   Relay 的隔离部署；信令必须不可解析业务内容、不可记录完整令牌/原始 IP。
5. **Switch 与恢复**：定义 Relay + P2P 并存时的最小控制信道、质量采样窗口、切换前后
   的 operation 边界、旧路关闭顺序和 snapshot/cursor/connectionEpoch 重建规则；未知
   写操作和撤销时的失败关闭矩阵必须与 ADR 0038/0039 一致。
6. **STUN/TURN 决定**：自建 STUN 的独立 UDP 入口、健康检查、配置合同和隐私保留；初版
   禁用公共 STUN/TURN，且不把 Cloudflare Tunnel 当作 UDP STUN 代理。TURN 只有在
   Relay 无法满足验收时另立票。
7. **Expo/移动权限插件**：P2P-06 拥有数据通道专用配置插件，移除默认 media、蓝牙、
   overlay、wake-lock、存储权限和未使用 iOS usage description；明确 Android 最终 merged
   manifest 检查；iOS Local Network 文案和拒绝路径通过真机验证后再定稿。
8. **生命周期与资源合同**：AppState、ConnectivityManager/NetInfo、权限拒绝、后台、断网、
   VPN 切换均取消旧 generation；定义 `RTCPeerConnection.close()`、DataChannel close、
   native handle/Noise session close 的确认信号。Windows 侧明确仅在 Gateway 退出或
   运行时整体重建时调用 `nodeDataChannel.cleanup()`；每次尝试必须局部关闭。
9. **性能与观测门禁**：以实测 Relay 基线对比 RTT/吞吐/断线率，再决定自动切换阈值；
   不预设没有测量依据的百分比。聚合日志只记录路径/代际、结果、字节数、重试和错误码，
   禁止业务内容、SSID、IP、完整 token；P2P-06/P2P-07 必须补测 Noise + DataChannel +
   sidecar stdio 双重加密吞吐和 CPU/内存，再允许生产灰度。
10. **系统边界文案**：系统 VPN/强制代理、公司防火墙、对称 NAT/CGNAT、iOS 后台挂起都
    可能让直连失败；UI 只显示实际 Relay/直连状态，不能提示用户安装 VPN、改代理或选择
    网络模式。

## 9. 剩余未知与进入实现前的门禁

以下项目保持“未验证”，不能由本文件的环回探针或 prebuild 结果替代：

- Android `assembleRelease`/`assembleDebug`、AAB/APK 增量大小、最终 merged manifest、
  native `.so` 的 ABI 覆盖与 16 KB page 对齐；MuMu 安装/启动/日志。
- iOS Xcode archive、IPA 增量、CocoaPods 锁定、ATS/本地网络权限/拒绝流程、后台挂起和
  前台恢复。
- `react-native-webrtc` 与 `node-datachannel` 的实际端到端 DataChannel 互通、候选收集/
  建链/断开/重复建链；相邻探针只证明了 Windows 端两个实现。
- 真实 ICE `failed`/`disconnected`/超时事件、native socket/线程句柄计数、并发 Relay 保持、
  退避与重试上限；本轮的 100 ms 手动取消探针不能证明这些行为。
- Noise + DTLS/SCTP 双重加密和 `noise_gateway` stdio hex/JSON 开销的真实吞吐、p50/p95、
  CPU 和内存；现有代码的 hex 传输可能把每字节扩成两字节，不能省略测量。
- 真实 STUN 地址发现、CGNAT/NAT 类型、IPv6、UDP 被封、HTTP/SOCKS 代理、系统 VPN、
  Wi-Fi/蜂窝切换、前后台与后台推送唤醒后的恢复成功率。
- Windows Gateway 正式安装包体积/冷启动、预编译 `node_datachannel.node` 的签名与
  AV/供应链验收、MPL-2.0 通知/源码可得性和所有直接/传递漏洞的发布审批。
- Android/iOS 原生 WebRTC/第三方 notices 的最终清单与发行包内放置方式；Maven POM
  license 字段本身不等于完整第三方合规包。
- iOS/Android 运行时安全更新节奏与 `snow` 审计门禁（后者仍由 ADR 0039 管理，本票不
  改变其结论）。

## 10. 复现命令与脱敏证据

### 10.1 版本与本机环境

```text
Windows 10.0.26300 x64, PowerShell 7
Node v24.13.0 / npm 11.6.2 / Git 2.51.0.windows.2
Rust 1.100.1 / Cargo 1.100.1（本票未构建 Rust）
Android platform-tools 37.0.3, sdkmanager 19.0（cmdline-tools 13114758）
尝试 JDK：Temurin 17.0.21.1+2、Microsoft Build of OpenJDK 21.0.13.1
Android SDK/NDK（仅失败构建使用）：Build-Tools 37.0.0、Platform 37.0、NDK 27.1.12297006
MuMu 实例 0：SM-A536E / Android 15 / API 35 / x86_64 + arm64-v8a（未安装 APK）
```

### 10.2 Windows 运行时探针

隔离目录中的关键动作（脚本为一次性实验文件，未随 Issue 合并）：

```powershell
cd <spike>/node-datachannel
node --expose-gc probe.cjs

cd <spike>/node-werift
node --expose-gc probe.mjs

cd <spike>
node startup-benchmark.cjs
```

`node-datachannel` 探针核心是 `PeerConnection` + `createDataChannel("sovrel", {ordered:true})`
和二进制 echo；`werift` 探针核心是 `RTCPeerConnection({iceServers:[],
iceGatheringCompletion:"standard"})` + `createDataChannel`。两者都执行 40 次 1 KiB echo、
阶段大小测试（16 KiB/65,507 B/64 KiB/256 KiB/512 KiB）、256 × 16 KiB 吞吐、10 次建链/
关闭循环、100 ms 手动取消探针。输出文件在源脚本写入前把候选地址替换为
`redacted:<type>:<family>`。

### 10.3 `prebuild`、审计与 Android 构建命令

```powershell
# 先确保工作目录在纯 ASCII 路径；中文路径的失败记录见第 5.2 节
npx expo prebuild --platform android --no-install --clean

# 生成审计与 SBOM（每个隔离候选目录执行）
npm audit --json > audit.json
npm sbom --sbom-format cyclonedx > sbom.cdx.json

# 核对 Android 原生依赖版本与许可（不依赖 APK）
Invoke-WebRequest https://repo1.maven.org/maven2/org/jitsi/webrtc/maven-metadata.xml
Invoke-WebRequest https://repo1.maven.org/maven2/org/jitsi/webrtc/155.0.1/webrtc-155.0.1.pom

# 有足够磁盘时的 Android 构建尝试（本票因磁盘安全停止，未完成）
$env:JAVA_HOME = '<jdk-21>'
$env:ANDROID_HOME = '<single-android-sdk>'
$env:ANDROID_SDK_ROOT = $env:ANDROID_HOME
$env:GRADLE_OPTS = '-Dhttps.proxyHost=<proxy-host> -Dhttps.proxyPort=<proxy-port> -Dorg.gradle.java.installations.paths=<jdk-17>'
.\gradlew.bat :app:assembleRelease --no-daemon --console=plain
```

### 10.4 证据文件与 SHA-256

下列文件保留在本次实验的忽略目录 `C:\Projects\AI创作\.artifacts\p2p-runtime-spike\`
（未提交进仓库；内容已脱敏，路径只供本工作区复核）：

| 文件 | 大小（bytes） | SHA-256 |
| --- | ---: | --- |
| `node-datachannel/probe-output.json` | 1,749 | `18968F92C2BAD98909DB6A71B0A0F4C0061DD5DAAB0F796244F63D7FF13E45EF` |
| `node-werift/probe-output.json` | 2,495 | `318733B888E145FD154C757526DC8DCFE471D6B2624B15EB99222498AD3314BB` |
| `startup-benchmark.json` | 3,069 | `2BEACD08BCA2B19CB4E1B1BC1429B8320284CE97C70543CF4A4073CC4824C7A3` |
| `node-datachannel/audit.json` | 381 | `BFCE5CBD2384C5BCDBDB4EE34B27C29246644BD93684D6CFE4B11F1963AD4682` |
| `node-datachannel/sbom.cdx.json` | 4,421 | `AF8E46518AD4281897692D9D503FC8C727D053181D1B618045BA4F0D5453A543` |
| `node-werift/audit.json` | 382 | `607B3409838DC7CC105B455DF3ADDEDCBE3814503765217E5D3C390F503F6BB5` |
| `node-werift/sbom.cdx.json` | 20,145 | `8E2357B73C385FCCBD425023DC111DEB9608268161D4F2DBEB11203A3FB9AE98` |
| `webrtc/audit.json` | 8,780 | `BF23E60ADD76C633086ECD18C92047336B7D9B8B315BBC9649EC09617F89FF63` |
| `webrtc/sbom.cdx.json` | 563,712 | `46CDE8AA597D373AA07A0478224356A3DB0561678D43F8564CFE8F8A343B1CC8` |
| `livekit/audit.json` | 8,230 | `681BB1B2B1C39676A6BBA60C14DD0C26434D59A12AA5EC7AE350FDCFCC65578F` |

构建失败原始日志仍在 `C:\Projects\p2p-runtime-spike\baseline-build*.log`；预生成清单副本在
`.artifacts\p2p-runtime-spike\evidence\{baseline,webrtc,livekit}\AndroidManifest.xml`。
本票未把原始实验依赖、构建目录、APK 或任何 secret 写入仓库。
