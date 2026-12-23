import Foundation

final class SovrelSshCredentialStore {
  private struct IssuedKey {
    let handle: String
    let algorithm: String
    let publicKey: String
    let fingerprint: String
    let privateSeed: String
  }

  private let store: SovrelKeychainStore
  private let credentialKey = "ssh.v1.credential"
  private let handlePattern =
    "^sshkey:v1:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$"
  private let tunnelHandlePattern = "^sshfwd:v1:[A-Za-z0-9_-]{8,96}$"
  private let publicKeyPattern = "^ssh-ed25519 [A-Za-z0-9+/]{68}$"
  private let fingerprintPattern = "^SHA256:[A-Za-z0-9+/]{43}$"

  init(store: SovrelKeychainStore) {
    self.store = store
  }

  func ensure(
    identityDeviceId: String,
    requestedDeviceId: String,
    now: Int64
  ) throws -> [String: Any] {
    guard requestedDeviceId == identityDeviceId else {
      throw sovrelError("device_identity_mismatch")
    }
    if let existing = try store.read(credentialKey) {
      guard
        let keyHandle = existing["keyHandle"] as? String,
        matches(handlePattern, keyHandle)
      else {
        throw sovrelError("ssh_credential_unavailable")
      }
      try validateRecord(
        existing,
        identityDeviceId: identityDeviceId,
        keyHandle: keyHandle
      )
      return try inspectView(existing, identityDeviceId: identityDeviceId)
    }

    let issued = try issueKey(existingHandle: nil)
    var record: [String: Any] = [
      "v": 1,
      "deviceId": identityDeviceId,
      "keyHandle": issued.handle,
      "privateSeed": issued.privateSeed,
      "revision": 1,
      "createdAt": now,
    ]
    defer { record["privateSeed"] = nil }
    try store.write(credentialKey, value: record)
    return view(
      keyHandle: issued.handle,
      deviceId: identityDeviceId,
      issued: issued,
      revision: 1,
      createdAt: now,
      rotatedAt: nil
    )
  }

  func export(identityDeviceId: String, keyHandle: String) throws -> [String: Any] {
    let record = try readRecord(identityDeviceId: identityDeviceId, keyHandle: keyHandle)
    return try inspectView(record, identityDeviceId: identityDeviceId)
  }

  func rotate(
    identityDeviceId: String,
    keyHandle: String,
    now: Int64
  ) throws -> [String: Any] {
    var record = try readRecord(identityDeviceId: identityDeviceId, keyHandle: keyHandle)
    guard
      let revision = (record["revision"] as? NSNumber)?.int64Value,
      let createdAt = (record["createdAt"] as? NSNumber)?.int64Value,
      revision < Int64.max
    else {
      throw sovrelError("ssh_credential_unavailable")
    }
    record["privateSeed"] = nil

    _ = try core([
      "op": "ssh_quiesce_credential",
      "keyHandle": keyHandle,
    ])
    let issued = try issueKey(existingHandle: keyHandle)
    var rotated: [String: Any] = [
      "v": 1,
      "deviceId": identityDeviceId,
      "keyHandle": keyHandle,
      "privateSeed": issued.privateSeed,
      "revision": revision + 1,
      "createdAt": createdAt,
      "rotatedAt": now,
    ]
    defer { rotated["privateSeed"] = nil }
    try store.write(credentialKey, value: rotated)
    return view(
      keyHandle: keyHandle,
      deviceId: identityDeviceId,
      issued: issued,
      revision: revision + 1,
      createdAt: createdAt,
      rotatedAt: now
    )
  }

  func revoke(identityDeviceId: String, keyHandle: String) throws -> [String: Any] {
    try validateHandle(keyHandle)
    let existing = try store.read(credentialKey)
    if let existing {
      try validateRecord(existing, identityDeviceId: identityDeviceId, keyHandle: keyHandle)
    }
    var coreError: Error?
    do {
      _ = try core([
        "op": "ssh_revoke_credential",
        "keyHandle": keyHandle,
      ])
    } catch {
      coreError = error
    }
    if existing != nil {
      do {
        try store.remove(credentialKey)
      } catch {
        throw sovrelError("keystore_unavailable")
      }
    }
    if let coreError {
      throw coreError
    }
    return ["revoked": true]
  }

