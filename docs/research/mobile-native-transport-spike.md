# M13 移动原生传输、端到端加密与安全存储 Spike

- Date: 2026-12-19
- Issue: #391 / M13.5
- Status: Conditional Go，仅允许进入隔离原型；生产发布仍有硬门禁
- Scope: Expo Development Build 所需的 SSH 固定转发、应用层 E2EE、移动密钥保管与原生桥接

## 1. 结论摘要

### 1.1 决策

| 领域 | 决策 | 可以立即做 | 发布前仍须证明 |
| --- | --- | --- | --- |
| SSH 直连 | **Conditional Go** | 使用固定版本 `@osuki-dev/react-native-ssh` 做隔离原型，目标只允许 `forwardLocal("127.0.0.1", <mobileProtocolPort>)` | 在真实 iOS/Android + Windows OpenSSH 上完成转发限制测试；解决 PEM 进入 JS 的密钥边界；评估年轻封装库的供应链风险 |
| E2EE 信道 | **Conditional Go** | 在共享 Rust 安全核心中评估 `snow` 的 Noise 实现，并先冻结 protocol name、身份绑定和测试向量 | `snow` 未正式审计；公共 Relay 前必须独立密码学审查、负向测试、fuzzing 和依赖锁定 |
| 安全存储 | **Go，但必须区分硬件能力** | 使用 Keychain/Keystore 保护种子或包装密钥，并由原生模块执行签名与解包 | iOS Secure Enclave 只支持 P-256，不能直接承载现有 Ed25519/X25519 种子；ADR 0039 必须明确硬件身份与软件身份策略 |
| 原生桥接 | **优先 Nitro + 单一 Rust 安全核心** | 与现有候选 SSH 包共用 Nitro/C++/Rust 模式，避免 Swift/Kotlin 各实现一套协议 | 自行编写的桥接层和密钥入口需安全审查，特别是内存、生命周期与错误处理 |
| 后台连接 | **不承诺常驻** | 前台保持 SSH 或 Relay；退后台后依赖 Relay 推送，回前台重新认证与 resync | iOS、Android 真机后台/Doze/省电模式验证 |

本轮完成的是版本、许可证、源码 API、平台限制和本机环境核对。没有 iOS/Android 开发构建、真机、真实 Windows OpenSSH 登录或密码学性能验证，因此不构成生产可发布结论。

### 1.2 推荐实现形态

1. 原型阶段可固定使用 `@osuki-dev/react-native-ssh@0.3.1`。它基于 Rust `russh` 与 Nitro Modules，已提供 Expo Development Build 可用的 `direct-tcpip` 本地固定转发和 Host Key 回调。
2. 生产阶段不应依赖把 PEM 私钥传入 JavaScript 的接口。需要 fork/扩展该模块或自建窄 Nitro 模块，使 OS Keychain/Keystore 或原生 Rust 核心持有密钥，向传输层提供受限签名器。
3. E2EE 使用经过评审的完整 Noise 实现 `snow`，不使用现有 SecretBundle 的 X25519/HKDF/AES-GCM 组合直接手写长期会话协议。`snow` 明确没有正式审计，审计是公共 Relay 的发布门禁。
4. 手机、Gateway 与 Relay 之间只暴露高层命令，例如 `forward_to_mobile_protocol`、`seal_frame`、`open_frame`、`sign_pairing_challenge`。不把“任意 SSH 命令”“任意 ECDH”“原始私钥”暴露给 JS。
5. SSH隧道天然只保护手机到 Windows 的链路，不证明连接者拥有移动设备 grant。Gateway 仍必须验证设备身份、配对授权和操作 scope；本机其他 App 也可能访问 loopback 监听端口，因此不能把“连接到了 127.0.0.1”当作已认证。

## 2. 证据等级与本机环境

### 2.1 证据等级

- **已验证事实**：远程包注册表返回的版本/许可证/发布时间；官方文档与源码阅读；下载到忽略目录的 crate/npm 包内容；本机命令与文件版本。
- **设计推论**：根据 API 与平台限制推导的推荐架构、风险和门禁。
- **未验证事项**：真实 iOS/Android 构建、真机 SSH、Windows OpenSSH 账号限制、Noise 吞吐/内存、App Store/Google Play 最终包体、后台推送端到端。

### 2.2 本次环境

