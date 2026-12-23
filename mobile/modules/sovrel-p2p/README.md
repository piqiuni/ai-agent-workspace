# Sovrel P2P Native Module

This Expo module provides the custom-build capability boundary around
`react-native-webrtc@155.0.2`:

- `getCapabilities` reports the exact wrapper/native pins, data-only flag,
  permission posture, `networkObserver` readiness and the compiled Android
  `targetSdkVersion`.
- `requestLocalNetworkPermission` requests `ACCESS_LOCAL_NETWORK` once when
  both the actual Android target SDK and OS API level are 37+, and returns
  `not_required` for target API 36 builds.
- `getNetworkSnapshot` returns only aggregate `online`, `validated`,
  `vpnActive` and `proxyConfigured` booleans plus a source tag. It never
  records or returns IPs, SSIDs or URLs.
- `onNetworkChanged` and `onAppBackgrounded` let the JS adapter cancel the
  active attempt and release native resources.
- Event subscription is mandatory. Missing listener support or registration
  failure makes the capability unavailable; Android network-observer setup
  failure is reported explicitly through `networkObserver=failed` and
  `onNetworkObserverError`.

Expo Go does not contain this module or `react-native-webrtc`. The JS loader
uses optional native lookup and reports an explicit unavailable capability
without evaluating the WebRTC package.

The config plugin removes media, audio, Bluetooth, overlay, wake-lock,
storage and foreground-service permissions, removes WebRTC's
`com.oney.WebRTCModule.MediaProjectionService` from the merged manifest, and
pins Android Jitsi WebRTC to
`155.0.1`; pins iOS `JitsiWebRTC` to `155.0.1`; and removes unused iOS media
and Bluetooth usage descriptions.

When the Android target SDK moves to 37, set
`SOVREL_ANDROID_TARGET_SDK_VERSION=37` (or pass
`androidTargetSdkVersion: 37` to the plugin) so the config plugin declares
`ACCESS_LOCAL_NETWORK`. Runtime permission behavior always uses the compiled
application target SDK, not the option value.

Compliance, SBOM and license evidence live in
[`compliance/`](compliance/README.md).
