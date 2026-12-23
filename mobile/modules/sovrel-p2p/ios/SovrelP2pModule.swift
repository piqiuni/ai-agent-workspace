import ExpoModulesCore
import Network
import UIKit

public final class SovrelP2pModule: Module {
  private let monitor = NWPathMonitor()
  private let monitorQueue = DispatchQueue(label: "com.sovrel.p2p.network")
  private var observingNetwork = false
  private var monitorReady = false
  private var backgroundObserver: NSObjectProtocol?

  public func definition() -> ModuleDefinition {
    Name("SovrelP2p")
    Constant("contractVersion") { 1 }
    Events("onNetworkChanged", "onNetworkObserverError", "onAppBackgrounded")

    OnCreate {
      self.monitor.pathUpdateHandler = { [weak self] path in
        guard let self = self else { return }
        DispatchQueue.main.async {
          if self.observingNetwork {
            self.sendEvent(
              "onNetworkChanged",
              self.eventBody(self.networkSnapshot(path))
            )
          }
        }
      }
      self.monitor.start(queue: self.monitorQueue)
      self.monitorReady = true
      self.backgroundObserver = NotificationCenter.default.addObserver(
        forName: UIApplication.didEnterBackgroundNotification,
        object: nil,
        queue: .main
      ) { [weak self] _ in
        self?.sendEvent("onAppBackgrounded", ["reason": "background"])
      }
    }

    OnStartObserving("onNetworkChanged") {
      self.observingNetwork = true
    }

    OnStopObserving("onNetworkChanged") {
      self.observingNetwork = false
    }

    OnDestroy {
      self.monitor.cancel()
      self.monitorReady = false
      if let observer = self.backgroundObserver {
        NotificationCenter.default.removeObserver(observer)
      }
      self.backgroundObserver = nil
    }

    AsyncFunction("getCapabilities") { () -> [String: Any] in
      return [
        "contractVersion": 1,
        "runtimeVersion": "react-native-webrtc@155.0.2",
        "nativeDependencyVersion": "pod:JitsiWebRTC:155.0.1",
        "platform": "ios",
        "dataOnly": true,
        "mediaPermissions": false,
        "bluetoothPermissions": false,
        "overlayPermissions": false,
        "wakeLockPermissions": false,
        "localNetworkPolicy": "system-prompt-on-use",
        "localNetworkPermission": "on_use",
        "networkObserver": self.monitorReady ? "ready" : "failed",
      ]
    }

    AsyncFunction("getNetworkSnapshot") { () -> [String: Any] in
      return self.networkSnapshot(self.monitor.currentPath)
    }

    AsyncFunction("requestLocalNetworkPermission") { () -> String in
      return "on_use"
    }
  }

  private func nullableBool(_ value: Bool?) -> Any {
    return value.map { $0 as Any } ?? NSNull()
  }

  private func eventBody(_ body: [String: Any]) -> [String: Any?] {
    var converted: [String: Any?] = [:]
    for (key, value) in body {
      converted[key] = value
    }
    return converted
  }

  private func networkSnapshot(_ path: NWPath) -> [String: Any] {
    let online: Bool?
    switch path.status {
    case .satisfied:
      online = true
    case .unsatisfied:
      online = false
    default:
      online = nil
    }
    let vpnActive: Bool? = path.status == .requiresConnection
      ? nil
      : path.usesInterfaceType(.other)
    return [
      "online": nullableBool(online),
      "validated": nullableBool(online),
      "vpnActive": nullableBool(vpnActive),
      "proxyConfigured": NSNull(),
      "source": "ios-nwpath",
    ]
  }
}