2026-12-19 在本机核对：

| 项 | 结果 |
| --- | --- |
| OS | Windows NT 10.0.26300.0 / AMD64 |
| Rust | `rustc 1.100.1`，`cargo 1.100.1` |
| Node/npm | Node `v24.13.0`，npm `11.6.2` |
| Windows OpenSSH | 客户端 `OpenSSH_for_Windows_9.5p2`；`C:\Windows\System32\OpenSSH\sshd.exe` 文件版本 `9.5.6.5` |
| 移动构建环境 | 无 Java、Gradle、Bun、Xcode、CocoaPods；存在 `adb.exe`，未设置 `ANDROID_HOME` / `ANDROID_SDK_ROOT` |

因此本轮不能执行 Expo prebuild、Android Gradle 构建、iOS archive、真机安装或 Windows 隔离账号 SSH 集成测试。

## 3. 候选版本、许可证与维护状态

以下是 2026-12-19 从 npm/crates.io 元数据和官方包源码核对的结果。版本号是 Spike 固定基线，不代表后续自动升级。

| 组件 | 核验版本 | 许可证 | 维护/成熟度证据 | 判断 |
| --- | --- | --- | --- | --- |
| `@osuki-dev/react-native-ssh` | 0.3.1 | Apache-2.0 | 首次发布 2026-09-02，2026-10-22 发布 0.3.1，共 5 个版本 | 功能高度匹配，但非常年轻，必须锁定版本与供应链核验 |
| `russh` | 0.66.2 | Apache-2.0 | 2026-12-15 更新；支持客户端、Host Key 回调、`direct-tcpip`、自定义 `Signer` | 适合作为 SSH 内核；候选包底层即使用它 |
| `ssh2` / libssh2 | 0.9.7 | MIT OR Apache-2.0 | 2026-11-10 更新；通过 `libssh2-sys` 调用 C 库 | 可转发但跨平台交叉编译与 OpenSSL/libssh2 绑定复杂，不优先 |
| `snow` | 0.10.3 | Apache-2.0 OR MIT | 2026-12-01 更新；完整 Noise rev34 实现；README 明确“未接受正式审计” | 最小自研风险，但公共 Relay 前需要独立审查 |
| `react-native-nitro-modules` | 0.37.2 | MIT | 2026-12-19 更新；候选 SSH 包使用 0.37.1 代际 | 推荐桥接层 |
| `uniffi` | 0.33.0 | MPL-2.0 | 2026-11-25 更新 | 可用，但当前 React Native 场景还需 Nitro 包装，并对 MPL 做合规审查 |
| `expo-secure-store` | 58.0.4 | MIT | Expo SDK 58 当前包；依赖 `expo:*` | 可存小令牌/包装材料，但会把值返回 JS，不等同原生密钥库 |
| `expo-local-authentication` | 58.0.3 | MIT | 支持强/弱生物识别级别、Face ID 权限与设备回退策略 | 用于清晰的用户确认和平台能力探测，不单独充当密钥证明 |
| `react-native-keychain` | 11.0.0 | MIT | 明确封装 Apple Keychain 与 Android Keystore；可要求硬件级密钥 | 适合凭据/包装密钥；返回秘密到 JS，严格私钥签名仍需原生窄接口 |
| `@noble/{hashes,ciphers,curves}` | 2.5.1 / 2.5.0 / 2.5.1 | MIT | 活跃的纯 TypeScript 基础原语 | 不应基于这些原语自行拼装 Noise 协议 |

## 4. SSH 固定转发

### 4.1 `@osuki-dev/react-native-ssh@0.3.1` 已核验能力

从已发布 npm 包源码和 README 核对：

