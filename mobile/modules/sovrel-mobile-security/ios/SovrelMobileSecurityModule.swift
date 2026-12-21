import CryptoKit
import ExpoModulesCore
import Foundation
import Security

public final class SovrelMobileSecurityModule: Module {
  private let keychain = SovrelKeychainStore()

  public func definition() -> ModuleDefinition {
    Name("SovrelMobileSecurity")
    Constant("contractVersion") { 1 }

    AsyncFunction("getCapabilities") { () -> [String: Any] in
      _ = try self.core(["op": "hash_canonical", "value": [String: Any]()])
      return [
        "contractVersion": 1,
        "hardwareBacked": false,
        "biometricRequired": false,
        "keyProtection": self.keyProtection,
        "secureEnclaveAvailable": SecureEnclave.isAvailable,
        "fallbackLabel": "ed25519-x25519-software-keychain",
        "secureEnrollmentStorage": true,
        "enrollmentTransport": "prepared-local-only",
        "secureCredentialStorage": true,
        "credentialIssuance": "stored-value-only",
        "noiseState": "native-memory-handle",
        "noiseAuditStatus": "prototype-unreviewed",
      ]
    }

    AsyncFunction("getOrCreateDeviceIdentity") { (input: [String: Any]) -> [String: Any] in
      return try self.identityView(displayLabel: self.displayLabel(input))
    }

    AsyncFunction("verifyGatewayIdentity") { (input: [String: Any]) -> Void in
      guard
        let publicBundle = input["publicBundle"] as? [String: Any],
        let expected = input["expectedFingerprint"] as? String
      else {
        throw sovrelError("gateway_verification_failed")
      }
      _ = try self.core([
        "op": "verify_gateway",
        "publicBundle": publicBundle,
        "expectedFingerprint": expected,
      ])
    }

    AsyncFunction("beginPairingEnrollment") { (input: [String: Any]) -> [String: Any] in
      return try self.beginPairingEnrollment(input)
    }

    AsyncFunction("probePairing") { (input: [String: Any]) -> [String: Any] in
      return try self.probePairing(input)
    }

    AsyncFunction("issueRelayJoinCredential") { (input: [String: Any]) -> [String: Any] in
      return try self.issueRelayJoinCredential(input)
    }

    AsyncFunction("storeRelayJoinCredential") { (input: [String: Any]) -> Void in
      try self.storeRelayJoinCredential(input)
    }

    AsyncFunction("applyPairingDecision") { (input: [String: Any]) -> [String: Any] in
      return try self.applyPairingDecision(input)
    }

    AsyncFunction("revokeDevice") { (input: [String: Any]) -> Void in
      try self.revokeDevice(input)
    }

    AsyncFunction("e2eeStartInitiator") { (input: [String: Any]) -> String in
      return try self.e2eeStartInitiator(input)
    }

    AsyncFunction("e2eeCreateInitiatorMessage") { (handleId: String) -> Data in
      let bytes = try self.e2eeHandleCall("e2ee_create_initiator_message", handleId)
      return Data(bytes)
    }

    AsyncFunction("e2eeAcceptResponderMessage") {
        (handleId: String, responderMessage: Data) -> Void in
      _ = try self.core([
        "op": "e2ee_accept_responder_message",
        "handleId": handleId,
        "frame": self.base64([UInt8](responderMessage)),
      ])
    }

    AsyncFunction("e2eeFinishInitiator") {
        (handleId: String, expectedGatewayStaticPublicKey: Data) -> Void in
      guard expectedGatewayStaticPublicKey.count == 32 else {
        throw sovrelError("identity_mismatch")
      }
      _ = try self.core([
        "op": "e2ee_finish",
        "handleId": handleId,
      ])
    }

    AsyncFunction("e2eeSeal") { (handleId: String, payload: Data) -> Data in
      let bytes = try self.e2eeBytesCall("e2ee_seal", handleId, "payload", [UInt8](payload))
      return Data(bytes)
    }

    AsyncFunction("e2eeOpen") { (handleId: String, ciphertext: Data) -> Data in
      let bytes = try self.e2eeBytesCall("e2ee_open", handleId, "frame", [UInt8](ciphertext))
      return Data(bytes)
    }

    AsyncFunction("e2eeClose") { (handleId: String) -> Void in
      _ = try self.core([
        "op": "e2ee_close",
        "handleId": handleId,
      ])
    }
  }

  private var keyProtection: String { "os-keychain-software" }

