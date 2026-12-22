# Sovrel Mobile 构建、签名与发布手册

本文描述 M13 移动端的普通 CI、手工发布工作流、Android APK/AAB、iOS IPA/TestFlight、签名谱系、校验和、候选记录与回滚边界。流水线不会自动创建 GitHub Release、提交 Google Play/App Store 版本、合并分支或发布生产版本。

## 1. 工作流与真实模式

- `.github/workflows/mobile-ci.yml`：对 `mobile/**` 和移动工作流变更执行依赖锁定安装、非发布 preview metadata 校验（`--preview true`，不强制 build number 高于已发布谱系）、Expo 公共配置检查、TypeScript、应用测试、发布工具测试、源码行数检查、i18n 审计及 Android/iOS JavaScript bundle。此工作流不接触签名密钥，也不生成原生安装包。
- `.github/workflows/mobile-release.yml`：只支持 `workflow_dispatch`，不因 push/tag 自动触发。它编排预检、双平台候选、manifest 和受保护的上传 Job。
- `.github/workflows/mobile-android-dry.yml`、`.github/workflows/mobile-ios-dry.yml`：由发布工作流调用的 `dry_run=true` 复用工作流，不声明 GitHub Environment、不引用任何 secret。

### `dry_run=true`（默认）

- Android 不生成临时签名密钥，也不回退 debug key。它使用 `SOVREL_ALLOW_UNSIGNED_RELEASE=true` 构建 unsigned release APK/AAB，由 `aapt2` 与 pinned `bundletool 1.18.3` 校验内嵌 package/versionCode/versionName，再由 `apksigner`、`jarsigner`、`keytool` 和 ZIP 内容检查确认为未签名、格式有效。签名状态固定为 `unsigned-dry-run`。
- iOS 在 macOS runner 构建 `CODE_SIGNING_ALLOWED=NO` simulator `.app.zip`，并在打包前用 `PlistBuddy` 校验 `CFBundleIdentifier`、`CFBundleShortVersionString`、`CFBundleVersion`；签名状态固定为 `unsigned-simulator`，不生成 IPA，不调用 `altool`。
- `dry_run=true` 时请求 `publish_android_play` 或 `publish_ios_testflight` 会立即失败，不静默跳过上传。
- 本地 Windows 只生成 Android 候选时，manifest 必须显式使用 `--platforms android` 并记录 iOS simulator / signed IPA / TestFlight 未运行的外部门禁；这种产物永远不能标记为 `verified`。

### `dry_run=false`

- `previous_build_number` 必填，且必须等于 durable lineage ledger `mobile/scripts/release-lineage.json` 中的 `lastReleasedBuildNumber`；`build_number` 必须严格更大。
- `GITHUB_SHA` 必须是当前 `origin/main` 的祖先。
- 需要公开的仓库变量 `ANDROID_EXPECTED_UPLOAD_CERT_SHA256` 与 `IOS_EXPECTED_SIGNING_CERT_SHA256`；若 ledger 已记录证书摘要，二者还必须与 ledger 一致。
- Android/iOS 签名构建分别运行在受保护的 `android-release-signing` / `ios-release-signing` Environment 中。缺少凭据、PEM/keystore 无效、证书不匹配或 native toolchain 缺失都会使 Job 失败，不会降级成 debug、unsigned 或 `verified`。
- manifest 只有在双平台齐全、全部 `verified`、artifact 内嵌 version/versionCode 与 manifest 一致、Android APK/AAB 使用同一 pinned certificate、iOS IPA 的 distribution certificate 等于 pinned digest，且 Team ID/profile UUID/specifier/expiration 完整有效时才成立。
- 商店上传默认关闭；仅当显式设置 `publish_android_play=true` 或 `publish_ios_testflight=true`、同时 `dry_run=false` 并通过 `google-play` / `app-store-connect` 人工审批后才会运行。

## 2. 版本与 Durable Lineage