- 使用 `russh`（Rust）+ Nitro Modules；提供 iOS/Android 预编译静态库，应用构建不要求使用方安装 Rust 工具链。
- 要求 React Native ≥ 0.79 新架构或 Expo SDK ≥ 53，且需要 Expo Development Build。Expo Go 不能加载该原生模块。
- 平台声明：iOS 15.1+；Android 7 / API 24+，预编译库仅 `arm64-v8a` 与 `x86_64`，说明 16 KB page ready。
- 提供 `forwardLocal({remoteHost, remotePort, bindAddress?, localPort?, maxConnections?})`，内部为 `direct-tcpip`。
- `bindAddress` 默认且只允许 `127.0.0.1` 一类 loopback；返回 `http://127.0.0.1:<localPort>`，可供 `fetch`、WebSocket 或 SDK 使用。
- 连接断开时自动关闭转发；SSH window flow control 提供背压；README 声明默认连接上限 64。源码暴露 `maxConnections`，测试要求显式规范化和连接计数。
- `verifyHostKey` 回调得到算法、SHA-256 fingerprint 和公钥，库不代替 App 持久化信任。推荐同时固定 fingerprint 和 `hostKeyAlgorithms`，防止服务器切换密钥类型绕过简单字符串比较。
- 支持密码、public key、keyboard-interactive；库自身不持久化密码或私钥。
- 内置 RSA 用户密钥有上游 timing advisory，README 明确建议 Ed25519/ECDSA。本项目不得默认使用 RSA 用户密钥。

### 4.2 包体影响

对已发布包解包测量：

| 产物 | 大小 |
| --- | ---: |
| npm tarball | 16,345,501 bytes，约 15.59 MiB |
| npm `dist.unpackedSize` 元数据 | 52,253,918 bytes，约 49.83 MiB |
| iOS 原生目录合计 | 26.12 MiB |
| iOS 设备 `librnssh_ffi.a` | 8.35 MiB |
| iOS 模拟器 `librnssh_ffi.a` | 17.75 MiB |
| Android `arm64-v8a/librnssh_ffi.a` | 11.24 MiB |
| Android `x86_64/librnssh_ffi.a` | 12.22 MiB |

这些是归档/静态库大小，不是最终 IPA/APK 增量。App Store 会裁剪模拟器架构，静态链接后 dead stripping 也会缩减；Google Play 15/16 KB page、ABI 过滤和 app bundle 交付会改变最终体积。必须在真候选构建中分别记录 APK/AAB/IPA 增量和内存峰值，不能把 npm 包 52 MB 直接当应用体积承诺。

### 4.3 不满足严格密钥边界之处

该库的 `connect({ auth: { type: "privateKey", privateKey: PEM } })` 和 `generateKeyPair()` API 都会让私钥材料进入 JavaScript 字符串；其 Rust 侧会 `Zeroizing` 密码、PEM 和口令，但经过 JS 的内存副本不在其控制范围。

ADR 0016 的桌面约束是私钥、seed 和签名字节不得返回给 JavaScript。若移动端沿用同等严格边界，当前封装不能原样通过：

1. **原型可接受方式**：固定版本包 + SecureStore/Keychain 保存加密 PEM，仅在连接瞬间解出给 Rust；明确这是原型风险，不作为最终安全证明。
2. **生产建议**：fork/扩展该模块或自建窄 Nitro 模块，由原生核心/OS 密钥库持有私钥，Rust 侧只返回公钥/指纹，并通过自定义 signer 完成 SSH challenge。
3. `russh 0.66.2` 已提供 `auth::Signer` trait 与 `authenticate_publickey_with`，允许认证签名委托给外部原生 signer。因此硬件或隔离密钥实现有上游抓手，不需要修改 SSH 密码学本身。
4. 发布前还需审计 npm 包与 Git 标签/来源的对应性。发布的 npm 包带预编译 iOS/Android 静态库，但不含 Rust 源码目录；应记录 tarball integrity、仓库 tag/commit、构建工作流和可重复构建证据，最好从已审计源码自行构建固定产物。

### 4.4 Host Key 与本地监听边界

- Host Key 首次信任必须来自扫码配对得到的指纹或用户核对，不得 TOFU 默认接受。`check_server_key` 返回 false 时必须保持阻断并可取消。
- Host Key 指纹应存于受保护存储或不可静默修改的记录；公钥虽非秘密，但被篡改会导致中间人攻击。
- `forwardLocal` 只绑定 loopback，但同一手机上的其他 App 仍可能访问该端口。它不认证调用者，不等于 Gateway 登录。
- 应用只可使用配对 Route descriptor 中的
  `forwardLocal(127.0.0.1, <mobileProtocolPort>)`，不得把库的 `exec`、交互
  Shell、SFTP 接到产品 UI。`<mobileProtocolPort>` 是 Gateway 独立的
  `mobile-protocol-v1` loopback 监听器，不是默认 `8060` HTTP UI/API 端口。更关键
  的是，失窃的 SSH 凭据即使绕过 App，也应被 Windows 服务端限制，不能只靠客户端自律。

