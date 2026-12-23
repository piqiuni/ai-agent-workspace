package com.sovrel.mobile.security

import org.json.JSONArray
import org.json.JSONObject

internal object SovrelPairingPromotion {
  private const val ENROLLMENT_PREFIX = "enrollment.v1."
  private const val ENROLLMENT_CURRENT_KEY = "enrollment.v1.current"
  private const val JOURNAL_KEY = "pairing.v1.promotion.journal"

  fun recoverPending(store: SovrelNativeStore, now: Long) {
    val journal = readJournal(store)
    val entries = journal.getJSONObject("entries")
    var failure: Throwable? = null
    for (requestId in entries.keys().asSequence().toList()) {
      val entry = entries.optJSONObject(requestId) ?: continue
      try {
        resume(store, requestId, entry, now)
        entries.remove(requestId)
        writeJournal(store, journal)
      } catch (error: Throwable) {
        if (failure == null) failure = error
      }
    }
    if (failure != null) throw failure
  }

  fun apply(
    store: SovrelNativeStore,
    requestId: String,
    decision: Map<*, *>,
    signature: String,
    now: Long,
  ): Map<String, Any?> {
    val record = store.read(ENROLLMENT_PREFIX + requestId)
      ?: throw SovrelSecurityException("enrollment_rejected")
    val decisionJson = toJsonObject(decision)
    if (
      decisionJson.optString("requestId") != requestId ||
      decisionJson.optString("gatewayId") != record.optString("gatewayId") ||
      decisionJson.optString("bootstrapDigest") != record.optString("bootstrapDigest") ||
      decisionJson.optString("deviceId") != record.optString("deviceId") ||
      decisionJson.optLong("deviceKeyEpoch") != record.optLong("deviceKeyEpoch")
    ) {
      throw SovrelSecurityException("enrollment_rejected")
    }
    val journal = readJournal(store)
    val entries = journal.getJSONObject("entries")
    val existing = entries.optJSONObject(requestId)
    val verified = verifyDecision(
      store,
      record,
      requestId,
      decisionJson,
      signature,
      existing?.optLong("verifiedAt", now) ?: now,
    )
    val decisionDigest = verified.getString("decisionDigest")
    val status = verified.getString("status")
    if (existing != null) {
      if (
        existing.optString("decisionDigest") != decisionDigest ||
        existing.optString("signature") != signature ||
        existing.optString("status") != status
      ) {
        throw SovrelSecurityException("enrollment_rejected")
      }
      resume(store, requestId, existing, now)
      entries.remove(requestId)
      writeJournal(store, journal)
      return mapOf("requestId" to requestId, "status" to status)
    }
    if (verified.optBoolean("idempotent")) {
      if (record.optString("lastDecisionDigest") != decisionDigest) {
        throw SovrelSecurityException("enrollment_rejected")
      }
      return mapOf("requestId" to requestId, "status" to record.getString("status"))
    }
    val entry = JSONObject()
      .put("requestId", requestId)
      .put("decisionDigest", decisionDigest)
      .put("status", status)
      .put("stage", "prepared")
      .put("verifiedAt", now)
      .put("decision", decisionJson)
      .put("signature", signature)
    entries.put(requestId, entry)
    writeJournal(store, journal)
    val verifiedJournal = readJournal(store)
      .getJSONObject("entries")
      .optJSONObject(requestId)
    if (verifiedJournal?.optString("decisionDigest") != decisionDigest) {
      throw SovrelSecurityException("keystore_unavailable")
    }
    resume(store, requestId, verifiedJournal, now)
    entries.remove(requestId)
    writeJournal(store, journal)
    return mapOf("requestId" to requestId, "status" to status)
  }

  private fun resume(
    store: SovrelNativeStore,
    requestId: String,
    entry: JSONObject,
    now: Long,
  ) {
    val record = store.read(ENROLLMENT_PREFIX + requestId)
      ?: throw SovrelSecurityException("enrollment_rejected")
    val decision = entry.optJSONObject("decision")
      ?: throw SovrelSecurityException("keystore_unavailable")
    val signature = entry.optString("signature")
    val verified = verifyDecision(
      store,
      record,
      requestId,
      decision,
      signature,
      entry.optLong("verifiedAt", now),
    )
    val decisionDigest = entry.optString("decisionDigest")
    val status = entry.optString("status")
    if (
      verified.optString("decisionDigest") != decisionDigest ||
      verified.optString("status") != status
    ) {
      throw SovrelSecurityException("enrollment_rejected")
    }
    if (record.optString("status") != "pending_owner_confirmation") {
      if (
        record.optString("status") == status &&
        record.optString("lastDecisionDigest") == decisionDigest
      ) {
        persistEnrollment(store, requestId, record)
        return
      }
      throw SovrelSecurityException("enrollment_rejected")
    }
    if (status == "approved") {
      val approvedRoutes = decision.getJSONArray("approvedRoutes")
      val credentialStore = SovrelRelayCredentialStore(store)
      val identityDeviceId = SovrelSshRuntime.requireIdentityDeviceId(store)
      SovrelSshRouteStore(store).promoteApproved(
        identityDeviceId,
        record.getString("gatewayId"),
        record.getString("deviceId"),
        record.getString("bootstrapDigest"),
        SovrelCoreNative.kotlinValue(approvedRoutes) as? List<*> ?: emptyList<Any>(),
        decision.getLong("grantRevision"),
        now,
      )
      updateStage(store, entry, "ssh_promoted")
      credentialStore.storeApprovedCredentials(record, decision, approvedRoutes)
      credentialStore.removeStaleCredentials(record, approvedRoutes)
      updateStage(store, entry, "relay_stored")
      record.put("approvedGrants", decision.getJSONArray("approvedGrants"))
      record.put("approvedRoutes", approvedRoutes)
      record.put("grantRevision", decision.getLong("grantRevision"))
      record.put("capabilitySetDigest", decision.getString("capabilitySetDigest"))
      record.put("decidedAt", decision.getLong("issuedAt"))
      record.put("credentialExpiresAt", decision.getLong("credentialExpiresAt"))
    } else {
      val identityDeviceId = SovrelSshRuntime.requireIdentityDeviceId(store)
      SovrelSshRouteStore(store).revokePendingForPairing(
        identityDeviceId,
        record.getString("gatewayId"),
        record.getString("deviceId"),
        record.getString("bootstrapDigest"),
        now,
      )
      SovrelRelayCredentialStore(store).removeCredentials(record)
    }
    record.put("status", status)
    record.put("transportState", status)
    record.put("lastDecisionDigest", decisionDigest)
    record.remove("pairingCode")
    persistEnrollment(store, requestId, record)
    updateStage(store, entry, "enrollment_persisted")
  }