`mobile/package.json` 的 `version`、`mobile/app.json` 的 `expo.version` 和可选发布输入 `version` 必须一致。iOS `buildNumber` 与 Android `versionCode` 使用同一个正整数，范围为 `1..2100000000`。

`mobile/scripts/release-lineage.json` 是可审计的持久谱系，不包含密钥：

- `lastReleasedVersion` / `lastReleasedBuildNumber`：最后一次人工确认已接受并写入商店的版本与 build；
- `minimumCompatibleBuildNumber`：仍支持升级到新候选的最低已安装 build；
- `androidUploadCertificateSha256` / `iosDistributionCertificateSha256`：已确认发布谱系的公开证书 SHA-256；
- `iosTeamId`、`iosProvisioningProfileUuid`、`iosProvisioningProfileSpecifier`、`iosProvisioningProfileExpiresAt`：已确认发布谱系的 iOS Team 与 provisioning profile 身份及过期时间；
- `lastDirectApk`：最后一次已验证直接 APK 的文件名、SHA-256 与 `releaseId`；
- `releases`：按 `buildNumber` 严格递增的发布记录。

每次真实发布候选都必须满足 `build_number > lastReleasedBuildNumber`。后者在商店接受候选、完成人工验收后由维护者显式更新并提交；流水线不自动写回，避免未经确认的发布状态。禁止复用或回退已消耗的 build number。若 iOS Team 或 provisioning profile 重新签发，维护者需先同步更新 ledger 中的 Team ID、profile UUID/specifier 与更晚的过期时间，再发布新候选。普通 `mobile-ci.yml` 使用 `--preview true`，只校验 package/app 版本、build 范围和公共配置，不因 `github.run_number` 小于已发布 build 而失败；真正发布工作流仍强制 durable monotonicity。测试校验 ledger schema 与不变量，不把初始 `lastReleasedBuildNumber=0` 写死为长期条件。

## 3. 固定签名谱系与凭据隔离

仓库变量只保存可公开验证的指纹，不保存私钥：

| 仓库变量 | 作用 |
| --- | --- |
| `ANDROID_EXPECTED_UPLOAD_CERT_SHA256` | 已批准的 Android upload certificate SHA-256 |
| `IOS_EXPECTED_SIGNING_CERT_SHA256` | 已批准的 iOS Apple Distribution certificate SHA-256 |

受保护 GitHub Environments 及步骤级 secret：

| Environment | Secrets | 用途 |
| --- | --- | --- |
| `android-release-signing` | `ANDROID_UPLOAD_KEYSTORE_BASE64`、`ANDROID_UPLOAD_STORE_PASSWORD`、`ANDROID_UPLOAD_KEY_ALIAS`、`ANDROID_UPLOAD_KEY_PASSWORD` | 只在签名 APK/AAB 构建步骤短暂落盘 keystore |
| `ios-release-signing` | `IOS_DISTRIBUTION_CERTIFICATE_P12_BASE64`、`IOS_CERTIFICATE_PASSWORD`、`IOS_PROVISIONING_PROFILE_BASE64`、`IOS_TEAM_ID`、`IOS_PROVISIONING_PROFILE_SPECIFIER`、可选 `IOS_CODE_SIGN_IDENTITY` | 仅导入临时 keychain 并完成 archive/export/校验 |
| `google-play` | `GOOGLE_PLAY_SERVICE_ACCOUNT_JSON_BASE64` | 在单一步骤内解码、校验并上传 AAB |
| `app-store-connect` | `APP_STORE_CONNECT_ISSUER_ID`、`APP_STORE_CONNECT_KEY_ID`、`APP_STORE_CONNECT_PRIVATE_KEY_BASE64` | 在单一步骤内解码、校验并上传 IPA |

秘密只会通过步骤 `env:` 注入：

