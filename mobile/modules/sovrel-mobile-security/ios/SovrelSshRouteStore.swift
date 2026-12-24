import CryptoKit
import ExpoModulesCore
import Foundation
import Security

final class SovrelSshRouteStore {
  private struct RouteDescriptor: Equatable {
    let host: String
    let port: Int
    let username: String
    let algorithm: String
    let fingerprint: String
    let mobileProtocolPort: Int
  }

  private let store: SovrelKeychainStore
  private let policyVersion = "ssh-direct-policy-v1"
  private let routePrefix = "ssh.v1.route."
  private let seedPrefix = "ssh.v1.seed."
  private let lookupPrefix = "ssh.v1.lookup."
  private let routeIndexKey = "ssh.v1.route.index"
  private let revocationEpochKey = "ssh.v1.revocation.epoch"
  private let revocationJournalKey = "ssh.v1.revocation.journal"
  private let tombstoneRoutePrefix = "ssh.v1.tombstone.route."
  private let tombstoneKeyPrefix = "ssh.v1.tombstone.key."
  private let uuidPattern =
    "[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}"
  private let gatewayPattern =
    "^gw:v1:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$"
  private let devicePattern =
    "^dev:v1:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$"
  private let routeHandlePattern =
    "^sshroute:v1:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$"
  private let keyHandlePattern =
    "^sshkey:v1:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$"
  private let tunnelHandlePattern = "^sshfwd:v1:[A-Za-z0-9_-]{8,96}$"
  private let digestPattern = "^[0-9a-f]{64}$"
  private let hostPattern = "^[A-Za-z0-9][A-Za-z0-9.:-]{0,252}$"
  private let usernamePattern = "^[A-Za-z][A-Za-z0-9._-]{2,63}$"
  private let fingerprintPattern = "^SHA256:[A-Za-z0-9+/]{43}$"
  private let publicKeyPattern = "^ssh-ed25519 [A-Za-z0-9+/]{68}$"
  private let allowedAlgorithms: Set<String> = [
    "ssh-ed25519",
    "ecdsa-sha2-nistp256",
    "ecdsa-sha2-nistp384",
    "rsa-sha2-512",
    "rsa-sha2-256",
  ]
  private let deniedAccounts: Set<String> = [
    "administrator",
    "admin",
    "root",
    "system",
    "guest",
    "defaultaccount",
    "wdagutilityaccount",
  ]

  init(store: SovrelKeychainStore) {
    self.store = store
  }

  func prepare(
    identityDeviceId: String,
    input: [String: Any],
    now: Int64
  ) throws -> [String: Any] {
    let gatewayId = try requireId(input["gatewayId"], pattern: gatewayPattern)
    let deviceId = try requireId(input["deviceId"], pattern: devicePattern)
    guard deviceId == identityDeviceId else {
      throw sovrelError("device_identity_mismatch")
    }
    guard
      let bootstrapDigest = input["bootstrapDigest"] as? String,
      matches(digestPattern, bootstrapDigest)
    else {
      throw sovrelError("ssh_policy_invalid")
    }
    let route = try parseRoute(input["route"], algorithmValue: input["hostKeyAlgorithm"])
    let epoch = try readEpoch()
    let routeId = routeIdFor(route)
    guard let rawRoute = input["route"] as? [String: Any] else {
      throw sovrelError("ssh_policy_invalid")
    }
    for record in try indexRecords() {
      guard
        record["gatewayId"] as? String == gatewayId,
        record["deviceId"] as? String == deviceId,
        record["approvalStatus"] as? String == "pairing",
        record["bootstrapDigest"] as? String != bootstrapDigest,
        let storedRoute = record["route"] as? [String: Any]
      else {
        continue
      }
      if routeMatchesRaw(storedRoute, rawRoute) {
        try revokeRecord(record, reason: "pairing_superseded", now: now)
      }
    }
    let approvalDigest = routeDigestFor(
      gatewayId: gatewayId,
      deviceId: deviceId,
      routeId: routeId,
      revision: 0,
      bootstrapDigest: bootstrapDigest,
      epoch: epoch
    )
    let pendingLookup = try lookupName(
      gatewayId: gatewayId,
      deviceId: deviceId,
      route: route,
      revision: 0,
      bootstrapDigest: bootstrapDigest
    )
    if let existingHandle = try readLookup(pendingLookup) {
      let existing = try requireRecord(existingHandle)
      guard
        existing["gatewayId"] as? String == gatewayId,
        existing["deviceId"] as? String == deviceId,
        existing["bootstrapDigest"] as? String == bootstrapDigest,
        let existingRoute = existing["route"] as? [String: Any],
        sameRoute(existingRoute, route)
      else {
        throw sovrelError("ssh_policy_invalid")
      }
      return try inspectView(existing)
    }

    let routeHandle = "sshroute:v1:\(UUID().uuidString.lowercased())"
    let keyHandle = "sshkey:v1:\(UUID().uuidString.lowercased())"
    var seed = try randomSeed()
    defer { zero(&seed) }
    let publicInfo = try inspectSeed(seed)
    let record: [String: Any] = [
      "v": 1,
      "routeHandle": routeHandle,
      "gatewayId": gatewayId,
      "deviceId": deviceId,
      "bootstrapDigest": bootstrapDigest,
      "routeId": routeId,
      "routeDigest": approvalDigest,
      "revocationEpoch": epoch,
      "approvalStatus": "pairing",
      "approvalRevision": 0,
      "keyHandle": keyHandle,
      "revision": 1,
      "createdAt": now,
      "route": routeJSON(route),
    ]
    do {
      try writeSeed(keyHandle, seed: seed)
      try store.write(routePrefix + routeHandle, value: record)
      try putIndexEntry(record)
      try writeLookup(pendingLookup, routeHandle: routeHandle)
    } catch {
      try? store.remove(seedPrefix + keyHandle)
      try? store.remove(routePrefix + routeHandle)
      try? removeIndexEntry(routeHandle)
      try? store.remove(pendingLookup)
      if error is Exception { throw error }
      throw sovrelError("keystore_unavailable")
    }
    return view(record, publicInfo: publicInfo)
  }