### 4.5 Windows OpenSSH 限制方案与待实测项

本机已有 Windows OpenSSH 9.5p2/9.5.6.5。Microsoft 文档确认 Windows `sshd` 读取 `%ProgramData%\ssh\sshd_config`，未重复 OpenSSH 通用选项，而是引用上游手册。OpenSSH 官方手册确认：

- `AllowTcpForwarding local` 可仅开放本地转发。
- `PermitOpen` 可限制允许连接的目标，官方示例明确支持以 `permitopen` 限制 `ssh -L` 目的地。
- `restrict` 可关闭 port/agent/X11 转发及 PTY 等；`permitopen` 可在 `restrict` 后只重新开放指定目的地的本地转发。
- `ForceCommand` 只约束会话命令，不能单独证明端口转发安全，必须同时使用转发限制。

建议的隔离验证拓扑不是直接改用户主配置，而是由后续实现 Issue 在专用非管理员 Windows 账号和临时 `sshd` 实例中证明：

```text
客户端只运行 SSH direct-tcpip:
127.0.0.1:<ephemeral> -> 127.0.0.1:<mobileProtocolPort>

服务端同时限制:
- 专用非管理员账号，不能复用管理员账号的 administrators_authorized_keys
- AllowTcpForwarding local
- PermitOpen 127.0.0.1:<mobileProtocolPort>
- PermitTTY no
- AllowAgentForwarding no
- X11Forwarding no
- 明确禁止 shell/exec/SFTP/remote forwarding
- 授权 key 使用 restrict + permitopen，并在配置层再次限制
```

其中 `mobileProtocolPort` 由部署配置生成，必须与本机有效 HTTP UI/API 端口不同；
默认 HTTP 端口是 `8060`，不能作为占位目标或回退值。该端口由 Gateway 启动独立
loopback 监听器（可以同进程，但不能复用 HTTP server/upgrade），监听器只接受
`mobile-protocol-v1` 与 mutual E2EE 握手；错误协议或普通 HTTP 请求必须关闭且不
返回 UI/API 内容。`PermitOpen` 与配对 descriptor 使用同一个已确认端口。

**Go 条件**：以下负向测试全部通过前，SSH Direct 只能是 feature-gated 原型。

1. 允许的 `127.0.0.1:<mobileProtocolPort>` 转发能建立并关闭，且只收到移动协议
   stub 的握手响应。
2. `127.0.0.1:8060`、`127.0.0.1:其他端口`、远端主机名、IPv6/通配地址和动态转发
   全部拒绝；向允许监听器发送普通 HTTP 请求不会返回 Gateway UI/API。
3. shell、exec、PTY、SFTP、agent forwarding、X11、remote forwarding 全部拒绝。
4. 错误 Host Key、变更算法/指纹、撤销公钥、禁用账号、断网和退出后无悬挂转发。
5. 应用无法把服务端限制放宽；即使直接使用通用 OpenSSH 客户端持有同一 key 也受到同等限制。

Windows OpenSSH 对本机手册语法尚未本次实跑，不能以 Linux/WSL 结果代替，必须使用 Windows `sshd` 做上述矩阵。

## 5. 端到端加密信道

### 5.1 为什么不能直接复用 SecretBundle

ADR 0024 的 X25519 + HKDF-SHA256 + AES-256-GCM 用于“一次编制、多接收者解封”的静态 SecretBundle 信封，具有每 bundle CEK、wrapped key、manifest 签名和持久化修订模型。它不是低延迟双向长连接协议，也不自动提供：

- 双方在线交互式握手与身份确认；
- 有序帧号、Nonce/重放窗口、双方向密钥分离；
- 重新握手、前向/后向隔离、连接丢失后的状态销毁；
- 推断、降级、握手 DoS 与未知 envelope 的统一失败关闭；
- Relay 可见长度、背压和会话生命周期的边界。

因此不能把 ADR 0024 的 AEAD 片段拼成移动信道。

### 5.2 Noise 与 `snow`

建议在 ADR 0039 中冻结基于 Noise Protocol Framework 的独立移动会话协议，并由共享 Rust 核心实现：