- `run:` 中禁止 `${{ secrets.* }}` 插值；不写 `$GITHUB_ENV`，不把 secret 输出到日志、制品、manifest 或收据。
- 解码后的 keystore/P12/profile/API key 仅写入 `$RUNNER_TEMP` 或 macOS 临时 location，`umask 077`，通过 `trap cleanup EXIT` 在成功或失败后删除；iOS keychain 退出时删除。
- Android 通过 `ORG_GRADLE_PROJECT_SOVREL_UPLOAD_*` 将路径与密码传给 Gradle；构建脚本随后 `unset` 原始 secret 环境变量。
- iOS 在解码 P12/profile 后、调用 `xcodebuild` 前 `unset` 原始 `IOS_DISTRIBUTION_CERTIFICATE_P12_BASE64`、`IOS_CERTIFICATE_PASSWORD`、`IOS_PROVISIONING_PROFILE_BASE64`、`IOS_TEAM_ID`、`IOS_PROVISIONING_PROFILE_SPECIFIER`、`IOS_CODE_SIGN_IDENTITY`、`IOS_EXPECTED_SIGNING_CERT_SHA256`；`xcodebuild` 只从命令行参数取得必要的 Team/profile/identity 值，redactor 仅通过临时 `IOS_REDACT_*` 环境读取这些值。
- App Store Connect 上传前同样 `unset` 原始 API key 环境并把最小 redactor 值传给日志脱敏；Google Play service-account Base64 解码后立即 `unset`。
- Xcode 失败日志先经 `mobile/scripts/redact-log.mjs` 将 Team ID、profile specifier、signing identity 替换为 `[REDACTED]` 再输出。
- `mobile/scripts/google-play-upload.mjs` 对损坏的 service-account JSON 只返回固定错误，不回显原始内容。

## 4. Android 签名与双渠道谱系

`mobile/plugins/withAndroidReleaseSigning.js` 在 Expo prebuild 后修改生成的 `app/build.gradle`：

- 仅当四个 `SOVREL_UPLOAD_*` Gradle properties 全部存在时，才配置 `signingConfigs.release`；
- release build type 只在 `sovrelReleaseSigningReady` 时使用 release signingConfig，绝不回退到 `signingConfigs.debug`；
- `assembleRelease` / `bundleRelease` 在没有正式签名 properties 且未显式设置 `SOVREL_ALLOW_UNSIGNED_RELEASE=true` 时直接抛出 `GradleException`；
- `SOVREL_ALLOW_UNSIGNED_RELEASE=true` 只由 secret-free dry-run 工作流或显式本地测试命令设置。

签名构建后 `mobile/scripts/verify-android-artifacts.mjs` 执行：

1. APK/AAB 必须包含 `AndroidManifest.xml` / `base/manifest/AndroidManifest.xml`；
2. `aapt2 dump badging` 与 pinned `bundletool dump manifest --bundle` 分别读取 APK/AAB 内嵌 package、`versionCode` 与 `versionName`，必须与预期 release metadata 一致；
3. `apksigner verify --verbose --print-certs` 获取唯一 APK signer 证书；
4. `jarsigner -verify -strict -certs` 与 `keytool -printcert -jarfile` 校验 AAB；
5. APK 与 AAB 必须是同一个 upload certificate，并且必须等于 `ANDROID_EXPECTED_UPLOAD_CERT_SHA256`。

任一检查失败即终止；`verified` 仅在上述全部通过后写入签名元数据。

### Google Play App Signing

新应用启用 Play App Signing 时，CI 提交的 AAB 由 upload key 签名，Google Play 交付时改用 Google 持有的 app signing key 重新签名。因此：

- 直接 APK 与 Play AAB 共享 upload 谱系，不代表最终安装证书相同；
- 开启 Play App Signing 后，不能把同版本直接 APK 当作 Play 安装应用的升级包；
- 两个渠道属于不同安装谱系，切换渠道前需用户备份数据并显式卸载；
- Play Console 中的最终 app signing certificate 应由人工记录，不能与 manifest 中 upload certificate 混淆。

## 5. iOS 签名与 TestFlight

