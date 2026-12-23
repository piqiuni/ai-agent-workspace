# 移动端离线数据与断线恢复

本文说明 Issue #407 的离线缓存、草稿、清除入口与重连合同。安全边界遵循
ADR 0022、ADR 0038 和 ADR 0039：移动端只保留只读投影与本地草稿，不建立
离线写队列，不在重连后自动重放任何写操作。

## 1. 数据分区与存储

所有离线记录都按 `{ gatewayId, userId }` 分区。`gatewayId` 必须是稳定不透明
Gateway 身份，`userId` 必须是已认证的 Gateway 用户；两者都只允许
`[A-Za-z0-9][A-Za-z0-9._:@+_-]*`。存储键使用长度前缀编码两个身份，避免
不同 Gateway 或账号之间串读。

每个分区只接受版本化 schema：

- 缓存分区：`sovrel-mobile-offline-cache-v1`
- 缓存条目：`sovrel-mobile-offline-cache-entry-v1`
- 草稿分区：`sovrel-mobile-offline-draft-partition-v1`
- 草稿记录：`sovrel-mobile-offline-draft-v1`
- 人工恢复分区：`sovrel-mobile-manual-recovery-partition-v1`
- 人工恢复记录：`sovrel-mobile-unknown-write-recovery-v1`

读到未知 schema、未知字段、跨分区 scope、重复键或冲突记录时直接失败关闭，
不会猜测迁移，也不会把坏数据放入 UI。

## 2. 加密与不落盘策略

`OfflinePersistencePolicy` 只有两种显式模式：

- `do-not-persist`：每个 store 实例只在内存保存数据。进程被杀或创建新实例后
  数据消失，适合当前没有原生安全存储适配器的 JavaScript 壳。
- `encrypted-at-rest`：必须提供 `NativeEncryptedStorage`。适配器只有在原生
  Keychain/Keystore 或等价平台安全模块已经建立包装密钥后，才能声明
  `protection: 'encrypted-at-rest'`。JS 层只传明文字节给原生边界并接收解密后
  的字节，不接触密钥、派生结果或密文密钥材料。原生适配器的单键 `write`
  必须原子替换，失败时保留旧值，否则无法保证杀进程时的最后一份快照完整。

`protection` 不匹配、缺少读写/删除/列键方法或策略字段非法时抛出
`encryption_required` / `invalid_policy`。原生操作失败统一映射为稳定错误码
（`storage_read_failed`、`storage_write_failed`、`storage_remove_failed`、
`storage_list_failed`），不把底层异常文本带进 UI 或日志。

当前 `OfflineDataProvider` 在纯 JavaScript 壳中使用 `do-not-persist`，因此
离线草稿可在一个进程生命周期内保存和清除，但不会伪装成加密持久化。真实
iOS/Android Keychain/Keystore 适配器与真机杀进程验收仍由设备验收 Issue 覆盖。
Runs 在 `suspended` 下只复用当前进程内仍存活的只读缓存；生产入口没有注入
持久化 `NativeEncryptedStorage` 控制器，因此不宣称杀进程/冷启动后的恢复。
根布局不再使用固定的 `gw:v1:preview` / `preview-user` 预览分区。只有
`GatewaySource` 的 `cacheScope` 为 `trusted-read-only` 时，才使用已认证的
`gatewayId` 与服务端从认证绑定派生的不透明 `userScope` 建立 `OfflineScope`
只读分区（并保留 `deviceId` 与 `connectionEpoch` 供缓存判别）；绝不会把
`deviceId` 假冒为 `userId`。未配置 demo、缺少/非法 `sovrel.cache` 扩展、
拒绝与撤销状态使用显式的 `do-not-persist` 边界。ready → offline/reconnecting
会继续沿用先前可信的只读分区，直到 Gateway/设备/用户切换、撤销或显式清理。
测试使用 Node AES-256-GCM 替身验证“存储中的原始字节不包含明文”，该替身只
模拟原生存储边界，不是移动端生产密码学实现。

## 3. 有界存储

### 读模型缓存

`OfflineReadModelCache` 使用三项显式上限：

- `maxEntries`：缓存 store 内所有 Gateway/用户分区的条目总数上限；
- `maxBytes`：所有缓存条目序列化后的字节数总和上限；
- `maxAgeMs`：从 `updatedAt` 起算的可读时限。

写入、快照替换或读取清理时，过期条目先失效；超限时按 `updatedAt`、
`createdAt`、分区键、namespace、key 的确定性顺序淘汰最旧条目。新写入条目
受保护，单条超过字节上限时抛出 `entry_too_large`，不会挤掉其他数据后再失败。
持久化 envelope 与原生密文认证开销为每个分区常数级开销，分区数量本身又受
`maxEntries` 约束。

### 草稿

`OfflineDraftStore` 默认限制为每 scope 最多 100 份、1 MiB、正文字符 64,000、
附件引用 32 个，均可通过 `DraftStoreLimits` 收紧。超限时保留当前保存的草稿，
按最后更新时间淘汰更旧草稿；调低限制后再次读取会把裁剪结果写回存储，避免
“逻辑已淘汰但磁盘仍超限”。如果调低字节上限后单条现有草稿本身已超限，读取
会失败关闭并保留错误可见，由用户显式清除，而不是静默删除草稿。