  private fun verifyDecision(
    store: SovrelNativeStore,
    record: JSONObject,
    requestId: String,
    decision: JSONObject,
    signature: String,
    now: Long,
  ): JSONObject = try {
    core(
      JSONObject()
        .put("op", "verify_pairing_decision")
        .put("gatewayEd25519PublicKey", record.getString("gatewayEd25519PublicKey"))
        .put("decision", decision)
        .put("signature", signature)
        .put("currentStatus", record.getString("status"))
        .put("requestedGrants", record.getJSONArray("requestedGrants"))
        .put("requestedRoutes", record.getJSONArray("requestedRoutes"))
        .put("expectedGatewayId", record.getString("gatewayId"))
        .put("expectedRequestId", requestId)
        .put("expectedBootstrapDigest", record.getString("bootstrapDigest"))
        .put("expectedDeviceId", record.getString("deviceId"))
        .put("expectedDeviceKeyEpoch", record.getLong("deviceKeyEpoch"))
        .put("now", now),
    )
  } catch (_: Throwable) {
    throw SovrelSecurityException("enrollment_rejected")
  }

  private fun persistEnrollment(
    store: SovrelNativeStore,
    requestId: String,
    record: JSONObject,
  ) {
    store.write(ENROLLMENT_PREFIX + requestId, record)
    if (store.read(ENROLLMENT_PREFIX + requestId)?.optString("lastDecisionDigest") !=
      record.optString("lastDecisionDigest")
    ) {
      throw SovrelSecurityException("keystore_unavailable")
    }
    val current = store.read(ENROLLMENT_CURRENT_KEY)
    if (current?.optString("requestId") == requestId) {
      store.write(ENROLLMENT_CURRENT_KEY, record)
      if (store.read(ENROLLMENT_CURRENT_KEY)?.optString("status") != record.optString("status")) {
        throw SovrelSecurityException("keystore_unavailable")
      }
    }
  }

  private fun updateStage(store: SovrelNativeStore, entry: JSONObject, stage: String) {
    entry.put("stage", stage)
    val journal = readJournal(store)
    val requestId = entry.getString("requestId")
    journal.getJSONObject("entries").put(requestId, entry)
    writeJournal(store, journal)
    if (
      readJournal(store)
        .getJSONObject("entries")
        .optJSONObject(requestId)
        ?.optString("stage") != stage
    ) {
      throw SovrelSecurityException("keystore_unavailable")
    }
  }

  private fun readJournal(store: SovrelNativeStore): JSONObject {
    val journal = store.read(JOURNAL_KEY)
      ?: return JSONObject().put("v", 1).put("entries", JSONObject())
    if (journal.optInt("v") != 1 || journal.optJSONObject("entries") == null) {
      throw SovrelSecurityException("keystore_unavailable")
    }
    return journal
  }

  private fun writeJournal(store: SovrelNativeStore, journal: JSONObject) {
    store.write(JOURNAL_KEY, journal)
    if (store.read(JOURNAL_KEY)?.optInt("v") != 1) {
      throw SovrelSecurityException("keystore_unavailable")
    }
  }

  private fun toJsonObject(value: Map<*, *>): JSONObject {
    val output = JSONObject()
    for ((key, item) in value) {
      if (key is String) output.put(key, toJsonValue(item))
    }
    return output
  }

  private fun toJsonValue(value: Any?): Any? = when (value) {
    null -> JSONObject.NULL
    is Map<*, *> -> toJsonObject(value)
    is List<*> -> JSONArray().also { array ->
      for (item in value) array.put(toJsonValue(item))
    }
    else -> value
  }

  private fun core(request: JSONObject): JSONObject = SovrelCoreNative.call(request)
}
