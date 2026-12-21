# Sovrel Mobile 构建、签名与发布手册

本文描述 M13 移动端的普通 CI、手工发布工作流、Android APK/AAB、iOS IPA/TestFlight、签名谱系、制品校验和回滚边界。工作流只构建和上传候选制品，不自动发布 GitHub Release、Google Play 生产版本或 App Store 版本。

## 1. 工作流与安全门禁

- `.github/workflows/mobile-ci.yml`：对 `mobile/**` 和工作流变更执行移动依赖锁定安装、release metadata 校验、Expo 公共配置检查、TypeScript、应用测试、发布工具测试及 Android/iOS JavaScript bundle。此工作流不接触签名密钥。
- `.github/workflows/mobile-release.yml`：只支持 `workflow_dispatch`，不因 push/tag 自动触发。默认 `dry_run=true`：
  - Android 在 runner 临时目录生成一次性测试 keystore，同时签 APK/AAB，并在结束后丢弃；manifest 标记 `ephemeral-test-only`，不能分发。
  - iOS 只构建 unsigned simulator `.app.zip`；manifest 标记 `unsigned-simulator`，不生成 IPA。
- `dry_run=false` 只接受位于 `origin/main` 祖先链上的提交，并要求 Android/iOS 正式签名材料。商店上传还必须同时勾选发布开关、通过受保护 GitHub Environment 的人工审批。
- 所有 secret 都只通过 step `env:` 注入，不在 `run:` 中插值、不回显、不进入命令输出或制品 manifest。

## 2. 版本与 Build Number

`mobile/package.json` 的 `version`、`mobile/app.json` 的 `expo.version` 必须一致。发布输入 `version` 不能覆盖旧源码版本；它必须等于该单一版本。

iOS `buildNumber` 与 Android `versionCode` 使用同一个正整数，范围为 `1..2100000000`。工作流默认使用 `github.run_number`，也可显式传入更大的 `build_number`；`mobile/app.config.js` 将同一值注入两个平台。已发布 build number 不得复用或回退。

静态默认值留在 `app.json` 供本地开发；CI 发布通过 `SOVREL_MOBILE_VERSION` 和 `SOVREL_MOBILE_BUILD_NUMBER` 覆盖并再次校验。

## 3. Android 签名与双渠道谱系

`mobile/plugins/withAndroidReleaseSigning.js` 在 Expo prebuild 后配置 Gradle release signing。四个属性只通过环境变量注入：

| Secret | 用途 |
| --- | --- |
| `ANDROID_UPLOAD_KEYSTORE_BASE64` | PKCS#12/JKS upload keystore 的 Base64 |
| `ANDROID_UPLOAD_STORE_PASSWORD` | keystore 密码 |
| `ANDROID_UPLOAD_KEY_ALIAS` | 上传 key alias |
| `ANDROID_UPLOAD_KEY_PASSWORD` | key 密码 |

缺少任一正式签名材料时，`dry_run=false` 立即失败，不降级为 debug key。

同一把 upload key 同时签署直接安装 APK 与 Google Play AAB。构建后执行：

1. `apksigner verify --verbose --print-certs` 校验 APK；
2. `jarsigner -verify -strict -certs` 与 `keytool -printcert -jarfile` 校验 AAB；
3. 两个制品证书 SHA-256 必须相同，否则流水线失败。

### Google Play App Signing

新应用通常启用 Play App Signing。此时 CI 提交的 AAB 由 upload key 签名，Google Play 会在交付时改用 Google 持有的 app signing key 重新签名。因而：

- 直接 APK 与 Play 提交 AAB 共享 upload 谱系，但 Play 安装后的最终证书可能不同；
- 开启 Play App Signing 后，不能把同版本直接 APK 当作 Play 已安装应用的升级包，反之亦然；
- 两渠道被视为不同安装谱系。切换渠道前由用户备份本地数据并卸载旧安装，不能依赖覆盖升级；
- 若组织拥有并允许导出 app signing key，另建明确批准的直接分发路径时才能生成同最终证书的 APK；本工作流不假定或请求该密钥。

正式生产前，在 Play Console 记录 app signing certificate SHA-256，与 CI manifest 中 upload certificate SHA-256 分开保存，禁止混淆。

## 4. iOS 签名与 TestFlight

macOS runner 先 prebuild、`pod install`，再用指向 `app-store-connect` 的手动签名配置 archive/export：

| Secret | 用途 |
| --- | --- |
| `IOS_DISTRIBUTION_CERTIFICATE_P12_BASE64` | Apple Distribution P12 |
| `IOS_CERTIFICATE_PASSWORD` | P12 密码 |
| `IOS_PROVISIONING_PROFILE_BASE64` | App Store 专用 `.mobileprovision` |
| `IOS_TEAM_ID` | 10 位 Apple Team ID |
| `IOS_PROVISIONING_PROFILE_SPECIFIER` | 已安装 profile 名称 |
| `IOS_CODE_SIGN_IDENTITY`（可选） | 默认 `Apple Distribution` |