  private func identityView(displayLabel: String) throws -> [String: Any] {
    var record = try keychain.read(identityKey) ?? createIdentityRecord(displayLabel: displayLabel)
    if record["displayLabel"] as? String != displayLabel {
      record["displayLabel"] = displayLabel
      try keychain.write(identityKey, value: record)
    }
    guard
      let handleId = record["keyHandle"] as? String,
      let rootSeed = record["rootSeed"] as? String,
      let deviceId = record["deviceId"] as? String,
      let keyEpoch = record["keyEpoch"] as? NSNumber,
      let createdAt = record["createdAt"] as? NSNumber
    else {
      throw sovrelError("identity_unavailable")
    }
    record.removeValue(forKey: "rootSeed")
    let derived = try core([
      "op": "register_identity",
      "handleId": handleId,
      "rootSeed": rootSeed,
      "deviceId": deviceId,
      "keyEpoch": keyEpoch.uint64Value,
      "createdAt": createdAt.uint64Value,
    ])
    guard
      let ed25519 = derived["ed25519PublicKey"] as? String,
      let x25519 = derived["x25519PublicKey"] as? String,
      let fingerprint = derived["keyFingerprint"] as? String
    else {
      throw sovrelError("identity_unavailable")
    }
    return [
      "deviceId": deviceId,
      "platform": "ios",
      "displayLabel": displayLabel,
      "publicBundle": [
        "version": "device-public-bundle-v1",
        "deviceId": deviceId,
        "ed25519PublicKey": ed25519,
        "x25519PublicKey": x25519,
        "signingAlgorithm": "Ed25519",
        "encryptionAlgorithm": "X25519",
        "keyEpoch": keyEpoch,
        "createdAt": createdAt,
      ],
      "keyFingerprint": fingerprint,
      "hardwareBacked": false,
      "biometricRequired": false,
      "keyProtection": keyProtection,
      "keyHandle": [
        "kind": "opaque-key-handle",
        "id": handleId,
      ],
    ]
  }

  private func createIdentityRecord(displayLabel: String) throws -> [String: Any] {
    var seed = [UInt8](repeating: 0, count: 32)
    let status = seed.withUnsafeMutableBytes {
      SecRandomCopyBytes(kSecRandomDefault, 32, $0.baseAddress!)
    }
    guard status == errSecSuccess, seed.contains(where: { $0 != 0 }) else {
      throw sovrelError("identity_unavailable")
    }
    let record: [String: Any] = [
      "v": 1,
      "deviceId": "dev:v1:\(UUID().uuidString.lowercased())",
      "keyHandle": "keyh:v1:\(UUID().uuidString.lowercased())",
      "keyEpoch": 1,
      "createdAt": Int(Date().timeIntervalSince1970 * 1000),
      "displayLabel": displayLabel,
      "rootSeed": base64(seed),
    ]
    for index in seed.indices { seed[index] = 0 }
    try keychain.write(identityKey, value: record)
    return record
  }

  private func beginPairingEnrollment(_ input: [String: Any]) throws -> [String: Any] {
    let stored = try keychain.read(identityKey)
    let identity = try identityView(
      displayLabel: stored?["displayLabel"] as? String ?? displayLabel(input)
    )
    guard
      let bootstrap = input["bootstrap"] as? [String: Any],
      let keyHandle = input["keyHandle"] as? [String: Any],
      let suppliedHandle = keyHandle["id"] as? String,
      let identityHandle = (identity["keyHandle"] as? [String: Any])?["id"] as? String,
      suppliedHandle == identityHandle
    else {
      throw sovrelError("invalid_opaque_handle")
    }
    let digestResult = try core(["op": "hash_canonical", "value": bootstrap])
    let uuidResult = try core(["op": "random_uuid"])
    let uuid = uuidResult["uuid"] as? String
    guard
      let digest = digestResult["digest"] as? String,
      let uuid,
      let deviceId = identity["deviceId"] as? String,
      let fingerprint = identity["keyFingerprint"] as? String,
      let label = identity["displayLabel"] as? String
    else {
      throw sovrelError("enrollment_rejected")
    }
    if
      let current = try keychain.read(enrollmentCurrentKey),
      current["bootstrapDigest"] as? String == digest,
      current["keyFingerprint"] as? String == fingerprint,
      current["status"] as? String == "pending_owner_confirmation",
      current["transportState"] as? String == "prepared_not_submitted",
      let existingId = current["requestId"] as? String
    {
      try keychain.write(enrollmentPrefix + existingId, value: current)
      return receipt(current)
    }
    let requestId = "mpr:v1:\(uuid)"
    let submittedAt = Int(Date().timeIntervalSince1970 * 1000)
    let signedPayload: [String: Any] = [
      "bootstrapDigest": digest,
      "deviceId": deviceId,
      "keyHandle": suppliedHandle,
      "requestId": requestId,
      "submittedAt": submittedAt,
    ]
    let payloadData = try JSONSerialization.data(withJSONObject: signedPayload, options: [])
    let signatureResult = try core([
      "op": "sign_payload",
      "handleId": suppliedHandle,
      "payload": base64([UInt8](payloadData)),
    ])
    let signature = signatureResult["signature"] as? String
    guard let signature else {
      throw sovrelError("enrollment_rejected")
    }
    let record: [String: Any] = [
      "status": "pending_owner_confirmation",
      "requestId": requestId,
      "keyFingerprint": fingerprint,
      "displayLabel": label,
      "bootstrapDigest": digest,
      "submittedAt": submittedAt,
      "signature": signature,
      "transportState": "prepared_not_submitted",
    ]
    try keychain.write(enrollmentPrefix + requestId, value: record)
    try keychain.write(enrollmentCurrentKey, value: record)
    return receipt(record)
  }

