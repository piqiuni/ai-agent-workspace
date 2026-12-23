import Foundation

final class SovrelSshRuntime {
  private let identityDeviceId: String
  private let routes: SovrelSshRouteStore
  private static let deviceIdPattern =
    "^dev:v1:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$"

  init(keychain: SovrelKeychainStore) throws {
    guard
      let identity = try keychain.read("identity.v1"),
      let deviceId = identity["deviceId"] as? String,
      SovrelSshRuntime.matches(SovrelSshRuntime.deviceIdPattern, deviceId)
    else {
      throw sovrelError("identity_unavailable")
    }
    self.identityDeviceId = deviceId
    self.routes = SovrelSshRouteStore(store: keychain)
  }

  func routePrepare(_ input: [String: Any], now: Int64) throws -> [String: Any] {
    try routes.prepare(identityDeviceId: identityDeviceId, input: input, now: now)
  }

  func routeAuthorize(_ input: [String: Any]) throws -> [String: Any] {
    try routes.authorize(identityDeviceId: identityDeviceId, input: input)
  }

  func routesRevoke(_ input: [String: Any], now: Int64) throws {
    guard
      let gatewayId = input["gatewayId"] as? String,
      let deviceId = input["deviceId"] as? String
    else {
      throw sovrelError("ssh_policy_invalid")
    }
    try routes.revokeGateway(
      identityDeviceId: identityDeviceId,
      gatewayId: gatewayId,
      deviceId: deviceId,
      now: now
    )
  }

  func keyExport(_ input: [String: Any]) throws -> [String: Any] {
    guard let routeHandle = input["routeHandle"] as? String else {
      throw sovrelError("invalid_opaque_handle")
    }
    return try routes.export(identityDeviceId: identityDeviceId, routeHandle: routeHandle)
  }

  func keyRotate(_ input: [String: Any], now: Int64) throws -> [String: Any] {
    guard let routeHandle = input["routeHandle"] as? String else {
      throw sovrelError("invalid_opaque_handle")
    }
    return try routes.rotate(
      identityDeviceId: identityDeviceId,
      routeHandle: routeHandle,
      now: now
    )
  }

  func keyRevoke(_ input: [String: Any], now: Int64) throws {
    guard let routeHandle = input["routeHandle"] as? String else {
      throw sovrelError("invalid_opaque_handle")
    }
    try routes.revoke(
      identityDeviceId: identityDeviceId,
      routeHandle: routeHandle,
      expectedKeyHandle: input["keyHandle"] as? String,
      now: now
    )
  }

  func openFixedForward(_ input: [String: Any]) throws -> [String: Any] {
    try routes.openFixedForward(identityDeviceId: identityDeviceId, input: input)
  }

  static func poll(handleId: String, timeoutMs: Int) throws -> [String: Any] {
    let result = try core([
      "op": "ssh_poll",
      "handleId": handleId,
      "timeoutMs": timeoutMs,
    ])
    switch result["kind"] as? String {
    case "data":
      guard
        let encoded = result["bytes"] as? String,
        let bytes = decodeBase64(encoded)
      else {
        throw sovrelError("ssh_native_connect_failed")
      }
      return ["kind": "data", "bytes": Data(bytes)]
    case "closed":
      return ["kind": "closed", "code": result["code"] as? String ?? "closed"]
    default:
      return ["kind": "timeout"]
    }
  }

  static func send(handleId: String, frame: Data) throws {
    _ = try core([
      "op": "ssh_send",
      "handleId": handleId,
      "frame": base64([UInt8](frame)),
    ])
  }

  static func close(handleId: String) throws {
    _ = try core([
      "op": "ssh_close",
      "handleId": handleId,
    ])
  }

  private static func core(_ request: [String: Any]) throws -> [String: Any] {
    try SovrelCoreNative.call(request)
  }

  private static func matches(_ pattern: String, _ value: String) -> Bool {
    value.range(of: pattern, options: .regularExpression) != nil
  }

  private static func base64(_ bytes: [UInt8]) -> String {
    Data(bytes).base64EncodedString()
      .replacingOccurrences(of: "+", with: "-")
      .replacingOccurrences(of: "/", with: "_")
      .replacingOccurrences(of: "=", with: "")
  }

  private static func decodeBase64(_ value: String) -> [UInt8]? {
    var standard = value
      .replacingOccurrences(of: "-", with: "+")
      .replacingOccurrences(of: "_", with: "/")
    standard += String(repeating: "=", count: (4 - standard.count % 4) % 4)
    return Data(base64Encoded: standard).map { [UInt8]($0) }
  }
}