  func authorize(
    identityDeviceId: String,
    input: [String: Any]
  ) throws -> [String: Any] {
    let gatewayId = try requireId(input["gatewayId"], pattern: gatewayPattern)
    let deviceId = try requireId(input["deviceId"], pattern: devicePattern)
    guard deviceId == identityDeviceId else {
      throw sovrelError("device_identity_mismatch")
    }
    let grantRevision = try positiveInteger(input["grantRevision"])
    let route = try parseRoute(input["route"], algorithmValue: input["hostKeyAlgorithm"])
    let epoch = try readEpoch()
    guard
      let handle = try readLookup(
        try lookupName(
          gatewayId: gatewayId,
          deviceId: deviceId,
          route: route,
          revision: grantRevision
        )
      )
    else {
      throw sovrelError("ssh_route_not_approved")
    }
    let record = try requireRecord(handle)
    try validateApprovedRecord(
      record,
      gatewayId: gatewayId,
      deviceId: deviceId,
      route: route,
      grantRevision: grantRevision,
      epoch: epoch
    )
    return try inspectView(record)
  }

  func promoteApproved(
    identityDeviceId: String,
    gatewayId: String,
    deviceId: String,
    bootstrapDigest: String,
    approvedRoutes: [[String: Any]],
    grantRevision: Int64,
    now: Int64
  ) throws {
    guard deviceId == identityDeviceId else {
      throw sovrelError("device_identity_mismatch")
    }
    for raw in approvedRoutes where (raw["kind"] as? String) == "ssh" {
      let pending = try findPendingRecord(
        gatewayId: gatewayId,
        deviceId: deviceId,
        bootstrapDigest: bootstrapDigest,
        rawRoute: raw
      )
      let approved = try matchingRecords(
        gatewayId: gatewayId,
        deviceId: deviceId,
        rawRoute: raw
      )
      let epoch = try readEpoch()
      if let pending,
        (pending["revocationEpoch"] as? NSNumber)?.int64Value != epoch
      {
        throw sovrelError("ssh_session_revoked")
      }
      let source: [String: Any]
      if let pending {
        source = pending
      } else if let existing = approved.first(where: {
        (($0["approvalRevision"] as? NSNumber)?.int64Value == grantRevision) &&
          $0["bootstrapDigest"] as? String == bootstrapDigest
      }) {
        source = existing
      } else {
        throw sovrelError("ssh_key_provisioning_required")
      }
      let route = try routeFromRecord(source)
      guard
        let routeId = source["routeId"] as? String,
        let sourceKeyHandle = (pending?["keyHandle"] as? String) ?? source["keyHandle"] as? String
      else {
        throw sovrelError("ssh_credential_unavailable")
      }
      let expectedDigest = routeDigestFor(
        gatewayId: gatewayId,
        deviceId: deviceId,
        routeId: routeId,
        revision: grantRevision,
        bootstrapDigest: bootstrapDigest,
        epoch: epoch
      )
      let alreadyPromoted = approved.first(where: {
        (($0["approvalRevision"] as? NSNumber)?.int64Value == grantRevision) &&
          $0["bootstrapDigest"] as? String == bootstrapDigest &&
          $0["routeDigest"] as? String == expectedDigest &&
          $0["keyHandle"] as? String == sourceKeyHandle
      })
      if let handle = alreadyPromoted?["routeHandle"] as? String {
        let existingTombstone = try store.read(tombstoneRoutePrefix + handle)
        if existingTombstone != nil {
          throw sovrelError("ssh_session_revoked")
        }
      }
      let deterministicHandle = promotionHandleFor(
        gatewayId: gatewayId,
        deviceId: deviceId,
        routeId: routeId,
        keyHandle: sourceKeyHandle,
        grantRevision: grantRevision,
        bootstrapDigest: bootstrapDigest,
        routeDigest: expectedDigest,
        epoch: epoch
      )
      let targetHandle: String
      if let existingHandle = alreadyPromoted?["routeHandle"] as? String {
        targetHandle = existingHandle
      } else if pending != nil {
        targetHandle = deterministicHandle
      } else {
        throw sovrelError("ssh_key_provisioning_required")
      }
      let targetTombstone = try store.read(tombstoneRoutePrefix + targetHandle)
      if targetTombstone != nil {
        throw sovrelError("ssh_session_revoked")
      }
      let diskTarget = try store.read(routePrefix + targetHandle)
      var target: [String: Any]
      if let alreadyPromoted {
        target = alreadyPromoted
      } else if let diskTarget {
        target = diskTarget
      } else if let pending {
        target = pending
        target["routeHandle"] = targetHandle
        target["approvalStatus"] = "approved"
        target["approvalRevision"] = grantRevision
        target["routeDigest"] = expectedDigest
      } else {
        throw sovrelError("ssh_key_provisioning_required")
      }
      let promotionDigest = promotionDigestFor(
        gatewayId: gatewayId,
        deviceId: deviceId,
        routeId: routeId,
        keyHandle: sourceKeyHandle,
        routeDigest: expectedDigest,
        grantRevision: grantRevision
      )
      target["promotionDigest"] = promotionDigest
      try validatePromotedRecord(
        target,
        gatewayId: gatewayId,
        deviceId: deviceId,
        route: route,
        bootstrapDigest: bootstrapDigest,
        grantRevision: grantRevision,
        routeDigest: expectedDigest,
        epoch: epoch,
        keyHandle: sourceKeyHandle,
        promotionDigest: promotionDigest
      )
      let storedPromotionDigest = diskTarget?["promotionDigest"] as? String
      if diskTarget == nil || storedPromotionDigest != promotionDigest {
        try store.write(routePrefix + targetHandle, value: target)
      }
      try putIndexEntry(target)
      try writeLookup(
        try lookupName(
          gatewayId: gatewayId,
          deviceId: deviceId,
          route: route,
          revision: grantRevision
        ),
        routeHandle: targetHandle
      )
      if let pending, let oldHandle = pending["routeHandle"] as? String {
        try? store.remove(
          try lookupName(
            gatewayId: gatewayId,
            deviceId: deviceId,
            route: route,
            revision: 0,
            bootstrapDigest: pending["bootstrapDigest"] as? String
          )
        )
        try persistTombstone(
          tombstoneRoutePrefix + oldHandle,
          routeTombstone(pending, reason: "approval_promoted", now: now, epoch: epoch)
        )
        try? store.remove(routePrefix + oldHandle)
        try? removeIndexEntry(oldHandle)
      }
      for existing in approved where
        (existing["routeHandle"] as? String) != targetHandle
      {
        try revokeRecord(existing, reason: "approval_superseded", now: now)
      }
      guard
        let verifiedTarget = try store.read(routePrefix + targetHandle),
        verifiedTarget["approvalStatus"] as? String == "approved",
        (verifiedTarget["approvalRevision"] as? NSNumber)?.int64Value == grantRevision,
        verifiedTarget["routeDigest"] as? String == expectedDigest,
        verifiedTarget["promotionDigest"] as? String == promotionDigest
      else {
        throw sovrelError("keystore_unavailable")
      }
    }
  }