  func openFixedForward(
    identityDeviceId: String,
    request: [String: Any]
  ) throws -> [String: Any] {
    guard let keyHandle = request["credentialHandle"] as? String else {
      throw sovrelError("invalid_opaque_handle")
    }
    try validateHandle(keyHandle)
    var record = try readRecord(identityDeviceId: identityDeviceId, keyHandle: keyHandle)
    guard let seed = record.removeValue(forKey: "privateSeed") as? String else {
      throw sovrelError("ssh_credential_unavailable")
    }
    guard
      let endpoint = request["endpoint"] as? [String: Any],
      let hostKey = request["hostKey"] as? [String: Any],
      let forward = request["forward"] as? [String: Any],
      let policyVersion = request["policyVersion"] as? String,
      let host = endpoint["host"] as? String,
      let username = endpoint["username"] as? String,
      let algorithm = hostKey["algorithm"] as? String,
      let fingerprint = hostKey["fingerprint"] as? String,
      let mode = forward["mode"] as? String,
      let destinationHost = forward["destinationHost"] as? String
    else {
      throw sovrelError("ssh_policy_invalid")
    }
    let endpointPort = try integerValue(endpoint["port"])
    let destinationPort = try integerValue(forward["destinationPort"])
    let maxConnections = try integerValue(forward["maxConnections"])
    let connectTimeoutMs = try integerValue(request["connectTimeoutMs"])
    var coreRequest: [String: Any] = [
      "op": "ssh_open",
      "handleId": keyHandle,
      "privateSeed": seed,
      "policyVersion": policyVersion,
      "endpoint": [
        "host": host,
        "port": endpointPort,
        "username": username,
      ],
      "hostKey": [
        "algorithm": algorithm,
        "fingerprint": fingerprint,
      ],
      "forward": [
        "mode": mode,
        "destinationHost": destinationHost,
        "destinationPort": destinationPort,
        "maxConnections": maxConnections,
      ],
      "connectTimeoutMs": connectTimeoutMs,
    ]
    defer { coreRequest["privateSeed"] = nil }
    let opened = try core(coreRequest)
    guard
      let tunnelHandle = opened["handleId"] as? String,
      matches(tunnelHandlePattern, tunnelHandle)
    else {
      throw sovrelError("ssh_native_connect_failed")
    }
    return ["handleId": tunnelHandle]
  }

  private func inspectView(
    _ record: [String: Any],
    identityDeviceId: String
  ) throws -> [String: Any] {
    guard
      let keyHandle = record["keyHandle"] as? String,
      let revision = (record["revision"] as? NSNumber)?.int64Value,
      let createdAt = (record["createdAt"] as? NSNumber)?.int64Value,
      let seed = record["privateSeed"] as? String
    else {
      throw sovrelError("ssh_credential_unavailable")
    }
    var inspectRequest: [String: Any] = [
      "op": "ssh_key_inspect",
      "privateSeed": seed,
    ]
    defer { inspectRequest["privateSeed"] = nil }
    let inspected = try core(inspectRequest)
    guard
      let algorithm = inspected["algorithm"] as? String,
      let publicKey = inspected["publicKey"] as? String,
      let fingerprint = inspected["fingerprint"] as? String,
      algorithm == "ssh-ed25519",
      matches(publicKeyPattern, publicKey),
      matches(fingerprintPattern, fingerprint)
    else {
      throw sovrelError("ssh_credential_unavailable")
    }
    return view(
      keyHandle: keyHandle,
      deviceId: identityDeviceId,
      issued: IssuedKey(
        handle: keyHandle,
        algorithm: algorithm,
        publicKey: publicKey,
        fingerprint: fingerprint,
        privateSeed: ""
      ),
      revision: revision,
      createdAt: createdAt,
      rotatedAt: (record["rotatedAt"] as? NSNumber)?.int64Value
    )
  }