- 候选实现：`snow 0.10.3`。支持 Noise rev34、Curve25519、ChaChaPoly/AES-GCM、SHA-256/BLAKE2，活跃更新且采用 MIT/Apache-2.0。
- 官方 README 明示：**尚未接受任何正式审计**。因此只能 Conditional Go，尤其公共 Relay 面向多用户前不能满足于“社区广泛使用”。
- 已配对设备在扫码阶段已经获得身份公钥，技术上可评估 `Noise_IK`；首次配对若需要双向渐进认证，可评估 `Noise_XX`。具体 pattern、套件、prologue、保护静态键和 PSK 是否使用由 ADR 0039 冻结，不在本 Spike 私自决定。
- 预期套件偏向 Curve25519 + ChaChaPoly + BLAKE2s 或 SHA-256，但必须先核对移动 Rust 跨编译、性能、二进制体量与所选 resolver。不得混用未经验证的实验扩展。
- 配对 transcript、Gateway/手机身份指纹、协议版本和连接用途必须绑定到 Noise prologue/认证数据，禁止把 SecretBundle 或 Cookie 的密钥直接复制成 Noise 静态密钥。
- Relay 只做加密帧路由。应用层要定义长度前缀、最大帧、序号、连接重连新握手、未知帧拒绝、背压和错误隔离。`snow` 不提供持久化、路由、推送或会话恢复，这些由上层协议负责。

### 5.3 不采用的自研/拼接路线

- 不基于 `@noble/curves`、`@noble/ciphers` 在 TypeScript 中自行实现 Noise state machine。原语库安全不等于协议组合安全，JS 内存也难以清零。
- 不把 libsodium 的 X25519/AEAD 原语直接拼成“看起来像 Noise”的自定义握手；除非采用有成熟规范、参考测试向量和独立审查的完整协议。
- 不用 `noise-protocol` 等较低采用度实现作为首选；crates.io 核对显示 `snow` 的采用度和维护活跃度显著更高。

### 5.4 最短生产门禁

1. 独立密码学/安全审查固定版本 `snow`、所选 Noise pattern、身份认证和重放语义。
2. 固化官方 Noise 测试向量及自有跨端向量；Node/Rust 不直接作为移动信任根，归一是手机 Rust 核心与 Gateway Rust/已验证实现。
3. 属性/负向测试：篡改每位、重复/乱序/跳过 nonce、握手降级、身份替换、重连旧会话、未知套件、随机帧、超长长度、半包、背压和取消。
4. 内存检查：密钥状态 Type 的 `Drop/zeroize`、异常取消和 native handle 释放；`snow` 本身未在本次代码检索中发现完整 `Zeroize` 封装，不能默认其自动清零。
5. 依赖锁定、SBOM、已知漏洞扫描和版本升级审批；如审计无法通过，必须更换完整协议实现，不能悄悄退回自研原语。

## 6. Secure Enclave、Android Keystore 与生物识别

### 6.1 平台事实

**iOS**

- Apple 官方 Secure Enclave 文档说明：Secure Enclave 密钥只支持 NIST P-256；现有密钥不能导入，必须在 Enclave 内创建；适合 P-256 签名和 ECDH。
- 因此 ADR 0016 的 Ed25519/X25519 32 字节 seed 不能被 Secure Enclave 直接持有。若要求密钥操作在 Enclave 内完成，需要把设备身份或传输签名算法改为平台支持的 P-256/受审混合方案，这会改变跨平台密钥格式。
- 若不改变 Ed25519/X25519 身份，现实方案是软件 seed 由 Keychain 保护，或由 Secure Enclave 的 P-256 包装密钥保护其存储；签名/ECDH 时 seed 仍会进入原生进程内存，不能声称具备 Enclave 级不可导出签名。

**Android**

- Android Keystore 官方说明私钥材料不进入应用进程，可由 TEE 或 StrongBox 保护；但不是所有算法/设备都有硬件背书，应用需探测 `SecurityLevel`/`isInsideSecurityHardware()`，不能把 StrongBox 当作普遍可用。
- 同算法在不同 Android 版本/厂商的 Keystore 支持不同。Ed25519 支持不可假定；稳定路线是 EC P-256 硬件签名，或以 Keystore AES-GCM 密钥包装软件 Ed25519/X25519 seed。
- `react-native-keychain` 文档区分 `SECURE_SOFTWARE` 与 `SECURE_HARDWARE`，要求硬件保护时应显式请求并探测，不得静默降级到软件密钥。

