import Foundation

final class SovrelRelayCredentialStore {
  private let store: SovrelKeychainStore

  init(store: SovrelKeychainStore) {
    self.store = store
  }

  func removeCredentials(record: [String: Any]) throws {
    guard
      let routes = record["requestedRoutes"] as? [[String: Any]],
      let deviceId = record["deviceId"] as? String
    else { return }
    for route in routes where route["kind"] as? String == "relay" {
      if let routeId = route["routeId"] as? String {
        try store.remove(credentialPrefix + routeId + "." + deviceId)
      }
    }
  }

  func removeStaleCredentials(
    enrollment: [String: Any],
    approvedRoutes: [[String: Any]]
  ) throws {
    guard
      let requested = enrollment["requestedRoutes"] as? [[String: Any]],
      let deviceId = enrollment["deviceId"] as? String
    else { return }
    let approved = Set(
      approvedRoutes.compactMap { route -> String? in
        guard route["kind"] as? String == "relay" else { return nil }
        return route["routeId"] as? String
      }
    )
    for route in requested where route["kind"] as? String == "relay" {
      guard
        let routeId = route["routeId"] as? String,
        !approved.contains(routeId)
      else { continue }
      try store.remove(credentialPrefix + routeId + "." + deviceId)
    }
  }

  func storeApprovedCredentials(
    enrollment: [String: Any],
    decision: [String: Any],
    approvedRoutes: [[String: Any]]
  ) throws {
    var descriptors: [String: [String: Any]] = [:]
    if let listed = decision["relayCredentials"] as? [[String: Any]] {
      for entry in listed {
        if let routeId = entry["routeId"] as? String {
          descriptors[routeId] = entry
        }
      }
    }
    guard
      let pairingCode = enrollment["pairingCode"] as? String,
      let gatewayId = enrollment["gatewayId"] as? String,
      let deviceId = enrollment["deviceId"] as? String,
      let fallbackExpiry = (decision["credentialExpiresAt"] as? NSNumber)?.int64Value
    else {
      throw sovrelError("relay_credential_unavailable")
    }
    for route in approvedRoutes where route["kind"] as? String == "relay" {
      guard let routeId = route["routeId"] as? String else { continue }
      let descriptor = descriptors[routeId]
      let expiresAt = (descriptor?["expiresAt"] as? NSNumber)?.int64Value ?? fallbackExpiry
      let seedResult = try core([
        "op": "derive_relay_credential",
        "pairingCode": pairingCode,
        "gatewayId": gatewayId,
        "routeId": routeId,
        "expiresAt": expiresAt,
      ])
      guard let seed = seedResult["bytes"] as? String else {
        throw sovrelError("relay_credential_unavailable")
      }
      let epoch = (descriptor?["epoch"] as? NSNumber)?.int64Value ?? 0
      let recoveryEpoch = (descriptor?["recoveryEpoch"] as? NSNumber)?.int64Value ?? 0
      let recoveryExpiresAt =
        (descriptor?["recoveryExpiresAt"] as? NSNumber)?.int64Value ?? 0
      let credential = epoch > 0
        ? try deriveEpochCredential(
          seed: seed,
          gatewayId: gatewayId,
          routeId: routeId,
          epoch: epoch,
          kind: "mobile"
        )
        : seed
      let recoveryCredential = recoveryEpoch > 0
        ? try deriveEpochCredential(
          seed: seed,
          gatewayId: gatewayId,
          routeId: routeId,
          epoch: recoveryEpoch,
          kind: "recovery"
        )
        : ""
      let record: [String: Any] = [
        "v": 1,
        "routeId": routeId,
        "deviceId": deviceId,
        "gatewayId": gatewayId,
        "seed": seed,
        "epoch": epoch,
        "expiresAt": expiresAt,
        "recoveryEpoch": recoveryEpoch,
        "recoveryExpiresAt": recoveryExpiresAt,
        "credential": credential,
        "recoveryCredential": recoveryCredential,
      ]
      try store.write(credentialPrefix + routeId + "." + deviceId, value: record)
    }
  }