  func revokePendingForPairing(
    identityDeviceId: String,
    gatewayId: String,
    deviceId: String,
    bootstrapDigest: String,
    now: Int64
  ) throws {
    guard deviceId == identityDeviceId else {
      throw sovrelError("device_identity_mismatch")
    }
    for record in try indexRecords() where
      (record["gatewayId"] as? String) == gatewayId &&
      (record["deviceId"] as? String) == deviceId &&
      (record["approvalStatus"] as? String) == "pairing" &&
      (record["bootstrapDigest"] as? String) == bootstrapDigest
    {
      try revokeRecord(record, reason: "pairing_not_approved", now: now)
    }
  }

  func export(identityDeviceId: String, routeHandle: String) throws -> [String: Any] {
    let record = try requireRecord(routeHandle)
    guard record["deviceId"] as? String == identityDeviceId else {
      throw sovrelError("device_identity_mismatch")
    }
    return try inspectView(record)
  }

  func rotate(
    identityDeviceId: String,
    routeHandle: String,
    now: Int64
  ) throws -> [String: Any] {
    let record = try requireRecord(routeHandle)
    guard record["deviceId"] as? String == identityDeviceId else {
      throw sovrelError("device_identity_mismatch")
    }
    guard record["approvalStatus"] as? String == "approved" else {
      throw sovrelError("ssh_route_not_approved")
    }
    guard
      let oldKey = record["keyHandle"] as? String,
      let revision = (record["revision"] as? NSNumber)?.int64Value,
      revision < Int64.max
    else {
      throw sovrelError("ssh_credential_unavailable")
    }
    var oldSeed = try readSeed(oldKey)
    zero(&oldSeed)
    let epoch = try readEpoch()
    _ = try core([
      "op": "ssh_quiesce_credential",
      "keyHandle": oldKey,
    ])
    try persistTombstone(
      tombstoneKeyPrefix + oldKey,
      keyTombstone(record, reason: "credential_rotated", now: now, epoch: epoch)
    )
    _ = try? core([
      "op": "ssh_revoke_credential",
      "keyHandle": oldKey,
    ])

    let oldHandle = routeHandle
    let newHandle = "sshroute:v1:\(UUID().uuidString.lowercased())"
    let newKey = "sshkey:v1:\(UUID().uuidString.lowercased())"
    var seed = try randomSeed()
    defer { zero(&seed) }
    let publicInfo = try inspectSeed(seed)
    var updated = record
    updated["routeHandle"] = newHandle
    updated["keyHandle"] = newKey
    updated["revision"] = revision + 1
    updated["rotatedAt"] = now
    do {
      try writeSeed(newKey, seed: seed)
      try store.write(routePrefix + newHandle, value: updated)
      try putIndexEntry(updated)
      try writeLookup(
        try lookupName(
          gatewayId: record["gatewayId"] as? String ?? "",
          deviceId: record["deviceId"] as? String ?? "",
          route: try routeFromRecord(record),
          revision: (record["approvalRevision"] as? NSNumber)?.int64Value ?? 0,
          bootstrapDigest: record["bootstrapDigest"] as? String
        ),
        routeHandle: newHandle
      )
      try persistTombstone(
        tombstoneRoutePrefix + oldHandle,
        routeTombstone(record, reason: "credential_rotated", now: now, epoch: epoch)
      )
      try? store.remove(routePrefix + oldHandle)
      try? removeIndexEntry(oldHandle)
      try? store.remove(seedPrefix + oldKey)
    } catch {
      if error is Exception { throw error }
      throw sovrelError("keystore_unavailable")
    }
    return view(updated, publicInfo: publicInfo)
  }

  func revoke(
    identityDeviceId: String,
    routeHandle: String,
    expectedKeyHandle: String?,
    now: Int64
  ) throws {
    guard matches(routeHandlePattern, routeHandle) else {
      throw sovrelError("invalid_opaque_handle")
    }
    if let expectedKeyHandle, !matches(keyHandlePattern, expectedKeyHandle) {
      throw sovrelError("invalid_opaque_handle")
    }
    let epoch = try readEpoch()
    guard let record = try store.read(routePrefix + routeHandle) else {
      if let expectedKeyHandle {
        let fallback: [String: Any] = [
          "routeHandle": routeHandle,
          "keyHandle": expectedKeyHandle,
          "gatewayId": "",
          "deviceId": identityDeviceId,
        ]
        try persistTombstone(
          tombstoneRoutePrefix + routeHandle,
          routeTombstone(fallback, reason: "revoked", now: now, epoch: epoch)
        )
        try persistTombstone(
          tombstoneKeyPrefix + expectedKeyHandle,
          keyTombstone(fallback, reason: "revoked", now: now, epoch: epoch)
        )
        _ = try? core([
          "op": "ssh_route_revoke",
          "routeHandle": routeHandle,
          "keyHandle": expectedKeyHandle,
        ])
        try? store.remove(seedPrefix + expectedKeyHandle)
      }
      return
    }
    guard record["deviceId"] as? String == identityDeviceId else {
      throw sovrelError("device_identity_mismatch")
    }
    if let expectedKeyHandle, record["keyHandle"] as? String != expectedKeyHandle {
      throw sovrelError("ssh_credential_unavailable")
    }
    try revokeRecord(record, reason: "revoked", now: now)
  }

  func revokeGateway(
    identityDeviceId: String,
    gatewayId: String,
    deviceId: String,
    now: Int64
  ) throws {
    guard deviceId == identityDeviceId else {
      throw sovrelError("device_identity_mismatch")
    }
    for record in try indexRecords() where
      (record["gatewayId"] as? String) == gatewayId &&
      (record["deviceId"] as? String) == deviceId
    {
      try revokeRecord(record, reason: "gateway_removed", now: now)
    }
  }

  func beginDeviceRevocation(identityDeviceId: String, now: Int64) throws -> Int64 {
    let epoch = try advanceEpoch()
    for record in try indexRecords() where
      (record["deviceId"] as? String) == identityDeviceId {
      try revokeRecord(record, reason: "device_revoked", now: now, epoch: epoch)
    }
    return epoch
  }

  func restoreRevocationEpoch(_ epoch: Int64) throws {
    guard try readEpoch() < epoch else { return }
    try store.write(revocationEpochKey, value: ["v": 1, "epoch": epoch])
    guard try readEpoch() == epoch else {
      throw sovrelError("keystore_unavailable")
    }
  }