`ios-release-signing` Job 先在 macOS runner 验证 Xcode、CocoaPods、Rust 及 Apple targets，再 prebuild、`pod install` 和 archive/export：

- 解码 `.mobileprovision` 并校验 Team ID、bundle ID、UUID、ExpirationDate 与 `get-task-allow=false`；profile 不匹配或已过期直接失败；
- 证书只导入临时 keychain；
- 用 `PlistBuddy` 读取 `.app/Info.plist` 的 `CFBundleIdentifier`、`CFBundleShortVersionString`、`CFBundleVersion`，三者必须与预期 bundle/version/build 一致；
- `codesign --verify --deep --strict` 校验导出 IPA 的 `.app`；
- `codesign -dv` 校验 TeamIdentifier 与 Bundle Identifier；
- 从 app 提取 distribution certificate，计算 SHA-256，必须等于 `IOS_EXPECTED_SIGNING_CERT_SHA256`；
- 只有上述步骤全部成功，才写入 `signatureStatus=verified`、非空 `certificateSha256`，以及 Team ID、profile UUID、specifier 与过期时间。

缺少 macOS、Xcode、Apple Distribution certificate、profile 或 pinned digest 时，不存在“已签名 iOS 候选”或“TestFlight 已上传/已处理”的声明。`altool --upload-app` 成功只代表 App Store Connect 接受上传；处理状态、出口合规和外部测试由 App Store Connect 与后续 Acceptance Issue 确认。上传收据写为 `submitted=true`、`storeProcessingVerified=false`。

## 6. 商店上传前置门禁

- `google-play`：`verify-artifact-checksum.mjs --require-release` 强制 `dryRun=false`、完整双平台 manifest、`signatureStatus=verified`、artifact 尺寸/SHA-256、app config applicationId、source commit、expected version/build、checked-in `release-lineage.json` baseline 与 pinned Android certificate 一致；随后 `google-play-upload.mjs` 要求 Play 返回的 `versionCode` 等于 build number，再更新 track 并 commit。失败时仅尽力删除未提交 edit，不重试不确定上传。
- `app-store-connect`：同样强制 release manifest、IPA 校验和、source commit、expected version/build 与 pinned iOS certificate；先 `altool --validate-app` 再 `altool --upload-app`，输出经脱敏后才显示。
- 默认 `android_release_status=draft`、`android_track=internal`，生产设置必须人工选择；两个 upload Job 都需要显式输入和 Environment 审批。

## 7. Manifest、候选记录与回滚元数据

聚合 Job 生成五个文件并保留 90 天：

- `mobile-release-manifest.json`：schema `sovrel-mobile-release-v2`，包含 releaseId、版本/build/channel/source commit、dryRun、candidateStatus、lineageBaseline、platforms、signingLineage、externalGates、每个产物的 applicationId/versionName/versionCode/尺寸/SHA-256/签名状态/证书摘要/iOS profile 身份，以及 rollback；
- `SHA256SUMS.txt`：按文件名排序的确定性校验和；
- `candidate-record.json`：schema `sovrel-mobile-candidate-v1`，明确 `submission.performed=false`、`state=not-submitted`，并记录 requested gates 与 rollback 文件引用；
- `rollback-plan.json`：schema `sovrel-mobile-rollback-v1`，包含 previous release、`minimumCompatibleBuildNumber`、`minimumReplacementBuildNumber`、90 天工件保留策略、上一已知良好 direct APK、当前 direct APK 及平台回滚步骤；
- `ROLLBACK.md`：可直接交给发布负责人的回滚清单。

产物命名：

```text
Sovrel_<version>_<build>_direct.apk
Sovrel_<version>_<build>_play.aab
Sovrel_<version>_<build>_app-store.ipa
Sovrel_<version>_<build>_ios-simulator.zip
```

manifest、候选记录和回滚文件不包含本机绝对路径、密码、私钥、Service Account、API Key 或签名会话。

## 8. 回滚策略

