import Foundation

enum SovrelPairingPromotion {
  private static let enrollmentPrefix = "enrollment.v1."
  private static let enrollmentCurrentKey = "enrollment.v1.current"
  private static let journalKey = "pairing.v1.promotion.journal"

  static func recoverPending(store: SovrelKeychainStore, now: Int64) throws {
    var journal = try readJournal(store: store)
    guard var entries = journal["entries"] as? [String: Any] else {
      throw sovrelError("keystore_unavailable")
    }
    var failure: Error?
    for requestId in entries.keys.sorted() {
      guard let entry = entries[requestId] as? [String: Any] else { continue }
      do {
        try resume(store: store, requestId: requestId, entry: entry, now: now)
        entries.removeValue(forKey: requestId)
        journal["entries"] = entries
        try writeJournal(store: store, journal: journal)
      } catch {
        if failure == nil { failure = error }
      }
    }
    if let failure { throw failure }
  }

  static func apply(
    store: SovrelKeychainStore,
    requestId: String,
    decision: [String: Any],
    signature: String,
    now: Int64
  ) throws -> [String: Any] {
    guard var record = try store.read(enrollmentPrefix + requestId) else {
      throw sovrelError("enrollment_rejected")
    }
    guard
      decision["requestId"] as? String == requestId,
      decision["gatewayId"] as? String == record["gatewayId"] as? String,
      decision["bootstrapDigest"] as? String == record["bootstrapDigest"] as? String,
      decision["deviceId"] as? String == record["deviceId"] as? String,
      (decision["deviceKeyEpoch"] as? NSNumber)?.int64Value ==
        (record["deviceKeyEpoch"] as? NSNumber)?.int64Value
    else {
      throw sovrelError("enrollment_rejected")
    }
    var journal = try readJournal(store: store)
    guard var entries = journal["entries"] as? [String: Any] else {
      throw sovrelError("keystore_unavailable")
    }
    let existing = entries[requestId] as? [String: Any]
    let verified = try verifyDecision(
      store: store,
      record: record,
      requestId: requestId,
      decision: decision,
      signature: signature,
      now: int64(existing?["verifiedAt"]) ?? now
    )
    guard
      let decisionDigest = verified["decisionDigest"] as? String,
      let status = verified["status"] as? String
    else {
      throw sovrelError("enrollment_rejected")
    }
    if let existing {
      guard
        existing["decisionDigest"] as? String == decisionDigest,
        existing["signature"] as? String == signature,
        existing["status"] as? String == status
      else {
        throw sovrelError("enrollment_rejected")
      }
      try resume(store: store, requestId: requestId, entry: existing, now: now)
      entries.removeValue(forKey: requestId)
      journal["entries"] = entries
      try writeJournal(store: store, journal: journal)
      return ["requestId": requestId, "status": status]
    }
    if verified["idempotent"] as? Bool == true {
      guard record["lastDecisionDigest"] as? String == decisionDigest else {
        throw sovrelError("enrollment_rejected")
      }
      return ["requestId": requestId, "status": record["status"] as? String ?? status]
    }
    let entry: [String: Any] = [
      "requestId": requestId,
      "decisionDigest": decisionDigest,
      "status": status,
      "stage": "prepared",
      "verifiedAt": now,
      "decision": decision,
      "signature": signature,
    ]
    entries[requestId] = entry
    journal["entries"] = entries
    try writeJournal(store: store, journal: journal)
    let verifiedJournal = try readJournal(store: store)
    guard
      let storedEntry = (verifiedJournal["entries"] as? [String: Any])?[requestId] as? [String: Any],
      storedEntry["decisionDigest"] as? String == decisionDigest
    else {
      throw sovrelError("keystore_unavailable")
    }
    try resume(store: store, requestId: requestId, entry: storedEntry, now: now)
    entries.removeValue(forKey: requestId)
    journal["entries"] = entries
    try writeJournal(store: store, journal: journal)
    return ["requestId": requestId, "status": status]
  }