### 6.2 Expo SecureStore / react-native-keychain 的适用边界

- `expo-secure-store` 在 iOS 使用 Keychain、Android 使用 Keystore 支撑的加密存储。官方文档警告大值可能被平台拒绝，历史上部分 iOS 约 2048 bytes 即有问题。
- 它会将解密后的字符串返回给 JS。适合小体积 API/session token、可重建状态或由原生核心解包的包装材料；不适合把长期 Ed25519/X25519/SSH 私钥直接解码到 JS 后由 JS 签名。
- `react-native-keychain` 提供 Keychain/Keystore 存储、访问控制、生物识别当前集合、设备 passcode 回退与安全级别探测。同样，返回 generic password 到 JS；且生物识别/锁定状态可能让读写失败，应用必须把 save/read 当作可失败操作，不能自动降级。
- 生物识别设置变化会使部分 access control 条目失效；这可以是安全特性，但 UI 必须提供显式重新配对或重新解锁流程。

### 6.3 推荐密钥分层

| 密钥/秘密 | 存储 | 使用位置 | 是否允许进入 JS |
| --- | --- | --- | --- |
| 手机长期设备身份 | Keychain/Keystore 保护的软件 seed，或平台 P-256 硬件键 | 原生 Rust/Keystore signer | 否 |
| Noise 传输静态密钥 | 由设备身份经域分离派生，存原生密钥库 | Rust `snow` | 否 |
| Prompt/session token | 原生密钥存储或小包装句柄 | 原生网络层 | 仅使用不透明句柄更佳 |
| SSH 用户私钥 | 平台硬件 P-256 signer，或原生模块保护的包装 seed | Rust `russh` signer | 生产目标：否 |
| Host Key 指纹/信任策略 | 完整性受保护的本地配置 | JS 可读公钥/fingerprint；校验逻辑可原生 | 公钥/指纹可读，秘密不可读 |
| 用户偏好/缓存索引 | 普通加密/受保护数据库 | RN | 非秘密可读 |

### 6.4 需要 ADR 0039 拍板的安全等级

两个方案不能混为一谈：

1. **跨平台兼容优先**：保持 Ed25519/X25519 和 P-256 SSH signer，Keychain/Keystore 包装长期 seed；承诺“硬件保护静止数据 + 生物识别解锁”，不承诺所有签名都由硬件完成。需要原生模块在内存中短暂解包并清零。
2. **硬件不可导出优先**：iOS/Android 都使用 P-256/EC 硬件密钥作为设备或 SSH 身份，或使用硬件 P-256 包装钥加密软件 seed；代价是身份算法、配对合同和 Noise 结构需要调整。iOS Secure Enclave 不能导入现有 seed，已配对设备迁移必须重新配对。

本 Spike 推荐先采用方案 1 打通功能，同时保留硬件可用性描述与升级路径；如果公共 Relay 或高风险部署要求硬件签名证明，再实施方案 2，禁止在 UI 中把方案 1 宣传为硬件不可导出密钥。

## 7. 原生桥接：Nitro、UniFFI 与平台双实现

| 路线 | 优点 | 成本/风险 | 结论 |
| --- | --- | --- | --- |
| Nitro Modules + Rust C ABI | 已由候选 SSH 包验证 Expo/RN；JSI 低开销；同核可承载 Noise、身份和 signer；MIT | 自建 C ABI/HybridObject 需审计；跨平台构建链复杂；`@osuki-dev` 包成熟度年轻 | **推荐** |
| UniFFI | Rust 自动生成 Swift/Kotlin 接口；适合多平台 Rust 库 | 在 RN 还需 Nitro/Turbo 包装；UniFFI MPL-2.0 需合规审查；多一层生成/版本管理 | 可用备选，不因桥接本身选优 |
| Swift + Kotlin 双实现 | 可最直接使用 Keychain/Keystore、Secure Enclave、系统生物识别 | Noise/SSH 状态和密钥逻辑双份实现，极易漂移；审计成本最高 | 仅做薄平台适配，不承载协议核心 |

建议模块边界：