  func retryPendingRevocations(now: Int64) throws {
    var journal = try readJournal()
    guard var entries = journal["entries"] as? [String: Any] else {
      throw sovrelError("keystore_unavailable")
    }
    var failure: Error?
    for routeHandle in entries.keys.sorted() {
      guard let entry = entries[routeHandle] as? [String: Any] else { continue }
      do {
        try retryJournalEntry(entry, now: now)
        entries.removeValue(forKey: routeHandle)
        journal["entries"] = entries
        try writeJournal(journal)
      } catch {
        if failure == nil { failure = error }
      }
    }
    if failure != nil {
      throw sovrelError("keystore_unavailable")
    }
  }

  private func retryJournalEntry(_ entry: [String: Any], now: Int64) throws {
    guard
      let routeHandle = entry["routeHandle"] as? String,
      let keyHandle = entry["keyHandle"] as? String
    else {
      throw sovrelError("keystore_unavailable")
    }
    let revokedAt = (entry["revokedAt"] as? NSNumber)?.int64Value ?? now
    try persistTombstone(
      tombstoneRoutePrefix + routeHandle,
      [
        "v": 1,
        "kind": "route",
        "handle": routeHandle,
        "gatewayId": entry["gatewayId"] as? String ?? "",
        "deviceId": entry["deviceId"] as? String ?? "",
        "reason": entry["reason"] as? String ?? "revoked",
        "revokedAt": revokedAt,
      ]
    )
    try persistTombstone(
      tombstoneKeyPrefix + keyHandle,
      [
        "v": 1,
        "kind": "key",
        "handle": keyHandle,
        "routeHandle": routeHandle,
        "gatewayId": entry["gatewayId"] as? String ?? "",
        "deviceId": entry["deviceId"] as? String ?? "",
        "reason": entry["reason"] as? String ?? "revoked",
        "revokedAt": revokedAt,
      ]
    )
    _ = try core([
      "op": "ssh_route_revoke",
      "routeHandle": routeHandle,
      "keyHandle": keyHandle,
    ])
    for case let name as String in entry["names"] as? [Any] ?? [] {
      try store.remove(name)
    }
    try removeIndexEntry(routeHandle)
  }

  func openFixedForward(
    identityDeviceId: String,
    input: [String: Any]
  ) throws -> [String: Any] {
    guard input["policyVersion"] as? String == policyVersion else {
      throw sovrelError("ssh_policy_invalid")
    }
    guard
      let routeHandle = input["routeHandle"] as? String,
      let keyHandle = input["credentialHandle"] as? String,
      let purpose = input["purpose"] as? String
    else {
      throw sovrelError("invalid_opaque_handle")
    }
    let grantRevision = try nonNegativeInteger(input["grantRevision"])
    let record = try requireRecord(routeHandle)
    guard
      let routeId = record["routeId"] as? String,
      let routeDigest = record["routeDigest"] as? String
    else {
      throw sovrelError("ssh_credential_unavailable")
    }
    let epoch = try readEpoch()
    guard record["deviceId"] as? String == identityDeviceId else {
      throw sovrelError("device_identity_mismatch")
    }
    guard record["keyHandle"] as? String == keyHandle else {
      throw sovrelError("ssh_policy_invalid")
    }
    guard
      let status = record["approvalStatus"] as? String,
      let approvalRevision = (record["approvalRevision"] as? NSNumber)?.int64Value,
      record["routeId"] as? String == routeId,
      record["routeDigest"] as? String == routeDigest,
      (record["revocationEpoch"] as? NSNumber)?.int64Value == epoch,
      ((purpose == "pairing" && status == "pairing") ||
        (purpose == "gateway" && status == "approved")),
      approvalRevision == grantRevision
    else {
      throw sovrelError("ssh_route_not_approved")
    }
    try requireMatchingRequest(record, input: input)

    let rustPurpose = status == "pairing" ? "pairing" : "approved"
    guard
      let gatewayId = record["gatewayId"] as? String,
      let deviceId = record["deviceId"] as? String,
      let route = record["route"] as? [String: Any]
    else {
      throw sovrelError("ssh_credential_unavailable")
    }
    _ = try core([
      "op": "ssh_route_install",
      "routeHandle": routeHandle,
      "gatewayId": gatewayId,
      "deviceId": deviceId,
      "credentialHandle": keyHandle,
      "routeId": routeId,
      "routeDigest": routeDigest,
      "purpose": rustPurpose,
      "grantRevision": grantRevision,
      "revocationEpoch": epoch,
      "route": route,
    ])
    var seed = try readSeed(keyHandle)
    defer { zero(&seed) }
    let opened = try SovrelCoreNative.sshOpen(
      request: [
        "policyVersion": policyVersion,
        "routeHandle": routeHandle,
        "handleId": keyHandle,
        "routeId": routeId,
        "routeDigest": routeDigest,
        "purpose": rustPurpose,
        "grantRevision": grantRevision,
        "revocationEpoch": epoch,
        "connectTimeoutMs": 15_000,
      ],
      seed: seed
    )
    guard
      let tunnel = opened["handleId"] as? String,
      matches(tunnelHandlePattern, tunnel)
    else {
      throw sovrelError("ssh_native_connect_failed")
    }
    return ["handleId": tunnel]
  }