  func status(routeId: String, deviceId: String, now: Int64) throws -> [String: Any] {
    try requireIdentity(deviceId: deviceId)
    guard let enrollment = try store.read(enrollmentCurrentKey) else {
      return missingStatus()
    }
    let status = enrollment["status"] as? String ?? ""
    if status == "pending_owner_confirmation" {
      guard routeAllowed(routeId: routeId, routes: enrollment["requestedRoutes"] as? [[String: Any]])
      else { return missingStatus() }
      return statusMap(
        state: "pending",
        epoch: 0,
        expiresAt: (enrollment["gatewayExpiresAt"] as? NSNumber)?.int64Value ?? 0,
        recoveryEpoch: 0,
        recoveryExpiresAt: 0
      )
    }
    guard
      status == "approved",
      routeAllowed(routeId: routeId, routes: enrollment["approvedRoutes"] as? [[String: Any]]),
      let record = readCredential(enrollment: enrollment, routeId: routeId, deviceId: deviceId)
    else {
      return missingStatus()
    }
    let epoch = int64(record["epoch"])
    let expiresAt = int64(record["expiresAt"])
    let recoveryEpoch = int64(record["recoveryEpoch"])
    let recoveryExpiresAt = int64(record["recoveryExpiresAt"])
    let state: String
    if epoch > 0, expiresAt > now, isValidCredential(record["credential"] as? String) {
      state = "valid"
    } else if recoveryEpoch > 0, recoveryExpiresAt > now,
      isValidCredential(record["recoveryCredential"] as? String)
    {
      state = "recovery"
    } else {
      state = "expired"
    }
    return statusMap(
      state: state,
      epoch: epoch,
      expiresAt: expiresAt,
      recoveryEpoch: recoveryEpoch,
      recoveryExpiresAt: recoveryExpiresAt
    )
  }

  func resolveCredential(
    origin: String,
    routeId: String,
    deviceId: String,
    now: Int64
  ) throws -> [UInt8] {
    try requireIdentity(deviceId: deviceId)
    guard let enrollment = try store.read(enrollmentCurrentKey) else {
      throw sovrelError("relay_credential_unavailable")
    }
    let status = enrollment["status"] as? String ?? ""
    if status == "pending_owner_confirmation" {
      guard
        routeMatches(
          origin: origin,
          routeId: routeId,
          routes: enrollment["requestedRoutes"] as? [[String: Any]]
        ),
        enrollment["deviceId"] as? String == deviceId,
        int64(enrollment["gatewayExpiresAt"]) > now,
        let pairingCode = enrollment["pairingCode"] as? String,
        !pairingCode.isEmpty,
        let gatewayId = enrollment["gatewayId"] as? String
      else {
        throw sovrelError("relay_credential_unavailable")
      }
      let seedResult = try core([
        "op": "derive_relay_credential",
        "pairingCode": pairingCode,
        "gatewayId": gatewayId,
        "routeId": routeId,
        "expiresAt": int64(enrollment["gatewayExpiresAt"]),
      ])
      guard
        let seed = seedResult["bytes"] as? String,
        let bytes = decodeCredential(seed)
      else {
        throw sovrelError("relay_credential_unavailable")
      }
      return bytes
    }
    guard
      status == "approved",
      routeMatches(
        origin: origin,
        routeId: routeId,
        routes: enrollment["approvedRoutes"] as? [[String: Any]]
      ),
      let record = readCredential(enrollment: enrollment, routeId: routeId, deviceId: deviceId)
    else {
      throw sovrelError("relay_credential_unavailable")
    }
    let epoch = int64(record["epoch"])
    let expiresAt = int64(record["expiresAt"])
    if epoch > 0, expiresAt > now, let bytes = decodeCredential(record["credential"] as? String) {
      return bytes
    }
    let recoveryEpoch = int64(record["recoveryEpoch"])
    let recoveryExpiresAt = int64(record["recoveryExpiresAt"])
    if recoveryEpoch > 0, recoveryExpiresAt > now,
      let bytes = decodeCredential(record["recoveryCredential"] as? String)
    {
      return bytes
    }
    throw sovrelError("relay_credential_unavailable")
  }

  func applyRefresh(
    routeId: String,
    descriptor: [String: Any],
    signature: String,
    deviceId: String,
    now: Int64
  ) throws {
    try requireIdentity(deviceId: deviceId)
    guard
      let enrollment = try store.read(enrollmentCurrentKey),
      enrollment["status"] as? String == "approved",
      routeAllowed(routeId: routeId, routes: enrollment["approvedRoutes"] as? [[String: Any]]),
      var current = readCredential(enrollment: enrollment, routeId: routeId, deviceId: deviceId),
      let gatewayPublicKey = enrollment["gatewayEd25519PublicKey"] as? String,
      let gatewayId = enrollment["gatewayId"] as? String
    else {
      throw sovrelError("relay_credential_unavailable")
    }
    let verified: [String: Any]
    do {
      verified = try core([
        "op": "verify_relay_credential_refresh",
        "gatewayEd25519PublicKey": gatewayPublicKey,
        "decision": descriptor,
        "signature": signature,
        "expectedGatewayId": gatewayId,
        "expectedDeviceId": deviceId,
        "expectedRouteId": routeId,
        "currentEpoch": int64(current["epoch"]),
        "currentExpiresAt": int64(current["expiresAt"]),
        "currentRecoveryEpoch": int64(current["recoveryEpoch"]),
        "currentRecoveryExpiresAt": int64(current["recoveryExpiresAt"]),
        "now": now,
      ])
    } catch {
      throw sovrelError("relay_credential_unavailable")
    }
    let epoch = int64(verified["epoch"])
    let expiresAt = int64(verified["expiresAt"])
    let recoveryEpoch = int64(verified["recoveryEpoch"])
    let recoveryExpiresAt = int64(verified["recoveryExpiresAt"])
    if epoch == int64(current["epoch"]), expiresAt == int64(current["expiresAt"]),
      recoveryEpoch == int64(current["recoveryEpoch"]),
      recoveryExpiresAt == int64(current["recoveryExpiresAt"])
    {
      return
    }
    guard let seed = current["seed"] as? String else {
      throw sovrelError("relay_credential_unavailable")
    }
    let credential = epoch > 0
      ? try deriveEpochCredential(
        seed: seed,
        gatewayId: gatewayId,
        routeId: routeId,
        epoch: epoch,
        kind: "mobile"
      )
      : current["credential"] as? String ?? ""
    let recoveryCredential = recoveryEpoch > 0
      ? try deriveEpochCredential(
        seed: seed,
        gatewayId: gatewayId,
        routeId: routeId,
        epoch: recoveryEpoch,
        kind: "recovery"
      )
      : ""
    current["epoch"] = epoch
    current["expiresAt"] = expiresAt
    current["recoveryEpoch"] = recoveryEpoch
    current["recoveryExpiresAt"] = recoveryExpiresAt
    current["credential"] = credential
    current["recoveryCredential"] = recoveryCredential
    try store.write(credentialPrefix + routeId + "." + deviceId, value: current)
  }