  private static func resume(
    store: SovrelKeychainStore,
    requestId: String,
    entry: [String: Any],
    now: Int64
  ) throws {
    guard
      var record = try store.read(enrollmentPrefix + requestId),
      let decision = entry["decision"] as? [String: Any],
      let signature = entry["signature"] as? String,
      let decisionDigest = entry["decisionDigest"] as? String,
      let status = entry["status"] as? String
    else {
      throw sovrelError("enrollment_rejected")
    }
    let verified = try verifyDecision(
      store: store,
      record: record,
      requestId: requestId,
      decision: decision,
      signature: signature,
      now: int64(entry["verifiedAt"]) ?? now
    )
    guard
      verified["decisionDigest"] as? String == decisionDigest,
      verified["status"] as? String == status
    else {
      throw sovrelError("enrollment_rejected")
    }
    if record["status"] as? String != "pending_owner_confirmation" {
      guard
        record["status"] as? String == status,
        record["lastDecisionDigest"] as? String == decisionDigest
      else {
        throw sovrelError("enrollment_rejected")
      }
      try persistEnrollment(store: store, requestId: requestId, record: record)
      return
    }
    let identityDeviceId = try requireIdentityDeviceId(store: store)
    if status == "approved" {
      guard
        let approvedRoutes = decision["approvedRoutes"] as? [[String: Any]],
        let grantRevision = (decision["grantRevision"] as? NSNumber)?.int64Value
      else {
        throw sovrelError("pairing_decision_invalid")
      }
      try SovrelSshRouteStore(store: store).promoteApproved(
        identityDeviceId: identityDeviceId,
        gatewayId: record["gatewayId"] as? String ?? "",
        deviceId: record["deviceId"] as? String ?? "",
        bootstrapDigest: record["bootstrapDigest"] as? String ?? "",
        approvedRoutes: approvedRoutes,
        grantRevision: grantRevision,
        now: now
      )
      try updateStage(store: store, entry: entry, stage: "ssh_promoted")
      guard
        let approvedGrants = decision["approvedGrants"] as? [Any],
        let capabilityDigest = decision["capabilitySetDigest"] as? String,
        let credentialExpiry = decision["credentialExpiresAt"] as? NSNumber,
        let issuedAt = decision["issuedAt"] as? NSNumber
      else {
        throw sovrelError("pairing_decision_invalid")
      }
      let credentialStore = SovrelRelayCredentialStore(store: store)
      try credentialStore.storeApprovedCredentials(
        enrollment: record,
        decision: decision,
        approvedRoutes: approvedRoutes
      )
      try credentialStore.removeStaleCredentials(
        enrollment: record,
        approvedRoutes: approvedRoutes
      )
      try updateStage(store: store, entry: entry, stage: "relay_stored")
      record["approvedGrants"] = approvedGrants
      record["approvedRoutes"] = approvedRoutes
      record["grantRevision"] = grantRevision
      record["capabilitySetDigest"] = capabilityDigest
      record["decidedAt"] = issuedAt
      record["credentialExpiresAt"] = credentialExpiry
    } else {
      try SovrelSshRouteStore(store: store).revokePendingForPairing(
        identityDeviceId: identityDeviceId,
        gatewayId: record["gatewayId"] as? String ?? "",
        deviceId: record["deviceId"] as? String ?? "",
        bootstrapDigest: record["bootstrapDigest"] as? String ?? "",
        now: now
      )
      try SovrelRelayCredentialStore(store: store).removeCredentials(record: record)
    }
    record["status"] = status
    record["transportState"] = status
    record["lastDecisionDigest"] = decisionDigest
    record.removeValue(forKey: "pairingCode")
    try persistEnrollment(store: store, requestId: requestId, record: record)
    try updateStage(store: store, entry: entry, stage: "enrollment_persisted")
  }

  private static func verifyDecision(
    store: SovrelKeychainStore,
    record: [String: Any],
    requestId: String,
    decision: [String: Any],
    signature: String,
    now: Int64
  ) throws -> [String: Any] {
    do {
      return try SovrelCoreNative.call([
        "op": "verify_pairing_decision",
        "gatewayEd25519PublicKey": record["gatewayEd25519PublicKey"] as? String ?? "",
        "decision": decision,
        "signature": signature,
        "currentStatus": record["status"] as? String ?? "",
        "requestedGrants": record["requestedGrants"] as? [Any] ?? [],
        "requestedRoutes": record["requestedRoutes"] as? [Any] ?? [],
        "expectedGatewayId": record["gatewayId"] as? String ?? "",
        "expectedRequestId": requestId,
        "expectedBootstrapDigest": record["bootstrapDigest"] as? String ?? "",
        "expectedDeviceId": record["deviceId"] as? String ?? "",
        "expectedDeviceKeyEpoch": int64(record["deviceKeyEpoch"]) ?? 0,
        "now": now,
      ])
    } catch {
      throw sovrelError("enrollment_rejected")
    }
  }

  private static func persistEnrollment(
    store: SovrelKeychainStore,
    requestId: String,
    record: [String: Any]
  ) throws {
    try store.write(enrollmentPrefix + requestId, value: record)
    let written = try store.read(enrollmentPrefix + requestId)
    guard
      written?["lastDecisionDigest"] as? String == record["lastDecisionDigest"] as? String
    else {
      throw sovrelError("keystore_unavailable")
    }
    let current = try store.read(enrollmentCurrentKey)
    if current?["requestId"] as? String == requestId {
      try store.write(enrollmentCurrentKey, value: record)
      let writtenCurrent = try store.read(enrollmentCurrentKey)
      guard
        writtenCurrent?["status"] as? String == record["status"] as? String
      else {
        throw sovrelError("keystore_unavailable")
      }
    }
  }

  private static func updateStage(
    store: SovrelKeychainStore,
    entry: [String: Any],
    stage: String
  ) throws {
    guard
      let requestId = entry["requestId"] as? String
    else {
      throw sovrelError("keystore_unavailable")
    }
    var updated = entry
    updated["stage"] = stage
    var journal = try readJournal(store: store)
    guard var entries = journal["entries"] as? [String: Any] else {
      throw sovrelError("keystore_unavailable")
    }
    entries[requestId] = updated
    journal["entries"] = entries
    try writeJournal(store: store, journal: journal)
    let verified = try readJournal(store: store)
    guard
      let verifiedEntry = (verified["entries"] as? [String: Any])?[requestId] as? [String: Any],
      verifiedEntry["stage"] as? String == stage
    else {
      throw sovrelError("keystore_unavailable")
    }
  }

  private static func readJournal(store: SovrelKeychainStore) throws -> [String: Any] {
    guard let journal = try store.read(journalKey) else {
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

  private static func writeJournal(
    store: SovrelKeychainStore,
    journal: [String: Any]
  ) throws {
    try store.write(journalKey, value: journal)
    let written = try store.read(journalKey)
    guard (written?["v"] as? NSNumber)?.intValue == 1 else {
      throw sovrelError("keystore_unavailable")
    }
  }

  private static func requireIdentityDeviceId(store: SovrelKeychainStore) throws -> String {
    guard let deviceId = try store.read("identity.v1")?["deviceId"] as? String else {
      throw sovrelError("identity_unavailable")
    }
    return deviceId
  }

  private static func int64(_ value: Any?) -> Int64? {
    (value as? NSNumber)?.int64Value
  }
}