  private func probePairing(_ input: [String: Any]) throws -> [String: Any] {
    guard
      let requestId = input["requestId"] as? String,
      let bootstrap = input["bootstrap"] as? [String: Any]
    else {
      throw sovrelError("enrollment_rejected")
    }
    guard let record = try keychain.read(enrollmentPrefix + requestId) else {
      throw sovrelError("enrollment_rejected")
    }
    let digestResult = try core(["op": "hash_canonical", "value": bootstrap])
    let digest = digestResult["digest"] as? String
    guard digest == record["bootstrapDigest"] as? String else {
      throw sovrelError("enrollment_rejected")
    }
    let status = record["status"] as? String ?? "burned"
    if status != "approved" {
      return ["requestId": requestId, "status": status]
    }
    var output: [String: Any] = ["requestId": requestId, "status": "approved"]
    for key in [
      "approvedGrants",
      "approvedRoutes",
      "grantRevision",
      "capabilitySetDigest",
      "decidedAt",
    ] {
      if let value = record[key] {
        output[key] = value
      }
    }
    return output
  }

  private func applyPairingDecision(_ input: [String: Any]) throws -> [String: Any] {
    guard
      let requestId = input["requestId"] as? String,
      let status = input["status"] as? String,
      ["approved", "denied", "expired", "burned", "revoked"].contains(status)
    else {
      throw sovrelError("enrollment_rejected")
    }
    guard var record = try keychain.read(enrollmentPrefix + requestId) else {
      throw sovrelError("enrollment_rejected")
    }
    record["status"] = status
    for key in [
      "approvedGrants",
      "approvedRoutes",
      "grantRevision",
      "capabilitySetDigest",
      "decidedAt",
    ] {
      if let value = input[key] {
        record[key] = value
      }
    }
    try keychain.write(enrollmentPrefix + requestId, value: record)
    let current = try keychain.read(enrollmentCurrentKey)
    if (current?["requestId"] as? String) == requestId {
      try keychain.write(enrollmentCurrentKey, value: record)
    }
    return ["requestId": requestId, "status": status]
  }

  private func issueRelayJoinCredential(_ input: [String: Any]) throws -> [String: Any] {
    guard
      let routeId = input["routeId"] as? String,
      let deviceId = input["deviceId"] as? String,
      let identity = try keychain.read(identityKey),
      identity["deviceId"] as? String == deviceId,
      let record = try keychain.read(credentialPrefix + routeId + "." + deviceId),
      let encoded = record["credential"] as? String,
      let expiresAt = record["expiresAt"] as? NSNumber,
      expiresAt.int64Value > Int64(Date().timeIntervalSince1970 * 1000),
      let bytes = decodeBase64(encoded),
      (16...2048).contains(bytes.count)
    else {
      throw sovrelError("relay_credential_unavailable")
    }
    return [
      "routeId": routeId,
      "bytes": bytes.map { Int($0) },
      "expiresAt": expiresAt,
    ]
  }

  private func storeRelayJoinCredential(_ input: [String: Any]) throws {
    guard
      let routeId = input["routeId"] as? String,
      !routeId.isEmpty,
      let deviceId = input["deviceId"] as? String,
      !deviceId.isEmpty,
      let bytes = byteInput(input["bytes"]),
      (16...2048).contains(bytes.count),
      let expiresAt = input["expiresAt"] as? NSNumber,
      expiresAt.int64Value > Int64(Date().timeIntervalSince1970 * 1000)
    else {
      throw sovrelError("relay_credential_unavailable")
    }
    try keychain.write(
      credentialPrefix + routeId + "." + deviceId,
      value: [
        "routeId": routeId,
        "deviceId": deviceId,
        "credential": base64(bytes),
        "expiresAt": expiresAt,
      ]
    )
  }

  private func revokeDevice(_ input: [String: Any]) throws {
    if
      let current = try keychain.read(identityKey),
      let requested = input["deviceId"] as? String,
      current["deviceId"] as? String != requested
    {
      return
    }
    try keychain.clear()
    _ = try core(["op": "revoke_identity"])
  }