  private func revokeRecord(
    _ record: [String: Any],
    reason: String,
    now: Int64,
    epoch: Int64? = nil
  ) throws {
    guard
      let routeHandle = record["routeHandle"] as? String,
      let keyHandle = record["keyHandle"] as? String,
      let gatewayId = record["gatewayId"] as? String,
      let deviceId = record["deviceId"] as? String,
      let routeValue = record["route"] as? [String: Any],
      let route = try? decodeRoute(routeValue)
    else {
      throw sovrelError("ssh_credential_unavailable")
    }
    let revocationEpoch: Int64
    if let epoch {
      revocationEpoch = epoch
    } else {
      revocationEpoch = try readEpoch()
    }
    let pendingLookup = try lookupName(
      gatewayId: gatewayId,
      deviceId: deviceId,
      route: route,
      revision: 0,
      bootstrapDigest: record["bootstrapDigest"] as? String
    )
    let approvedLookup = try lookupName(
      gatewayId: gatewayId,
      deviceId: deviceId,
      route: route,
      revision: (record["approvalRevision"] as? NSNumber)?.int64Value ?? 0,
      bootstrapDigest: record["bootstrapDigest"] as? String
    )
    let lookupCandidates = pendingLookup == approvedLookup
      ? [pendingLookup]
      : [pendingLookup, approvedLookup]
    var names = [
      seedPrefix + keyHandle,
      routePrefix + routeHandle,
    ]
    for name in lookupCandidates {
      let existing = try readLookup(name)
      if existing == routeHandle {
        names.append(name)
      }
    }
    try addJournalEntry(
      routeHandle,
      entry: [
        "routeHandle": routeHandle,
        "keyHandle": keyHandle,
        "gatewayId": gatewayId,
        "deviceId": deviceId,
        "reason": reason,
        "revokedAt": now,
        "revocationEpoch": revocationEpoch,
        "names": names,
      ]
    )
    try persistTombstone(
      tombstoneRoutePrefix + routeHandle,
      routeTombstone(record, reason: reason, now: now, epoch: revocationEpoch)
    )
    try persistTombstone(
      tombstoneKeyPrefix + keyHandle,
      keyTombstone(record, reason: reason, now: now, epoch: revocationEpoch)
    )
    var coreFailure: Error?
    do {
      _ = try core([
        "op": "ssh_route_revoke",
        "routeHandle": routeHandle,
        "keyHandle": keyHandle,
      ])
    } catch {
      coreFailure = error
    }
    var storeFailure: Error?
    for name in names {
      do {
        try store.remove(name)
      } catch {
        if storeFailure == nil { storeFailure = error }
      }
    }
    do {
      try removeIndexEntry(routeHandle)
    } catch {
      if storeFailure == nil { storeFailure = error }
    }
    if storeFailure != nil { throw sovrelError("keystore_unavailable") }
    if let coreFailure { throw coreFailure }
    try removeJournalEntry(routeHandle)
  }

  private func persistTombstone(_ name: String, _ value: [String: Any]) throws {
    do {
      try store.write(name, value: value)
      guard
        let verified = try store.read(name),
        (verified["v"] as? NSNumber)?.intValue == 1
      else {
        throw sovrelError("keystore_unavailable")
      }
    } catch {
      throw sovrelError("keystore_unavailable")
    }
  }

  private func requireMatchingRequest(
    _ record: [String: Any],
    input: [String: Any]
  ) throws {
    guard
      let endpoint = input["endpoint"] as? [String: Any],
      let hostKey = input["hostKey"] as? [String: Any],
      let forward = input["forward"] as? [String: Any],
      let route = record["route"] as? [String: Any],
      let host = route["host"] as? String,
      let username = route["username"] as? String,
      let algorithm = route["hostKeyAlgorithm"] as? String,
      let fingerprint = route["hostKeyFingerprint"] as? String
    else {
      throw sovrelError("ssh_policy_invalid")
    }
    let port = try integer(route["port"])
    let mobilePort = try integer(route["mobileProtocolPort"])
    guard
      endpoint["host"] as? String == host,
      (try? integer(endpoint["port"])) == port,
      endpoint["username"] as? String == username,
      hostKey["algorithm"] as? String == algorithm,
      hostKey["fingerprint"] as? String == fingerprint
    else {
      throw sovrelError("ssh_policy_invalid")
    }
    let maxConnections = try integer(forward["maxConnections"])
    guard
      forward["mode"] as? String == "direct-tcpip-fixed",
      forward["destinationHost"] as? String == "127.0.0.1",
      (try? integer(forward["destinationPort"])) == mobilePort,
      (1...4).contains(maxConnections)
    else {
      throw sovrelError("ssh_forward_rejected")
    }
    guard try integer(input["connectTimeoutMs"]) == 15_000 else {
      throw sovrelError("ssh_policy_invalid")
    }
  }

  private func requireRecord(_ routeHandle: String) throws -> [String: Any] {
    guard matches(routeHandlePattern, routeHandle) else {
      throw sovrelError("invalid_opaque_handle")
    }
    guard try store.read(tombstoneRoutePrefix + routeHandle) == nil else {
      throw sovrelError("ssh_credential_unavailable")
    }
    guard let record = try store.read(routePrefix + routeHandle) else {
      throw sovrelError("ssh_credential_unavailable")
    }
    guard
      (record["v"] as? NSNumber)?.intValue == 1,
      record["routeHandle"] as? String == routeHandle,
      (record["revocationEpoch"] as? NSNumber)?.int64Value == (try readEpoch()),
      let keyHandle = record["keyHandle"] as? String,
      matches(keyHandlePattern, keyHandle),
      try store.read(tombstoneKeyPrefix + keyHandle) == nil
    else {
      throw sovrelError("ssh_credential_unavailable")
    }
    return record
  }

  private func inspectView(_ record: [String: Any]) throws -> [String: Any] {
    guard let keyHandle = record["keyHandle"] as? String else {
      throw sovrelError("ssh_credential_unavailable")
    }
    var seed = try readSeed(keyHandle)
    defer { zero(&seed) }
    return view(record, publicInfo: try inspectSeed(seed))
  }

  private func inspectSeed(_ seed: [UInt8]) throws -> [String: Any] {
    let publicInfo = try SovrelCoreNative.sshInspect(seed: seed)
    guard
      publicInfo["algorithm"] as? String == "ssh-ed25519",
      let publicKey = publicInfo["publicKey"] as? String,
      matches(publicKeyPattern, publicKey),
      let fingerprint = publicInfo["fingerprint"] as? String,
      matches(fingerprintPattern, fingerprint)
    else {
      throw sovrelError("ssh_credential_unavailable")
    }
    return publicInfo
  }

  private func view(_ record: [String: Any], publicInfo: [String: Any]) -> [String: Any] {
    let route = record["route"] as? [String: Any] ?? [:]
    let routeView: [String: Any] = [
      "kind": "ssh",
      "host": route["host"] as? String ?? "",
      "port": route["port"] as? NSNumber ?? 0,
      "username": route["username"] as? String ?? "",
      "hostKeyFingerprint": route["hostKeyFingerprint"] as? String ?? "",
      "mobileProtocolPort": route["mobileProtocolPort"] as? NSNumber ?? 0,
    ]
    var output: [String: Any] = [
      "routeHandle": record["routeHandle"] as? String ?? "",
      "keyHandle": record["keyHandle"] as? String ?? "",
      "gatewayId": record["gatewayId"] as? String ?? "",
      "deviceId": record["deviceId"] as? String ?? "",
      "routeId": record["routeId"] as? String ?? "",
      "routeDigest": record["routeDigest"] as? String ?? "",
      "hostKeyAlgorithm": route["hostKeyAlgorithm"] as? String ?? "",
      "route": routeView,
      "algorithm": publicInfo["algorithm"] as? String ?? "",
      "publicKey": publicInfo["publicKey"] as? String ?? "",
      "fingerprint": publicInfo["fingerprint"] as? String ?? "",
      "revision": record["revision"] as? NSNumber ?? 0,
      "approvalRevision": record["approvalRevision"] as? NSNumber ?? 0,
      "createdAt": record["createdAt"] as? NSNumber ?? 0,
    ]
    if let rotatedAt = record["rotatedAt"] as? NSNumber {
      output["rotatedAt"] = rotatedAt
    }
    return output
  }