签名证书只导入临时 keychain，步骤退出时删除。导出后对解包 `.app` 执行 `codesign --verify --deep --strict`，再以其 SHA-256 进入 manifest。

TestFlight/App Store 上传只在 `publish_ios_testflight=true`、非 dry-run 且 `app-store-connect` Environment 审批通过后运行。需要：

- `APP_STORE_CONNECT_ISSUER_ID`
- `APP_STORE_CONNECT_KEY_ID`
- `APP_STORE_CONNECT_PRIVATE_KEY_BASE64`

上传步骤先用 `altool --validate-app` 校验，再 `altool --upload-app`。构建成功不等于 TestFlight 已处理完成；处理状态、出口合规和外部测试由 M13 Acceptance Issue 记录。

## 5. Google Play 上传

`android-upload` 只在 `publish_android_play=true`、非 dry-run 且 `google-play` Environment 审批通过后运行。需要 `GOOGLE_PLAY_SERVICE_ACCOUNT_JSON_BASE64`，服务账号只授予目标应用的 Android Publisher 权限。

脚本 `mobile/scripts/google-play-upload.mjs` 使用 JWT、Android Publisher resumable upload、track update 和 edit commit。默认 track 是 `internal`，默认 release status 是 `draft`；生产轨道或 `completed/inProgress` 必须人工选择。脚本不对不确定的上传自动重试，错误时尽力删除未提交 edit，再由人工核对 Play Console 状态。

可选 release notes 文件为 `mobile/release-notes/<version>.json`，内容是 `{ "language": "...", "text": "..." }` 数组，单条不超过 500 字符。

## 6. 制品、Manifest 与发布前核对

聚合 Job 下载 Android/iOS 制品和签名元数据，生成：

- `mobile-release-manifest.json`：schema `sovrel-mobile-release-v1`，包含版本、build、channel、source commit、dry-run、文件名、格式、分发渠道、大小、SHA-256、签名状态和 upload certificate SHA-256；
- `SHA256SUMS.txt`：按文件名排序的确定性校验和。

制品统一命名：

```text
Sovrel_<version>_<build>_direct.apk
Sovrel_<version>_<build>_play.aab
Sovrel_<version>_<build>_app-store.ipa
Sovrel_<version>_<build>_ios-simulator.zip
```

商店上传 Job 会先依据 manifest 重新校验待上传文件 SHA-256。manifest 不包含本机路径、密码、证书私钥、Service Account、API Key 或签名会话。

发布前人工核对：

1. source commit 是目标 main 提交，version/build 大于上一已发布值且渠道未复用；
2. manifest `dryRun=false`，APK/AAB 为 `verified` 且 upload certificate 相同，IPA 为 `verified`；
3. Play Console 记录最终 app signing 证书，并确认直接 APK 与 Play 安装谱系说明；
4. TestFlight 构建处理完成，version/build 与 manifest 一致；
5. release notes、已知问题、回滚版本和向下兼容说明已准备；
6. Google Play/App Store 的轨道、地区、测试人员、分阶段比例和发布状态由人工最终确认。

## 7. 回滚

- 移动 App 客户端回滚必须保留更高 version/build 的前向迁移策略：若新版本已写入不可回退的本地缓存或密钥格式，先停止发布并发布修复版；不要要求用户安装低 versionCode/CFBundleVersion 的商店包。
- 直接 APK 可保留上一已校验 APK 作为应急安装包，但必须确认 Android 允许降级或先导出必要数据、卸载后安装；不得绕过签名证书校验。
- Google Play 轨道可暂停 (`halted`) 或提交修复 AAB，不能重新使用已消耗的 versionCode。
- TestFlight/App Store 可停止分阶段发布或提交更高 build 修复；已安装用户不会因删除候选构建自动降级。
- 撤销并轮换泄露的 upload key/证书、Service Account 或 App Store Connect API key；轮换后重新验证签名谱系与 manifest。
- 本工作流不自动删除旧 artifacts、不放宽环境审批、不自动回滚商店版本。

## 8. 本地验证

```powershell
cd mobile
npm ci
npm run typecheck
npm test
npm run test:release
node scripts/release-metadata.mjs --build-number 42
npx expo config --type public --json
```

本地验证不读取签名秘密，也不执行上传。真实 iOS/Android 构建、签名和商店上传只在受保护 GitHub Environment 中进行；真实设备后台、商店安装和升级行为仍由独立 Acceptance Issue 验收。
