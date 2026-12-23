import Foundation

final class SovrelSshRuntime {
  private let credentials: SovrelSshCredentialStore
  private let identityDeviceId: String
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
    self.credentials = SovrelSshCredentialStore(store: keychain)
  }

  func keyEnsure(_ input: [String: Any], now: Int64) throws -> [String: Any] {
    guard
      let deviceId = input["deviceId"] as? String,
      SovrelSshRuntime.matches(SovrelSshRuntime.deviceIdPattern, deviceId)
    else {
      throw sovrelError("device_identity_mismatch")
    }
    return try credentials.ensure(
      identityDeviceId: identityDeviceId,
      requestedDeviceId: deviceId,
      now: now
    )
  }

  func keyExport(_ input: [String: Any]) throws -> [String: Any] {
    guard let keyHandle = input["keyHandle"] as? String else {
      throw sovrelError("invalid_opaque_handle")
    }
    return try credentials.export(identityDeviceId: identityDeviceId, keyHandle: keyHandle)
  }

  func keyRotate(_ input: [String: Any], now: Int64) throws -> [String: Any] {
    guard let keyHandle = input["keyHandle"] as? String else {
      throw sovrelError("invalid_opaque_handle")
    }
    return try credentials.rotate(
      identityDeviceId: identityDeviceId,
      keyHandle: keyHandle,
      now: now
    )
  }

  func keyRevoke(_ input: [String: Any]) throws -> [String: Any] {
    guard let keyHandle = input["keyHandle"] as? String else {
      throw sovrelError("invalid_opaque_handle")
    }
    return try credentials.revoke(identityDeviceId: identityDeviceId, keyHandle: keyHandle)
  }

  func openFixedForward(_ input: [String: Any]) throws -> [String: Any] {
    try credentials.openFixedForward(identityDeviceId: identityDeviceId, request: input)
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
