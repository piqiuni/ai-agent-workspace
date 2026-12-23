import CryptoKit
import ExpoModulesCore
import Foundation
import Security

public final class SovrelMobileSecurityModule: Module {
  private let keychain = SovrelKeychainStore()
  private let relayTransport = SovrelRelayTransport()
  private let sshLock = NSRecursiveLock()

  public func definition() -> ModuleDefinition {
    Name("SovrelMobileSecurity")
    Constant("contractVersion") { 1 }

    AsyncFunction("getCapabilities") { () -> [String: Any] in
      _ = try self.core(["op": "hash_canonical", "value": [String: Any]()])
      _ = try self.secureStore()
      return [
        "contractVersion": 1,
        "hardwareBacked": false,
        "biometricRequired": false,
        "keyProtection": self.keyProtection,
        "secureEnclaveAvailable": SecureEnclave.isAvailable,
        "fallbackLabel": "ed25519-x25519-software-keychain",
        "secureEnrollmentStorage": true,
        "enrollmentTransport": "relay-mobile-protocol-v1",
        "secureCredentialStorage": true,
        "credentialIssuance": "native-derived",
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

    AsyncFunction("markPairingSubmitted") { (requestId: String) -> Void in
      try self.markPairingSubmitted(requestId)
    }

    AsyncFunction("applyPairingDecision") { (input: [String: Any]) -> Void in
      self.sshLock.lock()
      defer { self.sshLock.unlock() }
      try self.applyPairingDecision(input)
    }

    AsyncFunction("getRelayCredentialStatus") { (input: [String: Any]) -> [String: Any] in
      try self.relayCredentialStatus(input)
    }

    AsyncFunction("applyRelayCredentialRefresh") { (input: [String: Any]) -> Void in
      try self.applyRelayCredentialRefresh(input)
    }

    AsyncFunction("revokeDevice") { (input: [String: Any]) -> Void in
      self.sshLock.lock()
      defer { self.sshLock.unlock() }
      try self.revokeDevice(input)
    }

    AsyncFunction("relayOpen") { (input: [String: Any]) async throws -> [String: Any] in
      let accepted = try await self.relayOpen(input)
      return [
        "handleId": accepted.handleId,
        "connectionId": accepted.connectionId,
        "maxFrameBytes": accepted.maxFrameBytes,
        "maxQueuedBytes": accepted.maxQueuedBytes,
      ]
    }

    AsyncFunction("relaySend") { (handleId: String, frame: Data) async throws -> Void in
      try await self.relayTransport.send(handleId: handleId, frame: frame)
    }

    AsyncFunction("relayPoll") { (handleId: String, timeoutMs: Int) -> [String: Any] in
      let poll = try self.relayTransport.poll(handleId: handleId, timeoutMs: timeoutMs)
      switch poll.kind {
      case "frame":
        return ["kind": "frame", "bytes": poll.bytes ?? Data()]
      case "closed":
        return ["kind": "closed", "code": poll.code, "reason": poll.reason]
      default:
        return ["kind": "timeout"]
      }
    }

    AsyncFunction("relayClose") { (handleId: String, code: Int, reason: String) -> Void in
      self.relayTransport.close(handleId: handleId, code: code, reason: reason)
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

    AsyncFunction("sshRoutePrepare") { (input: [String: Any]) -> [String: Any] in
      self.sshLock.lock()
      defer { self.sshLock.unlock() }
      return try SovrelSshRuntime(keychain: try self.secureStore()).routePrepare(
        input,
        now: Int64(Date().timeIntervalSince1970 * 1000)
      )
    }

    AsyncFunction("sshRouteAuthorize") { (input: [String: Any]) -> [String: Any] in
      self.sshLock.lock()
      defer { self.sshLock.unlock() }
      return try SovrelSshRuntime(keychain: try self.secureStore()).routeAuthorize(input)
    }

    AsyncFunction("sshRoutesRevoke") { (input: [String: Any]) -> Void in
      self.sshLock.lock()
      defer { self.sshLock.unlock() }
      try SovrelSshRuntime(keychain: try self.secureStore()).routesRevoke(
        input,
        now: Int64(Date().timeIntervalSince1970 * 1000)
      )
    }

    AsyncFunction("sshKeyExport") { (input: [String: Any]) -> [String: Any] in
      self.sshLock.lock()
      defer { self.sshLock.unlock() }
      return try SovrelSshRuntime(keychain: try self.secureStore()).keyExport(input)
    }

    AsyncFunction("sshKeyRotate") { (input: [String: Any]) -> [String: Any] in
      self.sshLock.lock()
      defer { self.sshLock.unlock() }
      return try SovrelSshRuntime(keychain: try self.secureStore()).keyRotate(
        input,
        now: Int64(Date().timeIntervalSince1970 * 1000)
      )
    }

    AsyncFunction("sshKeyRevoke") { (input: [String: Any]) -> Void in
      self.sshLock.lock()
      defer { self.sshLock.unlock() }
      try SovrelSshRuntime(keychain: try self.secureStore()).keyRevoke(
        input,
        now: Int64(Date().timeIntervalSince1970 * 1000)
      )
    }

    AsyncFunction("sshOpenFixedForward") { (input: [String: Any]) -> [String: Any] in
      self.sshLock.lock()
      defer { self.sshLock.unlock() }
      return try SovrelSshRuntime(keychain: try self.secureStore()).openFixedForward(input)
    }

    AsyncFunction("sshPoll") { (handleId: String, timeoutMs: Int) -> [String: Any] in
      return try SovrelSshRuntime.poll(handleId: handleId, timeoutMs: timeoutMs)
    }

    AsyncFunction("sshSend") { (handleId: String, frame: Data) -> Void in
      try SovrelSshRuntime.send(handleId: handleId, frame: frame)
    }

    AsyncFunction("sshClose") { (handleId: String) -> Void in
      try SovrelSshRuntime.close(handleId: handleId)
    }
  }

  private var keyProtection: String { "os-keychain-software" }

  private func secureStore() throws -> SovrelKeychainStore {
    let store = keychain
    if let marker = try store.read(pendingRevokeKey) {
      let pendingEpoch = (marker["revocationEpoch"] as? NSNumber)?.int64Value
      var coreError: Error?
      do {
        _ = try core(["op": "revoke_identity"])
      } catch {
        coreError = error
      }
      do {
        try store.clear()
        if let pendingEpoch {
          try SovrelSshRouteStore(store: store).restoreRevocationEpoch(pendingEpoch)
        }
      } catch {
        throw sovrelError("keystore_unavailable")
      }
      if let coreError {
        do {
          try store.write(pendingRevokeKey, value: marker)
        } catch {
          throw sovrelError("keystore_unavailable")
        }
        throw coreError
      }
    }
    try SovrelSshRouteStore(store: store).retryPendingRevocations(
      now: Int64(Date().timeIntervalSince1970 * 1000)
    )
    return store
  }

  private func identityView(displayLabel: String) throws -> [String: Any] {
    let store = try secureStore()
    var record = try store.read(identityKey)
      ?? createIdentityRecord(store: store, displayLabel: displayLabel)
    if record["displayLabel"] as? String != displayLabel {
      record["displayLabel"] = displayLabel
      try store.write(identityKey, value: record)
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

  private func createIdentityRecord(
    store: SovrelKeychainStore,
    displayLabel: String
  ) throws -> [String: Any] {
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
    try store.write(identityKey, value: record)
    return record
  }

  private func beginPairingEnrollment(_ input: [String: Any]) throws -> [String: Any] {
    let store = try secureStore()
    let stored = try store.read(identityKey)
    let identity = try identityView(
      displayLabel: stored?["displayLabel"] as? String ?? displayLabel(input)
    )
    guard
      let bootstrap = input["bootstrap"] as? [String: Any],
      let gateway = bootstrap["gateway"] as? [String: Any],
      let gatewayBundle = gateway["publicBundle"] as? [String: Any],
      let routes = bootstrap["routes"] as? [Any],
      let requestedGrants = input["requestedGrants"] as? [Any],
      let keyHandle = input["keyHandle"] as? [String: Any],
      let suppliedHandle = keyHandle["id"] as? String,
      let identityHandle = (identity["keyHandle"] as? [String: Any])?["id"] as? String,
      suppliedHandle == identityHandle
    else {
      throw sovrelError("invalid_opaque_handle")
    }
    let digestResult = try core(["op": "hash_canonical", "value": bootstrap])
    guard
      let digest = digestResult["digest"] as? String,
      let deviceId = identity["deviceId"] as? String,
      let fingerprint = identity["keyFingerprint"] as? String,
      let label = identity["displayLabel"] as? String,
      let gatewayId = gateway["id"] as? String,
      let gatewayFingerprint = gateway["keyFingerprint"] as? String,
      let gatewayPublicKey = gatewayBundle["ed25519PublicKey"] as? String,
      let gatewayKeyEpoch = gatewayBundle["keyEpoch"] as? NSNumber,
      let pairingCode = bootstrap["pairingCode"] as? String,
      let intentId = bootstrap["intentId"] as? String,
      let expiresAt = bootstrap["expiresAt"] as? NSNumber
    else {
      throw sovrelError("enrollment_rejected")
    }
    guard gatewayBundle["gatewayId"] as? String == gatewayId else {
      throw sovrelError("gateway_verification_failed")
    }
    _ = try core(["op": "verify_gateway", "publicBundle": gatewayBundle, "expectedFingerprint": gatewayFingerprint])
    guard let grantsDigest = try core(["op": "hash_mobile_grants", "grants": requestedGrants])["digest"] as? String else {
      throw sovrelError("enrollment_rejected")
    }
    if
      let current = try store.read(enrollmentCurrentKey),
      current["bootstrapDigest"] as? String == digest,
      current["requestedGrantsDigest"] as? String == grantsDigest,
      current["keyFingerprint"] as? String == fingerprint,
      current["status"] as? String == "pending_owner_confirmation",
      ["prepared_not_submitted", "submitted"].contains(current["transportState"] as? String ?? ""),
      let existingId = current["requestId"] as? String
    {
      try store.write(enrollmentPrefix + existingId, value: current)
      return receipt(current)
    }
    let uuidResult = try core(["op": "random_uuid"])
    guard let uuid = uuidResult["uuid"] as? String else {
      throw sovrelError("enrollment_rejected")
    }
    let requestId = "mpr:v1:\(uuid)"
    let submittedAt = Int(Date().timeIntervalSince1970 * 1000)
    var nonceBytes = [UInt8](repeating: 0, count: 32)
    let randomStatus = nonceBytes.withUnsafeMutableBytes {
      SecRandomCopyBytes(kSecRandomDefault, 32, $0.baseAddress!)
    }
    guard randomStatus == errSecSuccess else {
      throw sovrelError("identity_unavailable")
    }
    let nonce = base64(nonceBytes)
    for index in nonceBytes.indices { nonceBytes[index] = 0 }
    let signatureResult = try core([
      "op": "sign_mobile_pairing_enrollment",
      "handleId": suppliedHandle,
      "gatewayId": gatewayId,
      "gatewayFingerprint": gatewayFingerprint,
      "intentId": intentId,
      "pairingCode": pairingCode,
      "requestedGrants": requestedGrants,
      "nonce": nonce,
      "issuedAt": submittedAt,
    ])
    let signature = signatureResult["signature"] as? String
    guard let signature else {
      throw sovrelError("enrollment_rejected")
    }
    let deviceBundle = identity["publicBundle"] as? [String: Any]
    let record: [String: Any] = [
      "status": "pending_owner_confirmation",
      "requestId": requestId,
      "keyFingerprint": fingerprint,
      "displayLabel": label,
      "bootstrapDigest": digest,
      "requestedGrantsDigest": grantsDigest,
      "submittedAt": submittedAt,
      "nonce": nonce,
      "enrollmentSignature": signature,
      "pairingCode": pairingCode,
      "gatewayId": gatewayId,
      "gatewayFingerprint": gatewayFingerprint,
      "gatewayEd25519PublicKey": gatewayPublicKey,
      "gatewayKeyEpoch": gatewayKeyEpoch,
      "gatewayExpiresAt": expiresAt,
      "deviceId": deviceId,
      "deviceKeyEpoch": deviceBundle?["keyEpoch"] ?? 0,
      "requestedGrants": requestedGrants,
      "requestedRoutes": routes,
      "signature": signature,
      "transportState": "prepared_not_submitted",
    ]
    try store.write(enrollmentPrefix + requestId, value: record)
    try store.write(enrollmentCurrentKey, value: record)
    return receipt(record)
  }

  private func probePairing(_ input: [String: Any]) throws -> [String: Any] {
    let store = try secureStore()
    guard
      let requestId = input["requestId"] as? String,
      let bootstrap = input["bootstrap"] as? [String: Any]
    else {
      throw sovrelError("enrollment_rejected")
    }
    guard let record = try store.read(enrollmentPrefix + requestId) else {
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

  private func markPairingSubmitted(_ requestId: String) throws {
    let store = try secureStore()
    guard
      var record = try store.read(enrollmentPrefix + requestId),
      record["status"] as? String == "pending_owner_confirmation"
    else {
      throw sovrelError("enrollment_rejected")
    }
    if record["transportState"] as? String == "submitted" {
      return
    }
    guard record["transportState"] as? String == "prepared_not_submitted" else {
      throw sovrelError("enrollment_rejected")
    }
    record["transportState"] = "submitted"
    try persistEnrollment(store: store, requestId: requestId, record: record)
  }

  private func applyPairingDecision(_ input: [String: Any]) throws {
    let store = try secureStore()
    guard
      let requestId = input["requestId"] as? String,
      let decision = input["decision"] as? [String: Any],
      let signature = input["signature"] as? String,
      var record = try store.read(enrollmentPrefix + requestId)
    else {
      throw sovrelError("enrollment_rejected")
    }
    guard
      let gatewayPublicKey = record["gatewayEd25519PublicKey"] as? String,
      let currentStatus = record["status"] as? String,
      let requestedGrants = record["requestedGrants"] as? [Any],
      let requestedRoutes = record["requestedRoutes"] as? [Any],
      let gatewayId = record["gatewayId"] as? String,
      let bootstrapDigest = record["bootstrapDigest"] as? String,
      let deviceId = record["deviceId"] as? String,
      let deviceKeyEpoch = record["deviceKeyEpoch"] as? NSNumber
    else {
      throw sovrelError("enrollment_rejected")
    }
    let verified: [String: Any]
    do {
      verified = try core([
        "op": "verify_pairing_decision",
        "gatewayEd25519PublicKey": gatewayPublicKey,
        "decision": decision,
        "signature": signature,
        "currentStatus": currentStatus,
        "requestedGrants": requestedGrants,
        "requestedRoutes": requestedRoutes,
        "expectedGatewayId": gatewayId,
        "expectedRequestId": requestId,
        "expectedBootstrapDigest": bootstrapDigest,
        "expectedDeviceId": deviceId,
        "expectedDeviceKeyEpoch": deviceKeyEpoch,
        "now": Int(Date().timeIntervalSince1970 * 1000),
      ])
    } catch {
      throw sovrelError("enrollment_rejected")
    }
    guard
      let decisionDigest = verified["decisionDigest"] as? String,
      let status = verified["status"] as? String
    else {
      throw sovrelError("enrollment_rejected")
    }
    if verified["idempotent"] as? Bool == true {
      guard record["lastDecisionDigest"] as? String == decisionDigest else {
        throw sovrelError("enrollment_rejected")
      }
      return
    }
    if status == "approved" {
      guard
        let approvedRoutes = decision["approvedRoutes"] as? [[String: Any]],
        let grantRevision = decision["grantRevision"] as? NSNumber
      else {
        throw sovrelError("pairing_decision_invalid")
      }
      let now = Int64(Date().timeIntervalSince1970 * 1000)
      try SovrelSshRouteStore(store: store).promoteApproved(
        identityDeviceId: deviceId,
        gatewayId: gatewayId,
        deviceId: deviceId,
        bootstrapDigest: bootstrapDigest,
        approvedRoutes: approvedRoutes,
        grantRevision: grantRevision.int64Value,
        now: now
      )
      let credentialStore = SovrelRelayCredentialStore(store: store)
      try credentialStore.removeCredentials(record: record)
      guard
        let approvedGrants = decision["approvedGrants"] as? [Any],
        let capabilityDigest = decision["capabilitySetDigest"] as? String,
        let credentialExpiry = decision["credentialExpiresAt"] as? NSNumber,
        let issuedAt = decision["issuedAt"] as? NSNumber
      else {
        throw sovrelError("pairing_decision_invalid")
      }
      try credentialStore.storeApprovedCredentials(
        enrollment: record,
        decision: decision,
        approvedRoutes: approvedRoutes
      )
      record["approvedGrants"] = approvedGrants
      record["approvedRoutes"] = approvedRoutes
      record["grantRevision"] = grantRevision
      record["capabilitySetDigest"] = capabilityDigest
      record["decidedAt"] = issuedAt
      record["credentialExpiresAt"] = credentialExpiry
    } else {
      try SovrelSshRouteStore(store: store).revokePendingForPairing(
        identityDeviceId: deviceId,
        gatewayId: gatewayId,
        deviceId: deviceId,
        bootstrapDigest: bootstrapDigest,
        now: Int64(Date().timeIntervalSince1970 * 1000)
      )
      try SovrelRelayCredentialStore(store: store).removeCredentials(record: record)
    }
    record["status"] = status
    record["transportState"] = status
    record["lastDecisionDigest"] = decisionDigest
    record.removeValue(forKey: "pairingCode")
    try persistEnrollment(store: store, requestId: requestId, record: record)
  }

  private func persistEnrollment(
    store: SovrelKeychainStore,
    requestId: String,
    record: [String: Any]
  ) throws {
    try store.write(enrollmentPrefix + requestId, value: record)
    let current = try store.read(enrollmentCurrentKey)
    if current?["requestId"] as? String == requestId {
      try store.write(enrollmentCurrentKey, value: record)
    }
  }

  private func relayOpen(_ input: [String: Any]) async throws -> NativeRelayAccepted {
    guard
      let origin = input["origin"] as? String,
      let routeId = input["routeId"] as? String,
      let deviceId = input["deviceId"] as? String
    else {
      throw sovrelError("protocol_error")
    }
    let timeoutMs = (input["joinTimeoutMs"] as? NSNumber)?.intValue ?? 8_000
    var credential = try SovrelRelayCredentialStore(store: try secureStore()).resolveCredential(
      origin: origin,
      routeId: routeId,
      deviceId: deviceId,
      now: Int64(Date().timeIntervalSince1970 * 1000)
    )
    defer { for index in credential.indices { credential[index] = 0 } }
    return try await relayTransport.open(
      origin: origin,
      routeId: routeId,
      credential: Data(credential),
      timeoutMs: timeoutMs
    )
  }

  private func relayCredentialStatus(_ input: [String: Any]) throws -> [String: Any] {
    guard
      let routeId = input["routeId"] as? String,
      let deviceId = input["deviceId"] as? String
    else {
      throw sovrelError("protocol_error")
    }
    return try SovrelRelayCredentialStore(store: try secureStore()).status(
      routeId: routeId,
      deviceId: deviceId,
      now: Int64(Date().timeIntervalSince1970 * 1000)
    )
  }

  private func applyRelayCredentialRefresh(_ input: [String: Any]) throws {
    guard
      let routeId = input["routeId"] as? String,
      let deviceId = input["deviceId"] as? String,
      let descriptor = input["decision"] as? [String: Any],
      let signature = input["signature"] as? String
    else {
      throw sovrelError("enrollment_rejected")
    }
    try SovrelRelayCredentialStore(store: try secureStore()).applyRefresh(
      routeId: routeId,
      descriptor: descriptor,
      signature: signature,
      deviceId: deviceId,
      now: Int64(Date().timeIntervalSince1970 * 1000)
    )
  }

  private func revokeDevice(_ input: [String: Any]) throws {
    let store = try secureStore()
    let current = try store.read(identityKey)
    let requested = input["deviceId"] as? String
    if let requested {
      guard let current else {
        throw sovrelError("identity_unavailable")
      }
      guard current["deviceId"] as? String == requested else {
        throw sovrelError("device_identity_mismatch")
      }
    }
    var marker: [String: Any] = ["deviceId": current?["deviceId"] as? String ?? requested ?? ""]
    var storeFailure: Error?
    var coreFailure: Error?
    var revocationEpoch: Int64?
    if let sshDeviceId = current?["deviceId"] as? String ?? requested, !sshDeviceId.isEmpty {
      do {
        revocationEpoch = try SovrelSshRouteStore(store: store).beginDeviceRevocation(
          identityDeviceId: sshDeviceId,
          now: Int64(Date().timeIntervalSince1970 * 1000)
        )
      } catch {
        storeFailure = error
      }
    }
    if let revocationEpoch {
      marker["revocationEpoch"] = revocationEpoch
    }
    do {
      try store.write(pendingRevokeKey, value: marker)
    } catch {
      storeFailure = error
    }
    do {
      _ = try core(["op": "revoke_identity"])
    } catch {
      coreFailure = error
    }
    do {
      try store.clear()
      if let revocationEpoch {
        try SovrelSshRouteStore(store: store).restoreRevocationEpoch(revocationEpoch)
      }
    } catch {
      if storeFailure == nil { storeFailure = error }
    }
    if coreFailure != nil {
      do {
        try store.write(pendingRevokeKey, value: marker)
      } catch {
        if storeFailure == nil { storeFailure = error }
      }
    }
    if storeFailure != nil { throw sovrelError("keystore_unavailable") }
    if coreFailure != nil { throw sovrelError("native_security_unavailable") }
  }

  private func e2eeStartInitiator(_ input: [String: Any]) throws -> String {
    let storedIdentity = try secureStore().read(identityKey)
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
    guard let routeKind = route["kind"] as? String else {
      throw sovrelError("invalid_binding")
    }
    switch routeKind {
    case "relay":
      coreBinding["route"] = [
        "kind": "relay",
        "routeId": route["routeId"] as? String ?? "",
      ]
    case "ssh":
      coreBinding["route"] = [
        "kind": "ssh",
        "host": route["host"] as? String ?? "",
        "port": route["port"] ?? 0,
        "username": route["username"] as? String ?? "",
        "hostKeyFingerprint": route["hostKeyFingerprint"] as? String ?? "",
        "mobileProtocolPort": route["mobileProtocolPort"] ?? 0,
      ]
    case "p2p":
      guard
        let bindingVersion = route["bindingVersion"] as? String,
        bindingVersion == "p2p-binding-v1",
        let digest = lowercaseHexDigest(route["p2pBindingDigest"])
      else {
        throw sovrelError("invalid_binding")
      }
      coreBinding["route"] = [
        "kind": "p2p",
        "p2pBindingDigest": base64(digest),
      ]
    default:
      throw sovrelError("invalid_binding")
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
    guard let encoded = result["bytes"] as? String, let bytes = decodeBase64(encoded) else { return [] }
    return bytes
  }

  private func e2eeBytesCall(_ operation: String, _ handleId: String, _ field: String, _ bytes: [UInt8]) throws -> [UInt8] {
    let result = try core(["op": operation, "handleId": handleId, field: base64(bytes)])
    guard let encoded = result["bytes"] as? String, let output = decodeBase64(encoded) else {
      throw sovrelError("record_invalid")
    }
    return output
  }

  private func core(_ request: [String: Any]) throws -> [String: Any] { try SovrelCoreNative.call(request) }

  private func receipt(_ record: [String: Any]) -> [String: Any] {
    [
      "requestId": record["requestId"] as? String ?? "", "keyFingerprint": record["keyFingerprint"] as? String ?? "",
      "displayLabel": record["displayLabel"] as? String ?? "", "status": record["status"] as? String ?? "",
      "transportState": record["transportState"] as? String ?? "", "nonce": record["nonce"] as? String ?? "",
      "enrollmentSignature": record["enrollmentSignature"] as? String ?? "",
      "bootstrapDigest": record["bootstrapDigest"] as? String ?? "",
      "submittedAt": record["submittedAt"] ?? 0,
    ]
  }

  private func displayLabel(_ input: [String: Any]) -> String {
    let trimmed = (input["displayLabel"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    return !trimmed.isEmpty && trimmed.count <= 120 ? trimmed : "Sovrel Mobile"
  }

  private func byteInput(_ value: Any?) -> [UInt8]? {
    if let data = value as? Data { return [UInt8](data) }
    if let values = value as? [UInt8] { return values }
    guard let values = value as? [NSNumber] else { return nil }
    var output: [UInt8] = []
    for entry in values {
      let number = entry.intValue; guard (0...255).contains(number) else { return nil }
      output.append(UInt8(number))
    }
    return output
  }

  private func lowercaseHexDigest(_ value: Any?) -> [UInt8]? {
    guard let text = value as? String else { return nil }
    let bytes = Array(text.utf8)
    guard bytes.count == 64 else { return nil }
    func nibble(_ byte: UInt8) -> UInt8? {
      switch byte {
      case 48...57: return byte - 48
      case 97...102: return byte - 87
      default: return nil
      }
    }
    var output: [UInt8] = []
    for index in stride(from: 0, to: 64, by: 2) {
      guard let high = nibble(bytes[index]), let low = nibble(bytes[index + 1]) else {
        return nil
      }
      output.append((high << 4) | low)
    }
    return output.contains(where: { $0 != 0 }) ? output : nil
  }

  private func base64(_ bytes: [UInt8]) -> String {
    Data(bytes).base64EncodedString().replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
  }

  private func decodeBase64(_ value: String) -> [UInt8]? {
    var standard = value.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
    standard += String(repeating: "=", count: (4 - standard.count % 4) % 4)
    return Data(base64Encoded: standard).map { [UInt8]($0) }
  }

  private let identityKey = "identity.v1"
  private let enrollmentPrefix = "enrollment.v1."
  private let enrollmentCurrentKey = "enrollment.v1.current"
  private let pendingRevokeKey = "revocation.v1.pending"
}