```text
RN TypeScript (app)
  └─ Nitro HybridObject: MobileSecurityTransport
       ├─ connectGatewayOnly(options, opaqueKeyHandle)
       ├─ openLoopbackTunnel(fixed target) -> localPort
       ├─ verifyHostKey(pinned fingerprint) -> native bool
       ├─ noiseHandshake(...) / seal / open
       └─ device identity status / sign scoped challenge

Rust native core
  ├─ russh / @osuki-dev fork
  ├─ snow Noise channel
  └─ opaque signer / zeroized key operations

Thin platform adapter
  ├─ iOS Keychain / Secure Enclave capability + LAContext policy
  └─ Android Keystore / BiometricPrompt / hardware security level
```

不要向 JS 暴露通用 `sign(bytes)`。签名接口必须固定 domain、用途、受众、长度与过期时间，延续 ADR 0016 的最小签名面。

## 8. 网络与应用层生命周期

### 8.1 回环 HTTP/WebSocket

`forwardLocal` 返回明文 `http://127.0.0.1:<port>`；外层 SSH 已加密，但本地 loopback 仍是明文。接入统一移动协议时：

- 绑定默认临时端口，限制最大并发，禁止将监听地址改成 `0.0.0.0`。
- 只把该 URL 用于固定的 mobile protocol 客户端；不得让 WebView 导航到任意 `http://127.0.0.1` 地址，防止本地端口探测。
- Android 发布构建通常默认禁止 cleartext；如接入 loopback，需要用最小范围 network security config 只允许 `127.0.0.1`，不能全局放宽。
- iOS 需在 Development Build 真机验证 ATS/local network 权限、Wi-Fi/Cellular 切换和本地端口行为。不能因为 `fetch localhost` 在开发环境可用就当作生产验证。
- App 层 Noise/设备认证必须覆盖 loopback 上的每一个连接。SSH tunnel 关闭后 local listener 必须一起关闭，禁止残留可访问端口。

### 8.2 后台限制

- iOS 会在 App 挂起后停止常规 socket/SSH 工作；没有可承诺的常驻 SSH tunnel。需要后台提醒时使用 APNs，并在用户打开后重新建立 SSH/Relay。
- Android 的 Doze/App Standby 会延后或暂停后台网络行为。不能依赖永久前台服务或任意长连接解决所有设备；FCM/Relay 推送是可靠通知路径，回前台后重连和 resync。
- SSH Direct 与推送通道可分离：数据走 SSH 时，通知仍可经用户启用的 Relay/APNs/FCM；完全禁用 Relay 时不承诺后台通知。
- 断线恢复只恢复只读快照/事件，不能自动重放未知写操作，继续遵守 ADR 0022。

## 9. 后续验证计划

| 编号 | 环境 | 必须产生的证据 | 阻断级别 |
| --- | --- | --- | --- |
| S1 | 隔离 Windows OpenSSH 9.5.6.5 + 临时非管理员账号 | S1 配置语法生效；仅 `mobileProtocolPort` 允许、`8060`/其他端口拒绝；独立监听器不提供 HTTP/UI；shell/SFTP/remote/agent/X11 均被拒绝；撤销/断网清理 | SSH Direct 发布硬门禁 |
| S2 | Expo SDK 58 Development Build，iOS 真机 | 安装 Nitro/SSH 模块；固定 Host Key；`forwardLocal` 打开移动协议 stub 并关闭；键盘/后台/本地网络/ATS；记录 IPA 增量与内存 | SSH Direct + iOS 硬门禁 |
| S3 | Expo SDK 58 Development Build，Android 真机 | API 24+ arm64；x86_64 模拟器；14/15 KB 引擎；16 KB page；loopback cleartext 最小配置；FCM/Doze；APK/AAB 增量 | SSH Direct + Android 硬门禁 |
| S4 | Rust 安全核心 + 替身 Relay | Noise 握手向量、乱序/重放/篡改/降级/重连/背压/fuzzing；内存清零；错误不泄密 | 公共 Relay 硬门禁 |
| S5 | iOS/Android 密钥存储 | Secure Enclave P-256 能力；Android TEE/StrongBox/软件降级探测；生物识别变更/锁定/备份恢复；不向 JS 返回 seed | 身份发布硬门禁 |
| S6 | 供应链审查 | `@osuki-dev/react-native-ssh` 0.3.1 tag/commit/tarball/预编译库对应；从源重建或透明替代；`snow` 独立审查报告 | 生产发布硬门禁 |