  private func readCredential(
    enrollment: [String: Any],
    routeId: String,
    deviceId: String
  ) -> [String: Any]? {
    guard
      let record = try? store.read(credentialPrefix + routeId + "." + deviceId),
      (record["v"] as? NSNumber)?.intValue == 1,
      record["routeId"] as? String == routeId,
      record["deviceId"] as? String == deviceId,
      record["gatewayId"] as? String == enrollment["gatewayId"] as? String,
      let seed = record["seed"] as? String,
      !seed.isEmpty
    else { return nil }
    return record
  }

  private func requireIdentity(deviceId: String) throws {
    guard
      let identity = try store.read(identityKey),
      identity["deviceId"] as? String == deviceId
    else {
      throw sovrelError("device_identity_mismatch")
    }
  }

  private func routeAllowed(routeId: String, routes: [[String: Any]]?) -> Bool {
    routes?.contains(where: {
      $0["kind"] as? String == "relay" && $0["routeId"] as? String == routeId
    }) ?? false
  }

  private func routeMatches(origin: String, routeId: String, routes: [[String: Any]]?) -> Bool {
    routes?.contains(where: {
      $0["kind"] as? String == "relay" &&
        ($0["origin"] as? String)?.trimmingCharacters(in: CharacterSet(charactersIn: "/")) ==
          origin.trimmingCharacters(in: CharacterSet(charactersIn: "/")) &&
        $0["routeId"] as? String == routeId
    }) ?? false
  }

  private func deriveEpochCredential(
    seed: String,
    gatewayId: String,
    routeId: String,
    epoch: Int64,
    kind: String
  ) throws -> String {
    let result = try core([
      "op": "derive_relay_epoch_credential",
      "seed": seed,
      "gatewayId": gatewayId,
      "routeId": routeId,
      "epoch": epoch,
      "kind": kind,
    ])
    guard let bytes = result["bytes"] as? String else {
      throw sovrelError("relay_credential_unavailable")
    }
    return bytes
  }

  private func core(_ request: [String: Any]) throws -> [String: Any] {
    try SovrelCoreNative.call(request)
  }

  private func decodeCredential(_ value: String?) -> [UInt8]? {
    guard let value, !value.isEmpty else { return nil }
    var standard = value
      .replacingOccurrences(of: "-", with: "+")
      .replacingOccurrences(of: "_", with: "/")
    standard += String(repeating: "=", count: (4 - standard.count % 4) % 4)
    guard let data = Data(base64Encoded: standard), data.count == 32 else { return nil }
    return [UInt8](data)
  }

  private func isValidCredential(_ value: String?) -> Bool {
    guard var bytes = decodeCredential(value) else { return false }
    for index in bytes.indices { bytes[index] = 0 }
    return true
  }

  private func int64(_ value: Any?) -> Int64 {
    (value as? NSNumber)?.int64Value ?? 0
  }

  private func missingStatus() -> [String: Any] {
    statusMap(state: "missing", epoch: 0, expiresAt: 0, recoveryEpoch: 0, recoveryExpiresAt: 0)
  }

  private func statusMap(
    state: String,
    epoch: Int64,
    expiresAt: Int64,
    recoveryEpoch: Int64,
    recoveryExpiresAt: Int64
  ) -> [String: Any] {
    [
      "state": state,
      "epoch": epoch,
      "expiresAt": expiresAt,
      "recoveryEpoch": recoveryEpoch,
      "recoveryExpiresAt": recoveryExpiresAt,
    ]
  }

  private let identityKey = "identity.v1"
  private let enrollmentCurrentKey = "enrollment.v1.current"
  private let credentialPrefix = "credential.v1."
}
