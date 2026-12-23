# P2P Native Compliance Evidence

## Locked Runtime

- npm wrapper: `react-native-webrtc@155.0.2`, exact, MIT.
- Android native: `org.jitsi:webrtc:155.0.1`, forced by
  `withSovrelP2p.js`; the wrapper's `155.+` range is never used as a release
  resolution.
- iOS native: `JitsiWebRTC@155.0.1`, exact Podfile constraint; the wrapper's
  `~> 155.0.0` range is narrowed explicitly.
- Transport contracts: `@sovrel/p2p-transport` from `packages/p2p-transport`.
- Noise authentication adapter: `createNativeP2pNoiseAuthAdapter` drives the
  native E2EE initiator state machine with an explicit `route.kind=p2p` binding.
  It never substitutes relay/ssh routing; native implementations that do not
  yet accept the P2P binding fail closed as `noise_auth_unavailable`.
- Mobile P2P effective Noise boundary: 65,535 outer bytes / 65,503 application
  bytes, matching `nativeE2eeFactory`; 65,539-byte frames are rejected without
  truncation.

## Permissions

The config plugin removes camera, microphone, audio-routing modification,
Bluetooth, overlay, wake-lock, vibration, storage and foreground-service
permissions and `com.oney.WebRTCModule.MediaProjectionService` from the Android
merged manifest. Only `INTERNET` and
`ACCESS_NETWORK_STATE` are always allowed. `ACCESS_LOCAL_NETWORK` is declared
only when the plugin receives `androidTargetSdkVersion >= 37` (through config
or `SOVREL_ANDROID_TARGET_SDK_VERSION`), while runtime behavior always uses the
compiled `applicationInfo.targetSdkVersion` and OS API level.

On iOS, unused camera, microphone and Bluetooth usage descriptions are removed;
`NSLocalNetworkUsageDescription` is retained without Bonjour service claims.
The native module never requests or initializes camera, microphone, Bluetooth,
audio session, VPN, overlay or background execution APIs.

## SBOM And License Gate

`sbom.cdx.json` is a CycloneDX 1.5 scoped SBOM for every dependency added by
this issue, including the `event-target-shim@6.0.2` source vendored inside
`react-native-webrtc`. `THIRD_PARTY_NOTICES.md` and `licenses/` contain the
deterministic license evidence available without downloading build toolchains.

`mobile/scripts/check-p2p-native-module.mjs` verifies the exact lock entries,
config-plugin permission branches, native source policy, SBOM component set
and license markers. It intentionally fails if the wrapper range or a media
permission returns.

## External Build Gates

No JDK/NDK/Android Gradle build or macOS/Xcode/CocoaPods build is executed in
this workspace. Before release:

1. On Android, generate and commit or archive `Podfile.lock` equivalent native
   evidence: resolved `org.jitsi:webrtc:155.0.1`, final merged manifest with
   no prohibited permissions, and API 36/37 permission behavior.
2. On iOS, run `pod install`, confirm `JitsiWebRTC (155.0.1)` in
   `Podfile.lock`, archive a device build and verify Local Network denial keeps
   Relay usable.
3. Attach the complete WebRTC third-party notice bundle from the pinned
   `jitsi/webrtc@v155.0.1` source tree and archived AAR/IPA SBOM to the release
   package.

These are release evidence gates, not claims made by the static/unit tests.
