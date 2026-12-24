package com.sovrel.mobile.security

import org.json.JSONObject
import java.security.MessageDigest
import java.security.SecureRandom
import java.util.UUID

internal class SovrelSshRouteStore(
  private val store: SovrelNativeStore,
) {
  private val secureRandom = SecureRandom()

  fun prepare(
    identityDeviceId: String,
    input: Map<String, Any?>,
    now: Long,
  ): Map<String, Any?> {
    val gatewayId = requireId(input["gatewayId"], "gw:v1:", GATEWAY_ID)
    val deviceId = requireId(input["deviceId"], "dev:v1:", DEVICE_ID)
    if (deviceId != identityDeviceId) {
      throw SovrelSecurityException("device_identity_mismatch")
    }
    val bootstrapDigest = input["bootstrapDigest"] as? String
      ?: throw SovrelSecurityException("ssh_policy_invalid")
    if (!DIGEST.matches(bootstrapDigest)) {
      throw SovrelSecurityException("ssh_policy_invalid")
    }
    val route = parseRoute(input["route"], input["hostKeyAlgorithm"])
    val epoch = readEpoch()
    val routeId = routeIdFor(route)
    val rawRoute = input["route"] as? Map<*, *>
      ?: throw SovrelSecurityException("ssh_policy_invalid")
    for (record in indexRecords()) {
      if (
        record.getString("gatewayId") == gatewayId &&
        record.getString("deviceId") == deviceId &&
        record.getString("approvalStatus") == "pairing" &&
        record.getString("bootstrapDigest") != bootstrapDigest &&
        routeMatchesRaw(record.getJSONObject("route"), rawRoute)
      ) {
        revokeRecord(record, "pairing_superseded", now)
      }
    }
    val approvalDigest = routeDigestFor(
      gatewayId,
      deviceId,
      routeId,
      0,
      bootstrapDigest,
      epoch,
    )
    val pendingLookup = lookupName(gatewayId, deviceId, route, 0, bootstrapDigest)
    val existingHandle = readLookup(pendingLookup)
    if (existingHandle != null) {
      val existing = requireRecord(existingHandle)
      if (
        existing.getString("gatewayId") != gatewayId ||
        existing.getString("deviceId") != deviceId ||
        existing.getString("bootstrapDigest") != bootstrapDigest ||
        !sameRoute(existing.getJSONObject("route"), route)
      ) {
        throw SovrelSecurityException("ssh_policy_invalid")
      }
      return inspectView(existing)
    }

    val routeHandle = "sshroute:v1:${UUID.randomUUID()}"
    val keyHandle = "sshkey:v1:${UUID.randomUUID()}"
    val seed = ByteArray(32).also(secureRandom::nextBytes)
    try {
      val public = inspectSeed(seed)
      val record = JSONObject()
        .put("v", 1)
        .put("routeHandle", routeHandle)
        .put("gatewayId", gatewayId)
        .put("deviceId", deviceId)
        .put("bootstrapDigest", bootstrapDigest)
        .put("routeId", routeId)
        .put("routeDigest", approvalDigest)
        .put("revocationEpoch", epoch)
        .put("approvalStatus", "pairing")
        .put("approvalRevision", 0L)
        .put("keyHandle", keyHandle)
        .put("revision", 1L)
        .put("createdAt", now)
        .put("route", routeJson(route))
      try {
        store.writeBytes(SEED_PREFIX + keyHandle, seed)
        store.write(ROUTE_PREFIX + routeHandle, record)
        putIndexEntry(record)
        writeLookup(pendingLookup, routeHandle)
      } catch (error: Throwable) {
        runCatching { store.remove(SEED_PREFIX + keyHandle) }
        runCatching { store.remove(ROUTE_PREFIX + routeHandle) }
        runCatching { removeIndexEntry(routeHandle) }
        runCatching { store.remove(pendingLookup) }
        throw if (error is SovrelSecurityException) error else {
          SovrelSecurityException("keystore_unavailable")
        }
      }
      return view(record, public)
    } finally {
      seed.fill(0)
    }
  }

  fun authorize(
    identityDeviceId: String,
    input: Map<String, Any?>,
  ): Map<String, Any?> {
    val gatewayId = requireId(input["gatewayId"], "gw:v1:", GATEWAY_ID)
    val deviceId = requireId(input["deviceId"], "dev:v1:", DEVICE_ID)
    if (deviceId != identityDeviceId) {
      throw SovrelSecurityException("device_identity_mismatch")
    }
    val grantRevision = positiveLong(input["grantRevision"])
    val route = parseRoute(input["route"], input["hostKeyAlgorithm"])
    val epoch = readEpoch()
    val handle = readLookup(lookupName(gatewayId, deviceId, route, grantRevision))
      ?: throw SovrelSecurityException("ssh_route_not_approved")
    val record = requireRecord(handle)
    validateApprovedRecord(record, gatewayId, deviceId, route, grantRevision, epoch)
    return inspectView(record)
  }

  fun promoteApproved(
    identityDeviceId: String,
    gatewayId: String,
    deviceId: String,
    bootstrapDigest: String,
    approvedRoutes: List<*>,
    grantRevision: Long,
    now: Long,
  ) {
    if (deviceId != identityDeviceId) {
      throw SovrelSecurityException("device_identity_mismatch")
    }
    for (candidate in approvedRoutes) {
      val raw = candidate as? Map<*, *> ?: continue
      if (raw["kind"] != "ssh") continue
      val pending = findPendingRecord(gatewayId, deviceId, bootstrapDigest, raw)
      val approved = matchingRecords(gatewayId, deviceId, raw)
      val epoch = readEpoch()
      if (pending != null && pending.getLong("revocationEpoch") != epoch) {
        throw SovrelSecurityException("ssh_session_revoked")
      }
      val source = pending
        ?: approved.firstOrNull {
          it.optLong("approvalRevision") == grantRevision &&
            it.optString("bootstrapDigest") == bootstrapDigest
        }
        ?: throw SovrelSecurityException("ssh_key_provisioning_required")
      val route = routeFromRecord(source)
      val routeId = source.getString("routeId")
      val expectedDigest = routeDigestFor(
        gatewayId,
        deviceId,
        routeId,
        grantRevision,
        bootstrapDigest,
        epoch,
      )
      val sourceKeyHandle = pending?.optString("keyHandle") ?: source.getString("keyHandle")
      val alreadyPromoted = approved.firstOrNull {
        it.optLong("approvalRevision") == grantRevision &&
          it.optString("bootstrapDigest") == bootstrapDigest &&
          it.optString("routeDigest") == expectedDigest &&
          it.optString("keyHandle") == sourceKeyHandle
      }
      if (alreadyPromoted != null && store.read(TOMBSTONE_ROUTE_PREFIX + alreadyPromoted.getString("routeHandle")) != null) {
        throw SovrelSecurityException("ssh_session_revoked")
      }
      val deterministicHandle = promotionHandleFor(
        gatewayId,
        deviceId,
        routeId,
        sourceKeyHandle,
        grantRevision,
        bootstrapDigest,
        expectedDigest,
        epoch,
      )
      val targetHandle = alreadyPromoted?.getString("routeHandle")
        ?: pending?.let { deterministicHandle }
        ?: throw SovrelSecurityException("ssh_key_provisioning_required")
      if (store.read(TOMBSTONE_ROUTE_PREFIX + targetHandle) != null) {
        throw SovrelSecurityException("ssh_session_revoked")
      }
      val diskTarget = store.read(ROUTE_PREFIX + targetHandle)
      val target = alreadyPromoted ?: diskTarget ?: if (pending != null) {
        JSONObject(pending.toString())
          .put("routeHandle", targetHandle)
          .put("approvalStatus", "approved")
          .put("approvalRevision", grantRevision)
          .put(
            "routeDigest",
            expectedDigest,
          )
          .put(
            "promotionDigest",
            promotionDigestFor(
              gatewayId,
              deviceId,
              routeId,
              sourceKeyHandle,
              expectedDigest,
              grantRevision,
            ),
          )
      } else {
        throw SovrelSecurityException("ssh_key_provisioning_required")
      }
      val promotionDigest = promotionDigestFor(
        gatewayId,
        deviceId,
        routeId,
        sourceKeyHandle,
        expectedDigest,
        grantRevision,
      )
      val targetWithDigest = JSONObject(target.toString())
        .put("promotionDigest", promotionDigest)
      validatePromotedRecord(
        targetWithDigest,
        gatewayId,
        deviceId,
        route,
        bootstrapDigest,
        grantRevision,
        expectedDigest,
        epoch,
        sourceKeyHandle,
        promotionDigest,
      )
      if (diskTarget == null || diskTarget.optString("promotionDigest") != promotionDigest) {
        store.write(ROUTE_PREFIX + targetHandle, targetWithDigest)
      }
      putIndexEntry(targetWithDigest)
      writeLookup(
        lookupName(gatewayId, deviceId, route, grantRevision),
        targetHandle,
      )
      if (pending != null) {
        val oldHandle = pending.getString("routeHandle")
        runCatching {
          store.remove(
            lookupName(
              gatewayId,
              deviceId,
              route,
              0,
              pending.getString("bootstrapDigest"),
            ),
          )
        }
        persistTombstone(
          TOMBSTONE_ROUTE_PREFIX + oldHandle,
          routeTombstone(pending, "approval_promoted", now, epoch),
        )
        runCatching { store.remove(ROUTE_PREFIX + oldHandle) }
        runCatching { removeIndexEntry(oldHandle) }
      }
      for (entry in approved) {
        if (entry.getString("routeHandle") != targetHandle) {
          revokeRecord(entry, "approval_superseded", now)
        }
      }
      val verifiedTarget = store.read(ROUTE_PREFIX + targetHandle)
        ?: throw SovrelSecurityException("keystore_unavailable")
      if (
        verifiedTarget.getString("approvalStatus") != "approved" ||
        verifiedTarget.getLong("approvalRevision") != grantRevision ||
        verifiedTarget.getString("routeDigest") != expectedDigest ||
        verifiedTarget.optString("promotionDigest") != promotionDigest
      ) {
        throw SovrelSecurityException("keystore_unavailable")
      }
    }
  }

  fun revokePendingForPairing(
    identityDeviceId: String,
    gatewayId: String,
    deviceId: String,
    bootstrapDigest: String,
    now: Long,
  ) {
    if (deviceId != identityDeviceId) {
      throw SovrelSecurityException("device_identity_mismatch")
    }
    for (record in indexRecords()) {
      if (
        record.getString("gatewayId") == gatewayId &&
        record.getString("deviceId") == deviceId &&
        record.getString("approvalStatus") == "pairing" &&
        record.getString("bootstrapDigest") == bootstrapDigest
      ) {
        revokeRecord(record, "pairing_not_approved", now)
      }
    }
  }

  fun export(identityDeviceId: String, routeHandle: String): Map<String, Any?> {
    val record = requireRecord(routeHandle)
    if (record.getString("deviceId") != identityDeviceId) {
      throw SovrelSecurityException("device_identity_mismatch")
    }
    return inspectView(record)
  }

  fun rotate(
    identityDeviceId: String,
    routeHandle: String,
    now: Long,
  ): Map<String, Any?> {
    val record = requireRecord(routeHandle)
    if (record.getString("deviceId") != identityDeviceId) {
      throw SovrelSecurityException("device_identity_mismatch")
    }
    if (record.getString("approvalStatus") != "approved") {
      throw SovrelSecurityException("ssh_route_not_approved")
    }
    val oldKey = record.getString("keyHandle")
    val revision = record.getLong("revision")
    val oldSeed = readSeed(oldKey)
    oldSeed.fill(0)
    val quiesce = JSONObject()
      .put("op", "ssh_quiesce_credential")
      .put("keyHandle", oldKey)
    core(quiesce)

    val tombstone = keyTombstone(record, "credential_rotated", now)
    persistTombstone(TOMBSTONE_KEY_PREFIX + oldKey, tombstone)
    runCatching {
      core(
        JSONObject()
          .put("op", "ssh_revoke_credential")
          .put("keyHandle", oldKey),
      )
    }

    val oldHandle = record.getString("routeHandle")
    val newHandle = "sshroute:v1:${UUID.randomUUID()}"
    val newKey = "sshkey:v1:${UUID.randomUUID()}"
    val seed = ByteArray(32).also(secureRandom::nextBytes)
    try {
      val public = inspectSeed(seed)
      val updated = JSONObject(record.toString())
        .put("routeHandle", newHandle)
        .put("keyHandle", newKey)
        .put("revision", revision + 1)
        .put("rotatedAt", now)
      store.writeBytes(SEED_PREFIX + newKey, seed)
      store.write(ROUTE_PREFIX + newHandle, updated)
      putIndexEntry(updated)
      writeLookup(
        lookupName(
          record.getString("gatewayId"),
          record.getString("deviceId"),
          routeFromRecord(record),
          record.getLong("approvalRevision"),
          record.getString("bootstrapDigest"),
        ),
        newHandle,
      )
      persistTombstone(
        TOMBSTONE_ROUTE_PREFIX + oldHandle,
        routeTombstone(record, "credential_rotated", now),
      )
      runCatching { store.remove(ROUTE_PREFIX + oldHandle) }
      runCatching { removeIndexEntry(oldHandle) }
      runCatching { store.remove(SEED_PREFIX + oldKey) }
      return view(updated, public)
    } catch (error: Throwable) {
      throw if (error is SovrelSecurityException) error else {
        SovrelSecurityException("keystore_unavailable")
      }
    } finally {
      seed.fill(0)
    }
  }

  fun revoke(
    identityDeviceId: String,
    routeHandle: String,
    expectedKeyHandle: String?,
    now: Long,
  ) {
    validateRouteHandle(routeHandle)
    if (expectedKeyHandle != null) validateKeyHandle(expectedKeyHandle)
    val record = store.read(ROUTE_PREFIX + routeHandle)
    if (record == null) {
      if (expectedKeyHandle != null) {
        val fallback = JSONObject()
          .put("routeHandle", routeHandle)
          .put("keyHandle", expectedKeyHandle)
          .put("gatewayId", "")
          .put("deviceId", identityDeviceId)
        persistTombstone(
          TOMBSTONE_ROUTE_PREFIX + routeHandle,
          routeTombstone(fallback, "revoked", now),
        )
        persistTombstone(
          TOMBSTONE_KEY_PREFIX + expectedKeyHandle,
          keyTombstone(fallback, "revoked", now),
        )
        runCatching {
          core(
            JSONObject()
              .put("op", "ssh_route_revoke")
              .put("routeHandle", routeHandle)
              .put("keyHandle", expectedKeyHandle),
          )
        }
        if (store.has(SEED_PREFIX + expectedKeyHandle)) {
          store.remove(SEED_PREFIX + expectedKeyHandle)
        }
      }
      return
    }
    if (record.getString("deviceId") != identityDeviceId) {
      throw SovrelSecurityException("device_identity_mismatch")
    }
    if (
      expectedKeyHandle != null &&
      record.getString("keyHandle") != expectedKeyHandle
    ) {
      throw SovrelSecurityException("ssh_credential_unavailable")
    }
    revokeRecord(record, "revoked", now)
  }

  fun revokeGateway(
    identityDeviceId: String,
    gatewayId: String,
    deviceId: String,
    now: Long,
  ) {
    if (deviceId != identityDeviceId) {
      throw SovrelSecurityException("device_identity_mismatch")
    }
    for (record in indexRecords()) {
      if (
        record.getString("gatewayId") == gatewayId &&
        record.getString("deviceId") == deviceId
      ) {
        revokeRecord(record, "gateway_removed", now)
      }
    }
  }

  fun beginDeviceRevocation(identityDeviceId: String, now: Long): Long {
    val epoch = advanceEpoch()
    for (record in indexRecords()) {
      if (record.getString("deviceId") == identityDeviceId) {
        revokeRecord(record, "device_revoked", now, epoch)
      }
    }
    return epoch
  }

  fun restoreRevocationEpoch(epoch: Long) {
    if (readEpoch() >= epoch) return
    store.write(
      REVOCATION_EPOCH_KEY,
      JSONObject().put("v", 1).put("epoch", epoch),
    )
    if (readEpoch() != epoch) {
      throw SovrelSecurityException("keystore_unavailable")
    }
  }

  fun currentRevocationEpoch(): Long = readEpoch()

  fun retryPendingRevocations(now: Long) {
    val journal = readJournal()
    val entries = journal.getJSONObject("entries")
    var failure: Throwable? = null
    for (routeHandle in entries.keys().asSequence().toList()) {
      val entry = entries.optJSONObject(routeHandle) ?: continue
      try {
        retryJournalEntry(entry, now)
        entries.remove(routeHandle)
        writeJournal(journal)
      } catch (error: Throwable) {
        if (failure == null) failure = error
      }
    }
    if (failure != null) throw SovrelSecurityException("keystore_unavailable")
  }

  private fun retryJournalEntry(entry: JSONObject, now: Long) {
    val routeHandle = entry.getString("routeHandle")
    val keyHandle = entry.getString("keyHandle")
    persistTombstone(
      TOMBSTONE_ROUTE_PREFIX + routeHandle,
      JSONObject()
        .put("v", 1)
        .put("kind", "route")
        .put("handle", routeHandle)
        .put("gatewayId", entry.optString("gatewayId"))
        .put("deviceId", entry.optString("deviceId"))
        .put("reason", entry.optString("reason"))
        .put("revokedAt", entry.optLong("revokedAt").takeIf { it > 0 } ?: now),
    )
    persistTombstone(
      TOMBSTONE_KEY_PREFIX + keyHandle,
      JSONObject()
        .put("v", 1)
        .put("kind", "key")
        .put("handle", keyHandle)
        .put("routeHandle", routeHandle)
        .put("gatewayId", entry.optString("gatewayId"))
        .put("deviceId", entry.optString("deviceId"))
        .put("reason", entry.optString("reason"))
        .put("revokedAt", entry.optLong("revokedAt").takeIf { it > 0 } ?: now),
    )
    core(
      JSONObject()
        .put("op", "ssh_route_revoke")
        .put("routeHandle", routeHandle)
        .put("keyHandle", keyHandle),
    )
    val names = entry.getJSONArray("names")
    for (index in 0 until names.length()) {
      val name = names.getString(index)
      if (store.has(name)) store.remove(name)
    }
    removeIndexEntry(routeHandle)
  }

  fun openFixedForward(
    identityDeviceId: String,
    input: Map<String, Any?>,
  ): Map<String, Any?> {
    if (input["policyVersion"] != POLICY_VERSION) {
      throw SovrelSecurityException("ssh_policy_invalid")
    }
    val routeHandle = input["routeHandle"] as? String
      ?: throw SovrelSecurityException("invalid_opaque_handle")
    val keyHandle = input["credentialHandle"] as? String
      ?: throw SovrelSecurityException("invalid_opaque_handle")
    val purpose = input["purpose"] as? String
      ?: throw SovrelSecurityException("ssh_policy_invalid")
    val grantRevision = nonNegativeLong(input["grantRevision"])
    val record = requireRecord(routeHandle)
    val routeId = record.getString("routeId")
    val routeDigest = record.getString("routeDigest")
    val epoch = readEpoch()
    if (record.getString("deviceId") != identityDeviceId) {
      throw SovrelSecurityException("device_identity_mismatch")
    }
    if (record.getString("keyHandle") != keyHandle) {
      throw SovrelSecurityException("ssh_policy_invalid")
    }
    val status = record.getString("approvalStatus")
    if (
      (purpose == "pairing" && status != "pairing") ||
      (purpose == "gateway" && status != "approved") ||
      (purpose != "pairing" && purpose != "gateway") ||
      record.getLong("approvalRevision") != grantRevision
        || record.getString("routeId") != routeId
        || record.getString("routeDigest") != routeDigest
        || record.getLong("revocationEpoch") != epoch
    ) {
      throw SovrelSecurityException("ssh_route_not_approved")
    }
    requireMatchingRequest(record, input)

    val rustPurpose = if (status == "pairing") "pairing" else "approved"
    val route = record.getJSONObject("route")
    core(
      JSONObject()
        .put("op", "ssh_route_install")
        .put("routeHandle", routeHandle)
        .put("gatewayId", record.getString("gatewayId"))
        .put("deviceId", record.getString("deviceId"))
        .put("credentialHandle", keyHandle)
        .put("routeId", routeId)
        .put("routeDigest", routeDigest)
        .put("purpose", rustPurpose)
        .put("grantRevision", grantRevision)
        .put("revocationEpoch", epoch)
        .put("route", route),
    )
    val seed = readSeed(keyHandle)
    try {
      val opened = SovrelCoreNative.sshOpen(
        JSONObject()
          .put("policyVersion", POLICY_VERSION)
          .put("routeHandle", routeHandle)
          .put("handleId", keyHandle)
          .put("routeId", routeId)
          .put("routeDigest", routeDigest)
          .put("purpose", rustPurpose)
          .put("grantRevision", grantRevision)
          .put("revocationEpoch", epoch)
          .put("connectTimeoutMs", 15_000L),
        seed,
      )
      val tunnel = opened.optString("handleId")
      if (!TUNNEL_HANDLE.matches(tunnel)) {
        throw SovrelSecurityException("ssh_native_connect_failed")
      }
      return mapOf("handleId" to tunnel)
    } finally {
      seed.fill(0)
    }
  }

  private fun revokeRecord(
    record: JSONObject,
    reason: String,
    now: Long,
    epoch: Long = readEpoch(),
  ) {
    val routeHandle = record.getString("routeHandle")
    val keyHandle = record.getString("keyHandle")
    val lookupCandidates = listOf(
      lookupName(
        record.getString("gatewayId"),
        record.getString("deviceId"),
        routeFromRecord(record),
        0,
        record.getString("bootstrapDigest"),
      ),
      lookupName(
        record.getString("gatewayId"),
        record.getString("deviceId"),
        routeFromRecord(record),
        record.getLong("approvalRevision"),
        record.getString("bootstrapDigest"),
      ),
    ).distinct()
    val names = listOf(
      SEED_PREFIX + keyHandle,
      ROUTE_PREFIX + routeHandle,
    ) + lookupCandidates.filter { name -> readLookup(name) == routeHandle }
    val journal = JSONObject()
      .put("routeHandle", routeHandle)
      .put("keyHandle", keyHandle)
      .put("gatewayId", record.optString("gatewayId"))
      .put("deviceId", record.optString("deviceId"))
      .put("reason", reason)
      .put("revokedAt", now)
      .put("revocationEpoch", epoch)
      .put("names", org.json.JSONArray(names))
    addJournalEntry(routeHandle, journal)

    persistTombstone(
      TOMBSTONE_ROUTE_PREFIX + routeHandle,
      routeTombstone(record, reason, now, epoch),
    )
    persistTombstone(
      TOMBSTONE_KEY_PREFIX + keyHandle,
      keyTombstone(record, reason, now, epoch),
    )

    var coreFailure: Throwable? = null
    try {
      core(
        JSONObject()
          .put("op", "ssh_route_revoke")
          .put("routeHandle", routeHandle)
          .put("keyHandle", keyHandle),
      )
    } catch (error: Throwable) {
      coreFailure = error
    }

    var storeFailure: Throwable? = null
    for (name in names) {
      try {
        if (store.has(name)) store.remove(name)
      } catch (error: Throwable) {
        if (storeFailure == null) storeFailure = error
      }
    }
    try {
      removeIndexEntry(routeHandle)
    } catch (error: Throwable) {
      if (storeFailure == null) storeFailure = error
    }
    if (storeFailure != null) {
      throw SovrelSecurityException("keystore_unavailable")
    }
    if (coreFailure != null) {
      throw coreFailure
    }
    removeJournalEntry(routeHandle)
  }

  private fun persistTombstone(name: String, value: JSONObject) {
    try {
      store.write(name, value)
      val verified = store.read(name)
      if (verified == null || verified.optInt("v") != 1) {
        throw SovrelSecurityException("keystore_unavailable")
      }
    } catch (_: Throwable) {
      throw SovrelSecurityException("keystore_unavailable")
    }
  }

  private fun readJournal(): JSONObject {
    val journal = store.read(REVOCATION_JOURNAL_KEY)
      ?: return JSONObject().put("v", 1).put("entries", JSONObject())
    if (journal.optInt("v") != 1 || journal.optJSONObject("entries") == null) {
      throw SovrelSecurityException("keystore_unavailable")
    }
    return journal
  }

  private fun writeJournal(journal: JSONObject) {
    store.write(REVOCATION_JOURNAL_KEY, journal)
  }

  private fun addJournalEntry(routeHandle: String, entry: JSONObject) {
    val journal = readJournal()
    journal.getJSONObject("entries").put(routeHandle, entry)
    writeJournal(journal)
  }

  private fun removeJournalEntry(routeHandle: String) {
    val journal = readJournal()
    val entries = journal.getJSONObject("entries")
    if (!entries.has(routeHandle)) return
    entries.remove(routeHandle)
    writeJournal(journal)
  }

  private fun requireMatchingRequest(record: JSONObject, input: Map<String, Any?>) {
    val endpoint = input["endpoint"] as? Map<*, *>
      ?: throw SovrelSecurityException("ssh_policy_invalid")
    val hostKey = input["hostKey"] as? Map<*, *>
      ?: throw SovrelSecurityException("ssh_policy_invalid")
    val forward = input["forward"] as? Map<*, *>
      ?: throw SovrelSecurityException("ssh_policy_invalid")
    val route = record.getJSONObject("route")
    if (
      endpoint["host"] != route.getString("host") ||
      integer(endpoint["port"]) != route.getLong("port") ||
      endpoint["username"] != route.getString("username") ||
      hostKey["algorithm"] != route.getString("hostKeyAlgorithm") ||
      hostKey["fingerprint"] != route.getString("hostKeyFingerprint")
    ) {
      throw SovrelSecurityException("ssh_policy_invalid")
    }
    val maxConnections = integer(forward["maxConnections"])
    if (
      forward["mode"] != "direct-tcpip-fixed" ||
      forward["destinationHost"] != "127.0.0.1" ||
      integer(forward["destinationPort"]) != route.getLong("mobileProtocolPort") ||
      maxConnections !in 1..4
    ) {
      throw SovrelSecurityException("ssh_forward_rejected")
    }
    if (integer(input["connectTimeoutMs"]) != 15_000L) {
      throw SovrelSecurityException("ssh_policy_invalid")
    }
  }

  private fun requireRecord(routeHandle: String): JSONObject {
    validateRouteHandle(routeHandle)
    if (
      store.read(TOMBSTONE_ROUTE_PREFIX + routeHandle) != null
    ) {
      throw SovrelSecurityException("ssh_credential_unavailable")
    }
    val record = store.read(ROUTE_PREFIX + routeHandle)
      ?: throw SovrelSecurityException("ssh_credential_unavailable")
    if (
      record.optInt("v") != 1 ||
      record.optString("routeHandle") != routeHandle ||
      !KEY_HANDLE.matches(record.optString("keyHandle")) ||
      record.optLong("revocationEpoch") != readEpoch() ||
      store.read(TOMBSTONE_KEY_PREFIX + record.optString("keyHandle")) != null
    ) {
      throw SovrelSecurityException("ssh_credential_unavailable")
    }
    return record
  }

  private fun inspectView(record: JSONObject): Map<String, Any?> {
    val seed = readSeed(record.getString("keyHandle"))
    return try {
      view(record, inspectSeed(seed))
    } finally {
      seed.fill(0)
    }
  }

  private fun inspectSeed(seed: ByteArray): JSONObject {
    val inspected = SovrelCoreNative.sshInspect(seed)
    val algorithm = inspected.optString("algorithm")
    val publicKey = inspected.optString("publicKey")
    val fingerprint = inspected.optString("fingerprint")
    if (
      algorithm != "ssh-ed25519" ||
      !PUBLIC_KEY.matches(publicKey) ||
      !FINGERPRINT.matches(fingerprint)
    ) {
      throw SovrelSecurityException("ssh_credential_unavailable")
    }
    return inspected
  }

  private fun view(record: JSONObject, public: JSONObject): Map<String, Any?> {
    val route = record.getJSONObject("route")
    val output = linkedMapOf<String, Any?>(
      "routeHandle" to record.getString("routeHandle"),
      "keyHandle" to record.getString("keyHandle"),
      "gatewayId" to record.getString("gatewayId"),
      "deviceId" to record.getString("deviceId"),
      "routeId" to record.getString("routeId"),
      "routeDigest" to record.getString("routeDigest"),
      "hostKeyAlgorithm" to route.getString("hostKeyAlgorithm"),
      "route" to mapOf(
        "kind" to "ssh",
        "host" to route.getString("host"),
        "port" to route.getInt("port"),
        "username" to route.getString("username"),
        "hostKeyFingerprint" to route.getString("hostKeyFingerprint"),
        "mobileProtocolPort" to route.getInt("mobileProtocolPort"),
      ),
      "algorithm" to public.getString("algorithm"),
      "publicKey" to public.getString("publicKey"),
      "fingerprint" to public.getString("fingerprint"),
      "revision" to record.getLong("revision"),
      "approvalRevision" to record.getLong("approvalRevision"),
      "createdAt" to record.getLong("createdAt"),
    )
    if (record.has("rotatedAt")) output["rotatedAt"] = record.getLong("rotatedAt")
    return output
  }

  private fun validateApprovedRecord(
    record: JSONObject,
    gatewayId: String,
    deviceId: String,
    route: RouteDescriptor,
    grantRevision: Long,
    epoch: Long,
  ) {
    val expectedDigest = routeDigestFor(
      gatewayId,
      deviceId,
      record.getString("routeId"),
      grantRevision,
      record.getString("bootstrapDigest"),
      epoch,
    )
    if (
      record.getString("gatewayId") != gatewayId ||
      record.getString("deviceId") != deviceId ||
      record.getString("approvalStatus") != "approved" ||
      record.getLong("approvalRevision") != grantRevision ||
      record.getLong("revocationEpoch") != epoch ||
      record.getString("routeDigest") != expectedDigest ||
      !sameRoute(record.getJSONObject("route"), route)
    ) {
      throw SovrelSecurityException("ssh_policy_invalid")
    }
  }

  private fun findPendingRecord(
    gatewayId: String,
    deviceId: String,
    bootstrapDigest: String,
    rawRoute: Map<*, *>,
  ): JSONObject? {
    val matches = indexRecords().filter { record ->
      record.getString("gatewayId") == gatewayId &&
        record.getString("deviceId") == deviceId &&
        record.getString("approvalStatus") == "pairing" &&
        record.getString("bootstrapDigest") == bootstrapDigest &&
        routeMatchesRaw(record.getJSONObject("route"), rawRoute)
    }
    if (matches.size > 1) throw SovrelSecurityException("ssh_policy_invalid")
    return matches.firstOrNull()
  }

  private fun matchingRecords(
    gatewayId: String,
    deviceId: String,
    rawRoute: Map<*, *>,
  ): List<JSONObject> = indexRecords().filter { record ->
    record.getString("gatewayId") == gatewayId &&
      record.getString("deviceId") == deviceId &&
      record.getString("approvalStatus") == "approved" &&
      routeMatchesRaw(record.getJSONObject("route"), rawRoute)
  }

  private fun parseRoute(value: Any?, algorithmValue: Any?): RouteDescriptor {
    val route = value as? Map<*, *>
      ?: throw SovrelSecurityException("ssh_policy_invalid")
    val algorithm = (algorithmValue as? String)
      ?: (route["hostKeyAlgorithm"] as? String)
      ?: throw SovrelSecurityException("ssh_policy_invalid")
    val host = route["host"] as? String ?: throw SovrelSecurityException("ssh_policy_invalid")
    val port = integer(route["port"])
    val username = route["username"] as? String
      ?: throw SovrelSecurityException("ssh_policy_invalid")
    val fingerprint = route["hostKeyFingerprint"] as? String
      ?: throw SovrelSecurityException("ssh_policy_invalid")
    val mobilePort = integer(route["mobileProtocolPort"])
    if (
      !HOST.matches(host) ||
      host.contains("..") ||
      host == "localhost" ||
      host.endsWith(".localhost") ||
      host.startsWith("127.") ||
      host == "::1" ||
      port !in 1L..65_535L ||
      port == 8_060L ||
      !USERNAME.matches(username) ||
      !username.startsWith("sovrel-mobile-") ||
      username.lowercase() in DENIED_ACCOUNTS ||
      algorithm !in ALLOWED_ALGORITHMS ||
      !FINGERPRINT.matches(fingerprint) ||
      mobilePort !in 1_024L..65_535L ||
      mobilePort == 8_060L ||
      mobilePort == port
    ) {
      throw SovrelSecurityException("ssh_policy_invalid")
    }
    return RouteDescriptor(host, port.toInt(), username, algorithm, fingerprint, mobilePort.toInt())
  }

  private fun routeFromRecord(record: JSONObject): RouteDescriptor {
    val route = record.getJSONObject("route")
    return RouteDescriptor(
      route.getString("host"),
      route.getInt("port"),
      route.getString("username"),
      route.getString("hostKeyAlgorithm"),
      route.getString("hostKeyFingerprint"),
      route.getInt("mobileProtocolPort"),
    )
  }

  private fun routeJson(route: RouteDescriptor): JSONObject = JSONObject()
    .put("host", route.host)
    .put("port", route.port)
    .put("username", route.username)
    .put("hostKeyAlgorithm", route.algorithm)
    .put("hostKeyFingerprint", route.fingerprint)
    .put("mobileProtocolPort", route.mobileProtocolPort)

  private fun sameRoute(existing: JSONObject, candidate: RouteDescriptor): Boolean =
    existing.optString("host") == candidate.host &&
      existing.optInt("port") == candidate.port &&
      existing.optString("username") == candidate.username &&
      existing.optString("hostKeyAlgorithm") == candidate.algorithm &&
      existing.optString("hostKeyFingerprint") == candidate.fingerprint &&
      existing.optInt("mobileProtocolPort") == candidate.mobileProtocolPort

  private fun routeMatchesRaw(existing: JSONObject, raw: Map<*, *>): Boolean =
    existing.optString("host") == raw["host"] &&
      existing.optLong("port") == integer(raw["port"]) &&
      existing.optString("username") == raw["username"] &&
      existing.optString("hostKeyFingerprint") == raw["hostKeyFingerprint"] &&
      existing.optLong("mobileProtocolPort") == integer(raw["mobileProtocolPort"])

  private fun readSeed(keyHandle: String): ByteArray {
    validateKeyHandle(keyHandle)
    if (store.read(TOMBSTONE_KEY_PREFIX + keyHandle) != null) {
      throw SovrelSecurityException("ssh_credential_unavailable")
    }
    return store.readBytes(SEED_PREFIX + keyHandle)
      ?: throw SovrelSecurityException("ssh_credential_unavailable")
  }

  private fun lookupName(
    gatewayId: String,
    deviceId: String,
    route: RouteDescriptor,
    revision: Long,
    bootstrapDigest: String? = null,
  ): String {
    val fields = mutableListOf(
      gatewayId,
      deviceId,
      route.host,
      route.port.toString(),
      route.username,
      route.algorithm,
      route.fingerprint,
      route.mobileProtocolPort.toString(),
      revision.toString(),
    )
    if (revision == 0L) {
      val digest = bootstrapDigest
        ?: throw SovrelSecurityException("ssh_policy_invalid")
      if (!DIGEST.matches(digest)) {
        throw SovrelSecurityException("ssh_policy_invalid")
      }
      fields.add("pending-v1")
      fields.add(digest)
    }
    return LOOKUP_PREFIX + sha256Hex(fields.joinToString("\u0000"))
  }

  private fun readLookup(name: String): String? =
    store.read(name)?.optString("routeHandle")?.takeIf { it.isNotEmpty() }

  private fun writeLookup(name: String, routeHandle: String) {
    store.write(name, JSONObject().put("v", 1).put("routeHandle", routeHandle))
  }

  private fun readIndex(): JSONObject {
    val index = store.read(ROUTE_INDEX_KEY)
      ?: return JSONObject().put("v", 1).put("routes", JSONObject())
    if (index.optInt("v") != 1 || index.optJSONObject("routes") == null) {
      throw SovrelSecurityException("keystore_unavailable")
    }
    return index
  }

  private fun putIndexEntry(record: JSONObject) {
    val index = readIndex()
    val routes = index.getJSONObject("routes")
    routes.put(
      record.getString("routeHandle"),
      JSONObject()
        .put("gatewayId", record.getString("gatewayId"))
        .put("deviceId", record.getString("deviceId"))
        .put("keyHandle", record.getString("keyHandle"))
        .put("approvalStatus", record.getString("approvalStatus"))
        .put("bootstrapDigest", record.getString("bootstrapDigest")),
    )
    store.write(ROUTE_INDEX_KEY, index)
  }

  private fun removeIndexEntry(routeHandle: String) {
    val index = readIndex()
    val routes = index.getJSONObject("routes")
    if (!routes.has(routeHandle)) return
    routes.remove(routeHandle)
    store.write(ROUTE_INDEX_KEY, index)
  }

  private fun indexRecords(): List<JSONObject> {
    val routes = readIndex().getJSONObject("routes")
    return routes.keys().asSequence()
      .mapNotNull { handle -> store.read(ROUTE_PREFIX + handle) }
      .toList()
  }

  private fun routeTombstone(
    record: JSONObject,
    reason: String,
    now: Long,
    epoch: Long = readEpoch(),
  ): JSONObject =
    JSONObject()
      .put("v", 1)
      .put("kind", "route")
      .put("handle", record.optString("routeHandle"))
      .put("gatewayId", record.optString("gatewayId"))
      .put("deviceId", record.optString("deviceId"))
      .put("reason", reason)
      .put("revocationEpoch", epoch)
      .put("revokedAt", now)

  private fun keyTombstone(
    record: JSONObject,
    reason: String,
    now: Long,
    epoch: Long = readEpoch(),
  ): JSONObject =
    JSONObject()
      .put("v", 1)
      .put("kind", "key")
      .put("handle", record.optString("keyHandle"))
      .put("routeHandle", record.optString("routeHandle"))
      .put("gatewayId", record.optString("gatewayId"))
      .put("deviceId", record.optString("deviceId"))
      .put("reason", reason)
      .put("revocationEpoch", epoch)
      .put("revokedAt", now)

  private fun core(request: JSONObject): JSONObject = SovrelCoreNative.call(request)

  private fun requireId(value: Any?, prefix: String, pattern: Regex): String {
    val text = value as? String ?: throw SovrelSecurityException("ssh_policy_invalid")
    if (!text.startsWith(prefix) || !pattern.matches(text)) {
      throw SovrelSecurityException("ssh_policy_invalid")
    }
    return text
  }

  private fun validateRouteHandle(value: String) {
    if (!ROUTE_HANDLE.matches(value)) {
      throw SovrelSecurityException("invalid_opaque_handle")
    }
  }

  private fun validateKeyHandle(value: String) {
    if (!KEY_HANDLE.matches(value)) {
      throw SovrelSecurityException("invalid_opaque_handle")
    }
  }

  private fun integer(value: Any?): Long {
    val number = value as? Number
      ?: throw SovrelSecurityException("ssh_policy_invalid")
    val result = number.toLong()
    if (!number.toDouble().isFinite() || number.toDouble() != result.toDouble()) {
      throw SovrelSecurityException("ssh_policy_invalid")
    }
    return result
  }

  private fun positiveLong(value: Any?): Long {
    val result = integer(value)
    if (result <= 0) throw SovrelSecurityException("ssh_policy_invalid")
    return result
  }

  private fun nonNegativeLong(value: Any?): Long {
    val result = integer(value)
    if (result < 0) throw SovrelSecurityException("ssh_policy_invalid")
    return result
  }

  private fun routeIdFor(route: RouteDescriptor): String = sha256Hex(
    listOf(
      "ssh-route-v1",
      route.host,
      route.port.toString(),
      route.username,
      route.algorithm,
      route.fingerprint,
      route.mobileProtocolPort.toString(),
    ).joinToString("\u0000"),
  )

  private fun routeDigestFor(
    gatewayId: String,
    deviceId: String,
    routeId: String,
    revision: Long,
    bootstrapDigest: String,
    epoch: Long,
  ): String = sha256Hex(
    listOf(
      "ssh-approval-v1",
      gatewayId,
      deviceId,
      routeId,
      revision.toString(),
      bootstrapDigest,
      epoch.toString(),
    ).joinToString("\u0000"),
  )

  private fun promotionDigestFor(
    gatewayId: String,
    deviceId: String,
    routeId: String,
    keyHandle: String,
    routeDigest: String,
    grantRevision: Long,
  ): String = sha256Hex(
    listOf(
      "ssh-route-promotion-v1",
      gatewayId,
      deviceId,
      routeId,
      keyHandle,
      routeDigest,
      grantRevision.toString(),
    ).joinToString("\u0000"),
  )

  private fun promotionHandleFor(
    gatewayId: String,
    deviceId: String,
    routeId: String,
    keyHandle: String,
    grantRevision: Long,
    bootstrapDigest: String,
    routeDigest: String,
    epoch: Long,
  ): String {
    val digest = MessageDigest.getInstance("SHA-256")
      .digest(
        listOf(
          "ssh-route-promotion-handle-v1",
          gatewayId,
          deviceId,
          routeId,
          keyHandle,
          grantRevision.toString(),
          bootstrapDigest,
          routeDigest,
          epoch.toString(),
        ).joinToString("\u0000").toByteArray(Charsets.UTF_8),
      )
      .copyOfRange(0, 16)
    digest[6] = ((digest[6].toInt() and 0x0f) or 0x40).toByte()
    digest[8] = ((digest[8].toInt() and 0x3f) or 0x80).toByte()
    val hex = digest.joinToString("") { "%02x".format(it.toInt() and 0xff) }
    return "sshroute:v1:${hex.substring(0, 8)}-${hex.substring(8, 12)}-${hex.substring(12, 16)}-${hex.substring(16, 20)}-${hex.substring(20)}"
  }

  private fun validatePromotedRecord(
    record: JSONObject,
    gatewayId: String,
    deviceId: String,
    route: RouteDescriptor,
    bootstrapDigest: String,
    grantRevision: Long,
    routeDigest: String,
    epoch: Long,
    keyHandle: String,
    promotionDigest: String,
  ) {
    val routeHandle = record.optString("routeHandle")
    if (
      record.optInt("v") != 1 ||
      !ROUTE_HANDLE.matches(routeHandle) ||
      record.optString("gatewayId") != gatewayId ||
      record.optString("deviceId") != deviceId ||
      record.optString("bootstrapDigest") != bootstrapDigest ||
      record.optString("keyHandle") != keyHandle ||
      record.optString("approvalStatus") != "approved" ||
      record.optLong("approvalRevision") != grantRevision ||
      record.optString("routeDigest") != routeDigest ||
      record.optString("promotionDigest") != promotionDigest ||
      record.optLong("revocationEpoch") != epoch ||
      !sameRoute(record.getJSONObject("route"), route) ||
      store.read(TOMBSTONE_ROUTE_PREFIX + routeHandle) != null ||
      store.read(TOMBSTONE_KEY_PREFIX + keyHandle) != null
    ) {
      throw SovrelSecurityException("ssh_key_provisioning_conflict")
    }
  }

  private fun readEpoch(): Long {
    val record = store.read(REVOCATION_EPOCH_KEY)
      ?: return 0L
    if (record.optInt("v") != 1 || record.optLong("epoch") < 0) {
      throw SovrelSecurityException("keystore_unavailable")
    }
    return record.getLong("epoch")
  }

  private fun advanceEpoch(): Long {
    val next = readEpoch().let {
      if (it == Long.MAX_VALUE) throw SovrelSecurityException("keystore_unavailable")
      it + 1
    }
    store.write(REVOCATION_EPOCH_KEY, JSONObject().put("v", 1).put("epoch", next))
    if (readEpoch() != next) {
      throw SovrelSecurityException("keystore_unavailable")
    }
    return next
  }

  private fun sha256Hex(value: String): String =
    MessageDigest.getInstance("SHA-256")
      .digest(value.toByteArray(Charsets.UTF_8))
      .joinToString("") { "%02x".format(it.toInt() and 0xff) }

  private data class RouteDescriptor(
    val host: String,
    val port: Int,
    val username: String,
    val algorithm: String,
    val fingerprint: String,
    val mobileProtocolPort: Int,
  )

  companion object {
    private const val POLICY_VERSION = "ssh-direct-policy-v1"
    private const val ROUTE_PREFIX = "ssh.v1.route."
    private const val SEED_PREFIX = "ssh.v1.seed."
    private const val LOOKUP_PREFIX = "ssh.v1.lookup."
    private const val ROUTE_INDEX_KEY = "ssh.v1.route.index"
    private const val REVOCATION_EPOCH_KEY = "ssh.v1.revocation.epoch"
    private const val REVOCATION_JOURNAL_KEY = "ssh.v1.revocation.journal"
    private const val TOMBSTONE_ROUTE_PREFIX = "ssh.v1.tombstone.route."
    private const val TOMBSTONE_KEY_PREFIX = "ssh.v1.tombstone.key."
    private val UUID_PATTERN = "[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}"
    private val ROUTE_HANDLE = Regex("^sshroute:v1:$UUID_PATTERN$")
    private val KEY_HANDLE = Regex("^sshkey:v1:$UUID_PATTERN$")
    private val TUNNEL_HANDLE = Regex("^sshfwd:v1:[A-Za-z0-9_-]{8,96}$")
    private val GATEWAY_ID = Regex("^gw:v1:$UUID_PATTERN$")
    private val DEVICE_ID = Regex("^dev:v1:$UUID_PATTERN$")
    private val DIGEST = Regex("^[0-9a-f]{64}$")
    private val HOST = Regex("^[A-Za-z0-9][A-Za-z0-9.:-]{0,252}$")
    private val USERNAME = Regex("^[A-Za-z][A-Za-z0-9._-]{2,63}$")
    private val FINGERPRINT = Regex("^SHA256:[A-Za-z0-9+/]{43}$")
    private val PUBLIC_KEY = Regex("^ssh-ed25519 [A-Za-z0-9+/]{68}$")
    private val ALLOWED_ALGORITHMS = setOf(
      "ssh-ed25519",
      "ecdsa-sha2-nistp256",
      "ecdsa-sha2-nistp384",
      "rsa-sha2-512",
      "rsa-sha2-256",
    )
    private val DENIED_ACCOUNTS = setOf(
      "administrator",
      "admin",
      "root",
      "system",
      "guest",
      "defaultaccount",
      "wdagutilityaccount",
    )
  }
}