  private func e2eeStartInitiator(_ input: [String: Any]) throws -> String {
    let storedIdentity = try keychain.read(identityKey)
    let storedLabel = storedIdentity?["displayLabel"] as? String
    let identity = try identityView(displayLabel: storedLabel ?? "Sovrel Mobile")
    guard
      let keyHandle = input["keyHandle"] as? [String: Any],
      let suppliedHandle = keyHandle["id"] as? String,
      let identityHandle = (identity["keyHandle"] as? [String: Any])?["id"] as? String,
      suppliedHandle == identityHandle,
      let gatewayKey = byteInput(input["gatewayX25519PublicKey"]),
      let binding = input["binding"] as? [String: Any],
      let route = binding["route"] as? [String: Any],
      let capabilityDigest = byteInput(binding["capabilitySetDigest"]),
      let bootstrapDigest = byteInput(binding["bootstrapDigest"]),
      let connectionNonce = byteInput(binding["connectionNonce"])
    else {
      throw sovrelError("invalid_binding")
    }
    var coreBinding = binding
    coreBinding["capabilitySetDigest"] = base64(capabilityDigest)
    coreBinding["bootstrapDigest"] = base64(bootstrapDigest)
    coreBinding["connectionNonce"] = base64(connectionNonce)
    if route["kind"] as? String == "relay" {
      coreBinding["route"] = [
        "kind": "relay",
        "routeId": route["routeId"] as? String ?? "",
      ]
    } else {
      coreBinding["route"] = [
        "kind": "ssh",
        "hostKeyFingerprint": route["hostKeyFingerprint"] as? String ?? "",
      ]
    }
    let result = try core([
      "op": "e2ee_start",
      "keyHandle": suppliedHandle,
      "gatewayX25519PublicKey": base64(gatewayKey),
      "binding": coreBinding,
    ])
    guard let handleId = result["handleId"] as? String else {
      throw sovrelError("handshake_failed")
    }
    return handleId
  }

  private func e2eeHandleCall(_ operation: String, _ handleId: String) throws -> [UInt8] {
    let result = try core(["op": operation, "handleId": handleId])
    guard let encoded = result["bytes"] as? String, let bytes = decodeBase64(encoded) else {
      return []
    }
    return bytes
  }

  private func e2eeBytesCall(
    _ operation: String,
    _ handleId: String,
    _ field: String,
    _ bytes: [UInt8]
  ) throws -> [UInt8] {
    let result = try core([
      "op": operation,
      "handleId": handleId,
      field: base64(bytes),
    ])
    guard let encoded = result["bytes"] as? String, let output = decodeBase64(encoded) else {
      throw sovrelError("record_invalid")
    }
    return output
  }

  private func core(_ request: [String: Any]) throws -> [String: Any] {
    try SovrelCoreNative.call(request)
  }

  private func receipt(_ record: [String: Any]) -> [String: Any] {
    [
      "requestId": record["requestId"] as? String ?? "",
      "keyFingerprint": record["keyFingerprint"] as? String ?? "",
      "displayLabel": record["displayLabel"] as? String ?? "",
      "status": record["status"] as? String ?? "",
      "transportState": record["transportState"] as? String ?? "",
      "bootstrapDigest": record["bootstrapDigest"] as? String ?? "",
      "submittedAt": record["submittedAt"] ?? 0,
    ]
  }

  private func displayLabel(_ input: [String: Any]) -> String {
    guard let raw = input["displayLabel"] as? String else { return "Sovrel Mobile" }
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    return !trimmed.isEmpty && trimmed.count <= 120 ? trimmed : "Sovrel Mobile"
  }

  private func byteInput(_ value: Any?) -> [UInt8]? {
    if let data = value as? Data {
      return [UInt8](data)
    }
    if let values = value as? [NSNumber] {
      var output: [UInt8] = []
      output.reserveCapacity(values.count)
      for entry in values {
        let number = entry.intValue
        guard (0...255).contains(number) else { return nil }
        output.append(UInt8(number))
      }
      return output
    }
    if let values = value as? [UInt8] {
      return values
    }
    return nil
  }

  private func base64(_ bytes: [UInt8]) -> String {
    Data(bytes).base64EncodedString()
      .replacingOccurrences(of: "+", with: "-")
      .replacingOccurrences(of: "/", with: "_")
      .replacingOccurrences(of: "=", with: "")
  }

  private func decodeBase64(_ value: String) -> [UInt8]? {
    var standard = value
      .replacingOccurrences(of: "-", with: "+")
      .replacingOccurrences(of: "_", with: "/")
    standard += String(repeating: "=", count: (4 - standard.count % 4) % 4)
    guard let data = Data(base64Encoded: standard) else { return nil }
    return [UInt8](data)
  }

  private let identityKey = "identity.v1"
  private let enrollmentPrefix = "enrollment.v1."
  private let enrollmentCurrentKey = "enrollment.v1.current"
  private let credentialPrefix = "credential.v1."
}