- 移动端版本采用前向修复：保留更高 version/build 所需的数据迁移兼容性，不要求用户安装更低商店 build。
- Android 直接 APK 可保留 `rollback-plan.json` 指向的最后已验证 APK；降级安装需要用户备份、确认 Android 降级策略并显式卸载。不得绕过证书校验。
- Google Play 轨道应暂停 (`halted`) 或发布更高 `versionCode` 的修复 AAB；不得复用已消耗的 versionCode。
- TestFlight/App Store 应停止分阶段发布或提交更高 `CFBundleVersion` 的修复 IPA；删除候选构建不会自动降级已安装用户。
- upload key、distribution certificate/provider 或 API key 泄露或撤销时，轮换后重新验证 pinned digest、manifest 与商店状态。
- 流水线不自动删除旧 artifacts、不放宽 Environment 审批、不自动回滚商店版本。

## 9. 外部门禁

| 门禁 | 当前可本地验证 | 解除条件 |
| --- | --- | --- |
| Android unsigned 候选 | 需要 JDK 17、Android SDK platform 37/build-tools 37.0.0/NDK 27.1.12297006、Rust Android targets、cargo-ndk 4.1.2 | 可在本地或 Ubuntu runner 生成，但永远不是签名候选 |
| Android signed APK/AAB | 静态脚本与负向测试 | 配置 `android-release-signing` secrets、仓库 pinned digest，并在 `origin/main` 上运行 `dry_run=false` |
| iOS unsigned simulator | 可在任意平台跑静态测试 | 需要 macOS + Xcode + CocoaPods + Rust Apple targets |
| iOS signed IPA | 不能由 Windows/Linux 或缺少凭据的 runner 代替 | 需要 macOS、Apple 证书/描述文件、Team ID、pinned digest 与 `ios-release-signing` 审批 |
| TestFlight / Google Play 上传 | 不执行 | 显式 publish 输入、受保护 Environment、对应商店 API 凭据，并由人工在商店控制台确认处理状态 |
| 真机安装/升级/后台行为 | 不由此流水线证明 | 独立 Acceptance Issue 与对应机器/设备记录 |

## 10. 本地验证与 unsigned Android 候选

静态与工具测试不读取任何 secret：

```powershell
cd mobile
npm ci
npm run typecheck
npm test
npm run test:release
npm run check:lines
npm run check:i18n
npm run check:native-security
npm run release:metadata -- --build-number 42 --dry-run true
# 普通 CI/非发布预检：不要求 build number 高于已发布谱系
npm run release:metadata -- --build-number "${{ github.run_number }}" --preview true
```

在安装了上述 Android/Rust 工具链的 Windows 或 Linux 主机上，可生成仅供验证的 unsigned APK/AAB：

```powershell
cd mobile
$env:SOVREL_MOBILE_BUILD_NUMBER = "42"
npx expo prebuild --platform android --no-install
Push-Location android
$env:ORG_GRADLE_PROJECT_SOVREL_ALLOW_UNSIGNED_RELEASE = "true"
$env:ANDROID_NDK_HOME = Join-Path $env:ANDROID_SDK_ROOT "ndk\27.1.12297006"
$env:ANDROID_NDK_ROOT = $env:ANDROID_NDK_HOME
.\gradlew.bat :app:assembleRelease :app:bundleRelease --no-daemon
Pop-Location
```

随后必须用 `verify-android-artifacts.mjs --unsigned --bundletool <bundletool-all-1.18.3.jar> --expected-version 0.1.0 --expected-build-number 42 --expected-package com.piqiuni.sovrel.mobile` 验证，再通过 `write-signing-metadata.mjs --signature-status unsigned-dry-run --application-id ... --version-name ... --version-code ...` 与
`generate-mobile-manifest.mjs --dry-run true --platforms android` 生成候选记录；若缺少 iOS 工具链，manifest 会明确写入 iOS 未构建/未签名的外部门禁。任何 unsigned 或 debug 产物都不能标记为 `verified`、不能上传商店，也不能作为已签名候选。