  private func validateApprovedRecord(
    _ record: [String: Any],
    gatewayId: String,
    deviceId: String,
    route: RouteDescriptor,
    grantRevision: Int64,
    epoch: Int64
  ) throws {
    guard
      let routeId = record["routeId"] as? String,
      let bootstrapDigest = record["bootstrapDigest"] as? String
    else {
      throw sovrelError("ssh_policy_invalid")
    }
    let expectedDigest = routeDigestFor(
      gatewayId: gatewayId,
      deviceId: deviceId,
      routeId: routeId,
      revision: grantRevision,
      bootstrapDigest: bootstrapDigest,
      epoch: epoch
    )
    guard
      record["gatewayId"] as? String == gatewayId,
      record["deviceId"] as? String == deviceId,
      record["approvalStatus"] as? String == "approved",
      (record["approvalRevision"] as? NSNumber)?.int64Value == grantRevision,
      (record["revocationEpoch"] as? NSNumber)?.int64Value == epoch,
      record["routeDigest"] as? String == expectedDigest,
      let storedRoute = record["route"] as? [String: Any],
      sameRoute(storedRoute, route)
    else {
      throw sovrelError("ssh_policy_invalid")
    }
  }

  private func findPendingRecord(
    gatewayId: String,
    deviceId: String,
    bootstrapDigest: String,
    rawRoute: [String: Any]
  ) throws -> [String: Any]? {
    let matches = try indexRecords().filter { record in
      guard
        record["gatewayId"] as? String == gatewayId,
        record["deviceId"] as? String == deviceId,
        record["approvalStatus"] as? String == "pairing",
        record["bootstrapDigest"] as? String == bootstrapDigest,
        let storedRoute = record["route"] as? [String: Any]
      else {
        return false
      }
      return routeMatchesRaw(storedRoute, rawRoute)
    }
    guard matches.count <= 1 else {
      throw sovrelError("ssh_policy_invalid")
    }
    return matches.first
  }

  private func matchingRecords(
    gatewayId: String,
    deviceId: String,
    rawRoute: [String: Any]
  ) throws -> [[String: Any]] {
    try indexRecords().filter { record in
      guard
        record["gatewayId"] as? String == gatewayId,
        record["deviceId"] as? String == deviceId,
        record["approvalStatus"] as? String == "approved",
        let storedRoute = record["route"] as? [String: Any]
      else {
        return false
      }
      return routeMatchesRaw(storedRoute, rawRoute)
    }
  }

  private func parseRoute(_ value: Any?, algorithmValue: Any?) throws -> RouteDescriptor {
    guard let route = value as? [String: Any] else {
      throw sovrelError("ssh_policy_invalid")
    }
    guard let algorithm =
      (algorithmValue as? String) ??
      (route["hostKeyAlgorithm"] as? String)
    else {
      throw sovrelError("ssh_policy_invalid")
    }
    guard
      let host = route["host"] as? String,
      let portValue = route["port"],
      let username = route["username"] as? String,
      let fingerprint = route["hostKeyFingerprint"] as? String,
      let mobileValue = route["mobileProtocolPort"]
    else {
      throw sovrelError("ssh_policy_invalid")
    }
    let port = Int(try integer(portValue))
    let mobilePort = Int(try integer(mobileValue))
    guard
      matches(hostPattern, host),
      !host.contains(".."),
      host != "localhost",
      !host.hasSuffix(".localhost"),
      !host.hasPrefix("127."),
      host != "::1",
      host != "::",
      host != "0.0.0.0",
      !host.hasPrefix("169.254."),
      !host.hasPrefix("fe80:"),
      !host.hasPrefix("ff"),
      (1...65_535).contains(port),
      port != 8_060,
      matches(usernamePattern, username),
      username.hasPrefix("sovrel-mobile-"),
      !deniedAccounts.contains(username.lowercased()),
      allowedAlgorithms.contains(algorithm),
      matches(fingerprintPattern, fingerprint),
      (1_024...65_535).contains(mobilePort),
      mobilePort != 8_060,
      mobilePort != port
    else {
      throw sovrelError("ssh_policy_invalid")
    }
    return RouteDescriptor(
      host: host,
      port: port,
      username: username,
      algorithm: algorithm,
      fingerprint: fingerprint,
      mobileProtocolPort: mobilePort
    )
  }

  private func decodeRoute(_ route: [String: Any]) throws -> RouteDescriptor {
    guard
      let host = route["host"] as? String,
      let username = route["username"] as? String,
      let algorithm = route["hostKeyAlgorithm"] as? String,
      let fingerprint = route["hostKeyFingerprint"] as? String
    else {
      throw sovrelError("ssh_credential_unavailable")
    }
    return RouteDescriptor(
      host: host,
      port: Int(try integer(route["port"])),
      username: username,
      algorithm: algorithm,
      fingerprint: fingerprint,
      mobileProtocolPort: Int(try integer(route["mobileProtocolPort"]))
    )
  }

  private func routeFromRecord(_ record: [String: Any]) throws -> RouteDescriptor {
    guard let route = record["route"] as? [String: Any] else {
      throw sovrelError("ssh_credential_unavailable")
    }
    return try decodeRoute(route)
  }

  private func routeJSON(_ route: RouteDescriptor) -> [String: Any] {
    [
      "host": route.host,
      "port": route.port,
      "username": route.username,
      "hostKeyAlgorithm": route.algorithm,
      "hostKeyFingerprint": route.fingerprint,
      "mobileProtocolPort": route.mobileProtocolPort,
    ]
  }

  private func sameRoute(_ stored: [String: Any], _ route: RouteDescriptor) -> Bool {
    stored["host"] as? String == route.host &&
      (stored["port"] as? NSNumber)?.intValue == route.port &&
      stored["username"] as? String == route.username &&
      stored["hostKeyAlgorithm"] as? String == route.algorithm &&
      stored["hostKeyFingerprint"] as? String == route.fingerprint &&
      (stored["mobileProtocolPort"] as? NSNumber)?.intValue == route.mobileProtocolPort
  }