本轮未执行 S1–S6 的开发构建/真机部分，不能把本报告中的条件性建议当作这些门禁已经通过。

## 10. 复现命令（只读或写入忽略目录）

以下命令只查询元数据，不安装依赖、不读取真实密钥：

```powershell
npm view @osuki-dev/react-native-ssh version license time.modified peerDependencies dist.unpackedSize --json
npm view @osuki-dev/react-native-ssh time --json
npm view react-native-nitro-modules version license time.modified --json
npm view expo-secure-store version license --json
npm view react-native-keychain version license peerDependencies --json

$headers = @{ 'User-Agent' = 'Sovrel-Spike/1.0' }
foreach ($name in @('russh','ssh2','snow','uniffi')) {
  $c = Invoke-RestMethod -Headers $headers -Uri "https://crates.io/api/v1/crates/$name"
  $latest = $c.versions | Where-Object num -eq $c.crate.max_stable_version | Select-Object -First 1
  [pscustomobject]@{
    name = $name
    version = $c.crate.max_stable_version
    license = $latest.license
    updated = $c.crate.updated_at
  }
}
```

本次下载的 crates/npm 源码仅位于忽略目录 `.artifacts/m13-native-spike/external/`，未成为生产依赖。

## 11. 证据来源

- `@osuki-dev/react-native-ssh` 发布包 0.3.1、README、`src/index.ts`、Android Gradle/CMake、iOS podspec 与 npm 元数据：
  - <https://www.npmjs.com/package/@osuki-dev/react-native-ssh>
  - <https://github.com/osuki-dev/react-native-ssh>
- `russh` 0.66.2 发布源码、README、`direct-tcpip` 示例、`auth::Signer` 与 `known_hosts`：
  - <https://crates.io/crates/russh>
  - <https://github.com/warp-tech/russh>
- `snow` 0.10.3 发布源码与 README 的正式审计警告：
  - <https://crates.io/crates/snow>
  - <https://github.com/mcginty/snow>
- Expo SecureStore / LocalAuthentication 官方文档：
  - <https://docs.expo.dev/versions/latest/sdk/securestore/>
  - <https://docs.expo.dev/versions/latest/sdk/local-authentication/>
- React Native Keychain 官方文档：
  - <https://oblador.github.io/react-native-keychain/authentication>
  - <https://oblador.github.io/react-native-keychain/platform-value-storage>
  - <https://oblador.github.io/react-native-keychain/api/enumerations/SECURITY_LEVEL>
- Apple Secure Enclave：
  - <https://developer.apple.com/documentation/security/protecting-keys-with-the-secure-enclave>
- Android Keystore 与 Doze：
  - <https://developer.android.com/privacy-and-security/keystore>
  - <https://developer.android.com/training/monitoring-device-state/doze-standby>
- Microsoft Learn Windows OpenSSH 配置与 OpenSSH 上游手册：
  - <https://learn.microsoft.com/en-us/windows-server/administration/openssh/openssh-server-configuration>
  - <https://man.openbsd.org/sshd_config.5>
  - <https://man.openbsd.org/sshd.8>

## 12. 最终判断

- **可以进入实现 Spike**：固定使用 `@osuki-dev/react-native-ssh@0.3.1` 做 Expo Development Build 原型；使用 `snow` 做受隔离的 Noise 原型；用平台 Keychain/Keystore + 原生模块做密钥包装。
- **不能直接宣称生产可用**：候选 SSH 封装过新且私钥经 JS；`russh`/Nitro/MIT/Apache 许可证清晰不等于已经安全审计；`snow` 官方明确未审计；Secure Enclave 不支持现有 Ed25519/X25519 身份；Android 硬件背书因设备而异。
- **不采用**：在 JS 中手写 Noise、把 SecretBundle 直接复用为移动信道、全局放宽 Android cleartext、把 SecureStore 返回给 JS 的 seed 当作硬件不可导出密钥、仅用客户端代码禁止 Shell 而不配置 Windows OpenSSH 限制。
- **放行条件**：完成 S1–S6 的真实设备/隔离环境证据，并在 ADR 0039 中明确“跨平台软件身份 + 硬件包装”或“平台 P-256 硬件身份”的最终安全模型。