  private func readRecord(
    identityDeviceId: String,
    keyHandle: String
  ) throws -> [String: Any] {
    guard let record = try store.read(credentialKey) else {
      throw sovrelError("ssh_credential_unavailable")
    }
    try validateRecord(record, identityDeviceId: identityDeviceId, keyHandle: keyHandle)
    return record
  }

  private func validateRecord(
    _ record: [String: Any],
    identityDeviceId: String,
    keyHandle: String
  ) throws {
    let required: Set<String> = ["v", "deviceId", "keyHandle", "privateSeed", "revision", "createdAt"]
    let allowed = required.union(["rotatedAt"])
    let keys = Set(record.keys)
    guard
      required.isSubset(of: keys),
      keys.isSubset(of: allowed),
      (record["v"] as? NSNumber)?.intValue == 1,
      record["deviceId"] as? String == identityDeviceId,
      record["keyHandle"] as? String == keyHandle,
      matches(handlePattern, keyHandle),
      let seed = record["privateSeed"] as? String,
      !seed.isEmpty,
      let revision = (record["revision"] as? NSNumber)?.int64Value,
      revision > 0,
      let createdAt = (record["createdAt"] as? NSNumber)?.int64Value,
      createdAt > 0
    else {
      throw sovrelError("ssh_credential_unavailable")
    }
    if let rotatedAt = record["rotatedAt"] as? NSNumber, rotatedAt.int64Value < createdAt {
      throw sovrelError("ssh_credential_unavailable")
    }
  }

  private func issueKey(existingHandle: String?) throws -> IssuedKey {
    var request: [String: Any] = ["op": "ssh_key_issue"]
    if let existingHandle {
      request["handleId"] = existingHandle
    }
    var issued = try core(request)
    guard
      let handle = issued["handleId"] as? String,
      let algorithm = issued["algorithm"] as? String,
      let publicKey = issued["publicKey"] as? String,
      let fingerprint = issued["fingerprint"] as? String,
      let seed = issued.removeValue(forKey: "privateSeed") as? String,
      matches(handlePattern, handle),
      algorithm == "ssh-ed25519",
      matches(publicKeyPattern, publicKey),
      matches(fingerprintPattern, fingerprint),
      !seed.isEmpty
    else {
      throw sovrelError("ssh_key_generation_failed")
    }
    return IssuedKey(
      handle: handle,
      algorithm: algorithm,
      publicKey: publicKey,
      fingerprint: fingerprint,
      privateSeed: seed
    )
  }

  private func view(
    keyHandle: String,
    deviceId: String,
    issued: IssuedKey,
    revision: Int64,
    createdAt: Int64,
    rotatedAt: Int64?
  ) -> [String: Any] {
    var output: [String: Any] = [
      "keyHandle": keyHandle,
      "deviceId": deviceId,
      "algorithm": issued.algorithm,
      "publicKey": issued.publicKey,
      "fingerprint": issued.fingerprint,
      "revision": revision,
      "createdAt": createdAt,
    ]
    if let rotatedAt {
      output["rotatedAt"] = rotatedAt
    }
    return output
  }

  private func validateHandle(_ keyHandle: String) throws {
    guard matches(handlePattern, keyHandle) else {
      throw sovrelError("invalid_opaque_handle")
    }
  }

  private func integerValue(_ value: Any?) throws -> Int64 {
    guard let number = value as? NSNumber else {
      throw sovrelError("ssh_policy_invalid")
    }
    let integer = number.int64Value
    guard number.doubleValue.isFinite, number.doubleValue == Double(integer) else {
      throw sovrelError("ssh_policy_invalid")
    }
    return integer
  }

  private func matches(_ pattern: String, _ value: String) -> Bool {
    value.range(of: pattern, options: .regularExpression) != nil
  }

  private func core(_ request: [String: Any]) throws -> [String: Any] {
    try SovrelCoreNative.call(request)
  }
}