  private func routeMatchesRaw(_ stored: [String: Any], _ raw: [String: Any]) -> Bool {
    guard
      let port = try? integer(raw["port"]),
      let mobilePort = try? integer(raw["mobileProtocolPort"])
    else {
      return false
    }
    return stored["host"] as? String == raw["host"] as? String &&
      (stored["port"] as? NSNumber)?.intValue == Int(port) &&
      stored["username"] as? String == raw["username"] as? String &&
      stored["hostKeyFingerprint"] as? String == raw["hostKeyFingerprint"] as? String &&
      (stored["mobileProtocolPort"] as? NSNumber)?.intValue == Int(mobilePort)
  }

  private func readSeed(_ keyHandle: String) throws -> [UInt8] {
    guard matches(keyHandlePattern, keyHandle) else {
      throw sovrelError("invalid_opaque_handle")
    }
    guard try store.read(tombstoneKeyPrefix + keyHandle) == nil else {
      throw sovrelError("ssh_credential_unavailable")
    }
    guard var data = try store.readData(seedPrefix + keyHandle) else {
      throw sovrelError("ssh_credential_unavailable")
    }
    defer { data.resetBytes(in: 0..<data.count) }
    return [UInt8](data)
  }

  private func writeSeed(_ keyHandle: String, seed: [UInt8]) throws {
    var data = Data(seed)
    defer { data.resetBytes(in: 0..<data.count) }
    try store.writeData(seedPrefix + keyHandle, value: data)
  }

  private func randomSeed() throws -> [UInt8] {
    var seed = [UInt8](repeating: 0, count: 32)
    let status = seed.withUnsafeMutableBytes {
      SecRandomCopyBytes(kSecRandomDefault, 32, $0.baseAddress!)
    }
    guard status == errSecSuccess, seed.contains(where: { $0 != 0 }) else {
      throw sovrelError("identity_unavailable")
    }
    return seed
  }

  private func lookupName(
    gatewayId: String,
    deviceId: String,
    route: RouteDescriptor,
    revision: Int64,
    bootstrapDigest: String? = nil
  ) throws -> String {
    var fields = [
      gatewayId,
      deviceId,
      route.host,
      String(route.port),
      route.username,
      route.algorithm,
      route.fingerprint,
      String(route.mobileProtocolPort),
      String(revision),
    ]
    if revision == 0 {
      guard
        let digest = bootstrapDigest,
        matches(digestPattern, digest)
      else {
        throw sovrelError("ssh_policy_invalid")
      }
      fields.append("pending-v1")
      fields.append(digest)
    }
    return lookupPrefix + sha256Hex(fields.joined(separator: "\u{0}"))
  }

  private func sha256Hex(_ value: String) -> String {
    SHA256.hash(data: Data(value.utf8)).map { String(format: "%02x", $0) }.joined()
  }

  private func routeIdFor(_ route: RouteDescriptor) -> String {
    sha256Hex(
      [
        "ssh-route-v1",
        route.host,
        String(route.port),
        route.username,
        route.algorithm,
        route.fingerprint,
        String(route.mobileProtocolPort),
      ].joined(separator: "\u{0}")
    )
  }

  private func routeDigestFor(
    gatewayId: String,
    deviceId: String,
    routeId: String,
    revision: Int64,
    bootstrapDigest: String,
    epoch: Int64
  ) -> String {
    sha256Hex(
      [
        "ssh-approval-v1",
        gatewayId,
        deviceId,
        routeId,
        String(revision),
        bootstrapDigest,
        String(epoch),
      ].joined(separator: "\u{0}")
    )
  }

  private func promotionDigestFor(
    gatewayId: String,
    deviceId: String,
    routeId: String,
    keyHandle: String,
    routeDigest: String,
    grantRevision: Int64
  ) -> String {
    sha256Hex(
      [
        "ssh-route-promotion-v1",
        gatewayId,
        deviceId,
        routeId,
        keyHandle,
        routeDigest,
        String(grantRevision),
      ].joined(separator: "\u{0}")
    )
  }

  private func promotionHandleFor(
    gatewayId: String,
    deviceId: String,
    routeId: String,
    keyHandle: String,
    grantRevision: Int64,
    bootstrapDigest: String,
    routeDigest: String,
    epoch: Int64
  ) -> String {
    let joined = [
      "ssh-route-promotion-handle-v1",
      gatewayId,
      deviceId,
      routeId,
      keyHandle,
      String(grantRevision),
      bootstrapDigest,
      routeDigest,
      String(epoch),
    ].joined(separator: "\u{0}")
    var bytes = Array(SHA256.hash(data: Data(joined.utf8)).prefix(16))
    bytes[6] = (bytes[6] & 0x0f) | 0x40
    bytes[8] = (bytes[8] & 0x3f) | 0x80
    let hex = bytes.map { String(format: "%02x", $0) }.joined()
    return "sshroute:v1:\(hex.prefix(8))-\(hex.dropFirst(8).prefix(4))-\(hex.dropFirst(12).prefix(4))-\(hex.dropFirst(16).prefix(4))-\(hex.dropFirst(20))"
  }

  private func validatePromotedRecord(
    _ record: [String: Any],
    gatewayId: String,
    deviceId: String,
    route: RouteDescriptor,
    bootstrapDigest: String,
    grantRevision: Int64,
    routeDigest: String,
    epoch: Int64,
    keyHandle: String,
    promotionDigest: String
  ) throws {
    guard
      let routeHandle = record["routeHandle"] as? String,
      matches(routeHandlePattern, routeHandle),
      (record["v"] as? NSNumber)?.intValue == 1,
      record["gatewayId"] as? String == gatewayId,
      record["deviceId"] as? String == deviceId,
      record["bootstrapDigest"] as? String == bootstrapDigest,
      record["keyHandle"] as? String == keyHandle,
      record["approvalStatus"] as? String == "approved",
      (record["approvalRevision"] as? NSNumber)?.int64Value == grantRevision,
      record["routeDigest"] as? String == routeDigest,
      record["promotionDigest"] as? String == promotionDigest,
      (record["revocationEpoch"] as? NSNumber)?.int64Value == epoch,
      let storedRoute = record["route"] as? [String: Any],
      sameRoute(storedRoute, route)
    else {
      throw sovrelError("ssh_key_provisioning_conflict")
    }
    guard try store.read(tombstoneRoutePrefix + routeHandle) == nil else {
      throw sovrelError("ssh_key_provisioning_conflict")
    }
    guard try store.read(tombstoneKeyPrefix + keyHandle) == nil else {
      throw sovrelError("ssh_key_provisioning_conflict")
    }
  }

