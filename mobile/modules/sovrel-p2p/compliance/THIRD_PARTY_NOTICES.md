# Sovrel P2P Mobile Third-Party Notices

Scope: runtime dependencies newly introduced by issue #466. This file is the
deterministic core notice bundle. Release packaging must also attach the full
upstream WebRTC third-party notice list from the pinned build source tree.

| Component | Fixed version | Declared license | Evidence |
| --- | --- | --- | --- |
| `react-native-webrtc` | `155.0.2` | MIT | npm package `LICENSE`; `mobile/package-lock.json`; `licenses/MIT-react-native-webrtc.txt` |
| `debug` | `4.3.4` | MIT | npm package; `licenses/MIT-debug.txt` |
| `base64-js` | `1.5.1` | MIT | npm package; `licenses/MIT-base64-js.txt` |
| `ms` | `2.1.2` | MIT | npm package; `licenses/MIT-ms.txt` |
| `event-target-shim` (vendored in `react-native-webrtc`) | `6.0.2` | MIT | `react-native-webrtc/src/vendor/event-target-shim/LICENSE`; `licenses/MIT-event-target-shim.txt` |
| Android `org.jitsi:webrtc` | `155.0.1` | Maven POM: Apache-2.0 AND MIT; upstream source: BSD-3-Clause | Maven POM; `jitsi/webrtc@v155.0.1` `LICENSE` and `PATENTS`; exact Gradle forced version in `plugin/withSovrelP2p.js` |
| iOS `JitsiWebRTC` | `155.0.1` | Maven/source evidence above | CocoaPods trunk version `155.0.1`; exact Podfile dependency in `plugin/withSovrelP2p.js` |

## License Texts

- [MIT - react-native-webrtc](licenses/MIT-react-native-webrtc.txt)
- [MIT - debug](licenses/MIT-debug.txt)
- [MIT - base64-js](licenses/MIT-base64-js.txt)
- [MIT - ms](licenses/MIT-ms.txt)
- [MIT - event-target-shim](licenses/MIT-event-target-shim.txt)
- [Apache License 2.0](licenses/Apache-2.0.txt)
- [WebRTC BSD-3-Clause](licenses/BSD-3-Clause-WebRTC.txt)
- [WebRTC PATENTS grant](licenses/PATENTS-WebRTC.txt)

## Upstream References

- `https://github.com/react-native-webrtc/react-native-webrtc/tree/155.0.2`
- `https://github.com/jitsi/webrtc/tree/v155.0.1`
- `https://repo1.maven.org/maven2/org/jitsi/webrtc/155.0.1/webrtc-155.0.1.pom`
- `https://trunk.cocoapods.org/api/v1/pods/JitsiWebRTC`

The mobile package does not bundle `node-datachannel`; its MPL-2.0 notice and
source-availability record belong to the Gateway implementation tracked by
issue #467. The Jitsi AAR does not contain a root license or complete
third-party notice bundle. Before store submission, release packaging must
collect those notices from the pinned `jitsi/webrtc@v155.0.1` build source and
retain the corresponding `Podfile.lock` and Gradle dependency resolution
evidence.