### 人工恢复记录

每个 scope 最多保存 500 条未知写恢复记录，超限返回
`recovery_capacity_exceeded`。记录不保存请求参数、Prompt、响应正文或可重放
payload。

## 4. 只读离线与重连

`OfflineReadModelCache` 返回的读模型固定标记 `readOnly: true` 与
`fromCache: true`。`ReadOnlyCacheReconnectCoordinator.prepare()` 只返回
`stale-cache` 视图，写入权限固定为 `writeAuthority: 'none'`。

`resync()` 的顺序固定为：

1. 校验 `authentication.authenticated === true`，且认证证明里的 `gatewayId`、
   `userId` 与目标 scope 完全一致；认证失败时不会调用 snapshot source。
2. 读取授权后的只读 snapshot。
3. 校验 snapshot 的 scope、字段、秘密/绝对路径规则和 JSON 严格性。
4. 所有条目校验通过后一次性替换当前 scope 的缓存；任一失败保持旧缓存不变。
5. 返回 `ready` 视图，但仍保持 `readOnly: true`、`writeAuthority: 'none'`。

resync 不发送写请求、不重放旧操作，也不把认证成功等同于可写。重连后的真实
写操作必须由独立的领域 operation 与用户意图发起。

## 5. 草稿、人工恢复与清除入口

`OfflineDraftStore` 只保存手动草稿字段：`draftId`、目标引用、正文、附件引用、
revision 与时间戳。它不支持 `queued`、`pending`、`operationId`、`autoSend`
或 `sendOnReconnect`；未知字段会按 `unknown_field` 拒绝。保存、更新、删除、
`clearScope` 与 `clearAll` 都是纯本地操作。

`ManualRecoveryStore` 只记录未知写操作的稳定元数据：

- `state: 'manual_recovery_required'`
- `safeToResendSameOperationId: false`
- `requiresUserInitiatedNewOperation: true`
- `manualRecovery: { required: true, kind: 'inspect_and_start_new_operation',
  autoReplay: false }`

它没有 `send`、`retry` 或 `replay` 入口。UI 只展示人工核对提示，用户需要回到
权威资源检查结果，再显式发起新的 operation。

`OfflineDataController` 是缓存、草稿和人工恢复的统一入口：

- `browse(scope)`：只读查看当前 scope 的缓存、草稿与人工恢复记录；
- `resync(input)`：先认证后同步只读快照，并保留草稿/人工恢复；
- `saveDraft(input)` / `deleteDraft(input)`：显式本地草稿操作；
- `recordUnknownWrite(input)`：登记人工恢复记录，不触发重放；
- `clearScope(scope)`：清除当前 Gateway/用户分区；
- `clearAll()`：清除该应用实例下三个 store 的全部离线数据。

清除操作会依次尝试所有 store。任一 store 失败时仍继续请求其他 store，并返回
首个稳定错误；修复或重试后重复调用是幂等的。移动端入口位于
**More → Offline data → Clear offline data**，确认后清除当前范围；离线
Compose 的 **Save local draft** 只写本地草稿，重新打开同一目标时会恢复已有
草稿，并在界面明确提示不会自动发送。

## 6. 输入校验与隐私边界

所有持久化 JSON 都经过严格 UTF-8 与 JSON 校验：拒绝 BOM、重复键、孤立代理
项、非法 UTF-8、超深度/超节点对象、非枚举或符号属性、`toJSON` 钩子、原型污染
键和未知字段。任意对象键或字符串不得包含：

- 密码、API Key、模型 Key、Cookie、Authorization/Bearer、CSRF/session token；
- PEM/PGPP/OpenSSH/PuTTY 私钥或配对码、Relay join credential；
- Windows 盘符路径、UNC 路径、常见 Unix 绝对路径、`~/` 路径或 `file://` URI。

校验失败只暴露稳定错误码，不把输入值、密钥、路径或底层异常文本放入消息。

## 7. 验证

确定性回归位于：

- `mobile/tests/offline-cache.test.ts`：分区隔离、杀进程恢复、跨 scope 总上限、
  时间过期、严格 JSON/秘密与路径拒绝、真实加密替身、重连认证、resync 原子性、
  清除与错误映射。
- `mobile/tests/offline-drafts.test.ts`：加密草稿、重启读取、显式无队列字段、
  并发保存、草稿与字节上限、限制变更后写回裁剪、人工恢复容量与清除。
- `mobile/tests/offline-controller.test.ts`：统一只读视图、重启、认证失败不读
  snapshot、重连不发送、按 scope 清除、部分失败可重试、双语文案完整性。

运行门禁：

```powershell
cd mobile
npm run typecheck
npm test
npx expo export --platform android --output-dir dist-ci/android
npx expo export --platform ios --output-dir dist-ci/ios

cd ..
npm run build
npm run check:lines
npm run check:i18n
node scripts/check-source-lines.mjs --roots=mobile/src
```

本 Issue 不实现后台离线发送、自动重试、真实 Provider 写操作或远程擦除缓存；
真实设备密钥库、系统杀进程和锁屏行为属于后续设备验收。