  private func readEpoch() throws -> Int64 {
    guard let record = try store.read(revocationEpochKey) else { return 0 }
    guard
      (record["v"] as? NSNumber)?.intValue == 1,
      let epoch = (record["epoch"] as? NSNumber)?.int64Value,
      epoch >= 0
    else {
      throw sovrelError("keystore_unavailable")
    }
    return epoch
  }

  private func advanceEpoch() throws -> Int64 {
    let current = try readEpoch()
    guard current < Int64.max else {
      throw sovrelError("keystore_unavailable")
    }
    let next = current + 1
    try store.write(revocationEpochKey, value: ["v": 1, "epoch": next])
    guard try readEpoch() == next else {
      throw sovrelError("keystore_unavailable")
    }
    return next
  }

  private func readLookup(_ name: String) throws -> String? {
    guard let record = try store.read(name) else { return nil }
    guard let handle = record["routeHandle"] as? String, !handle.isEmpty else {
      throw sovrelError("keystore_unavailable")
    }
    return handle
  }

  private func writeLookup(_ name: String, routeHandle: String) throws {
    try store.write(name, value: ["v": 1, "routeHandle": routeHandle])
  }

  private func readIndex() throws -> [String: Any] {
    guard let index = try store.read(routeIndexKey) else {
      return ["v": 1, "routes": [String: Any]()]
    }
    guard
      (index["v"] as? NSNumber)?.intValue == 1,
      index["routes"] is [String: Any]
    else {
      throw sovrelError("keystore_unavailable")
    }
    return index
  }

  private func putIndexEntry(_ record: [String: Any]) throws {
    var index = try readIndex()
    guard
      let routeHandle = record["routeHandle"] as? String,
      let gatewayId = record["gatewayId"] as? String,
      let deviceId = record["deviceId"] as? String,
      let keyHandle = record["keyHandle"] as? String,
      let approvalStatus = record["approvalStatus"] as? String,
      let bootstrapDigest = record["bootstrapDigest"] as? String
    else {
      throw sovrelError("ssh_credential_unavailable")
    }
    var routes = index["routes"] as? [String: Any] ?? [:]
    routes[routeHandle] = [
      "gatewayId": gatewayId,
      "deviceId": deviceId,
      "keyHandle": keyHandle,
      "approvalStatus": approvalStatus,
      "bootstrapDigest": bootstrapDigest,
    ]
    index["routes"] = routes
    try store.write(routeIndexKey, value: index)
  }

  private func removeIndexEntry(_ routeHandle: String) throws {
    var index = try readIndex()
    var routes = index["routes"] as? [String: Any] ?? [:]
    if routes.removeValue(forKey: routeHandle) == nil { return }
    index["routes"] = routes
    try store.write(routeIndexKey, value: index)
  }

  private func readJournal() throws -> [String: Any] {
    guard let journal = try store.read(revocationJournalKey) else {
      return ["v": 1, "entries": [String: Any]()]
    }
    guard
      (journal["v"] as? NSNumber)?.intValue == 1,
      journal["entries"] is [String: Any]
    else {
      throw sovrelError("keystore_unavailable")
    }
    return journal
  }

  private func writeJournal(_ journal: [String: Any]) throws {
    try store.write(revocationJournalKey, value: journal)
  }

  private func addJournalEntry(_ routeHandle: String, entry: [String: Any]) throws {
    var journal = try readJournal()
    var entries = journal["entries"] as? [String: Any] ?? [:]
    entries[routeHandle] = entry
    journal["entries"] = entries
    try writeJournal(journal)
  }

  private func removeJournalEntry(_ routeHandle: String) throws {
    var journal = try readJournal()
    var entries = journal["entries"] as? [String: Any] ?? [:]
    if entries.removeValue(forKey: routeHandle) == nil { return }
    journal["entries"] = entries
    try writeJournal(journal)
  }

  private func indexRecords() throws -> [[String: Any]] {
    let index = try readIndex()
    let routes = index["routes"] as? [String: Any] ?? [:]
    return try routes.keys.sorted().compactMap { handle in
      try store.read(routePrefix + handle)
    }
  }

  private func routeTombstone(
    _ record: [String: Any],
    reason: String,
    now: Int64,
    epoch: Int64
  ) -> [String: Any] {
    [
      "v": 1,
      "kind": "route",
      "handle": record["routeHandle"] as? String ?? "",
      "gatewayId": record["gatewayId"] as? String ?? "",
      "deviceId": record["deviceId"] as? String ?? "",
      "reason": reason,
      "revocationEpoch": epoch,
      "revokedAt": now,
    ]
  }

  private func keyTombstone(
    _ record: [String: Any],
    reason: String,
    now: Int64,
    epoch: Int64
  ) -> [String: Any] {
    [
      "v": 1,
      "kind": "key",
      "handle": record["keyHandle"] as? String ?? "",
      "routeHandle": record["routeHandle"] as? String ?? "",
      "gatewayId": record["gatewayId"] as? String ?? "",
      "deviceId": record["deviceId"] as? String ?? "",
      "reason": reason,
      "revocationEpoch": epoch,
      "revokedAt": now,
    ]
  }

  private func requireId(_ value: Any?, pattern: String) throws -> String {
    guard let value = value as? String, matches(pattern, value) else {
      throw sovrelError("ssh_policy_invalid")
    }
    return value
  }

  private func integer(_ value: Any?) throws -> Int64 {
    guard let number = value as? NSNumber, number.doubleValue.isFinite else {
      throw sovrelError("ssh_policy_invalid")
    }
    let integer = number.int64Value
    guard number.doubleValue == Double(integer) else {
      throw sovrelError("ssh_policy_invalid")
    }
    return integer
  }

  private func positiveInteger(_ value: Any?) throws -> Int64 {
    let result = try integer(value)
    guard result > 0 else { throw sovrelError("ssh_policy_invalid") }
    return result
  }

  private func nonNegativeInteger(_ value: Any?) throws -> Int64 {
    let result = try integer(value)
    guard result >= 0 else { throw sovrelError("ssh_policy_invalid") }
    return result
  }

  private func matches(_ pattern: String, _ value: String) -> Bool {
    value.range(of: pattern, options: .regularExpression) != nil
  }

  private func zero(_ bytes: inout [UInt8]) {
    for index in bytes.indices { bytes[index] = 0 }
  }

  private func core(_ request: [String: Any]) throws -> [String: Any] {
    try SovrelCoreNative.call(request)
  }
}
