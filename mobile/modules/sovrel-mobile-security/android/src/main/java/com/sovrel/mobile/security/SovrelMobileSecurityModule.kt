package com.sovrel.mobile.security

import android.util.Base64
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import org.json.JSONArray
import org.json.JSONObject
import java.security.SecureRandom
import java.util.UUID

class SovrelMobileSecurityModule : Module() {
  private val secureRandom = SecureRandom()
  private val relayTransport = SovrelRelayTransport()
  private val sshLock = Any()

  private val store: SovrelNativeStore
    get() {
      val nativeStore = SovrelNativeStore(
        requireNotNull(appContext.reactContext) { "React context unavailable" },
      )
      recoverPendingRevocation(nativeStore)
      SovrelSshRouteStore(nativeStore).retryPendingRevocations(System.currentTimeMillis())
      return nativeStore
    }

  private fun recoverPendingRevocation(nativeStore: SovrelNativeStore) {
    val marker = nativeStore.read(PENDING_REVOKE_KEY) ?: return
    val pendingEpoch = marker.optLong("revocationEpoch").takeIf { it > 0 }
    var coreFailure: Throwable? = null
    try {
      SovrelCoreNative.call(JSONObject().put("op", "revoke_identity"))
    } catch (error: Throwable) {
      coreFailure = error
    }
    try {
      nativeStore.clear()
      if (pendingEpoch != null) {
        SovrelSshRouteStore(nativeStore).restoreRevocationEpoch(pendingEpoch)
      }
    } catch (_: Throwable) {
      throw SovrelSecurityException("keystore_unavailable")
    }
    if (coreFailure != null) {
      try {
        nativeStore.write(PENDING_REVOKE_KEY, marker)
      } catch (_: Throwable) {
        throw SovrelSecurityException("keystore_unavailable")
      }
      throw SovrelSecurityException("native_security_unavailable")
    }
  }

  override fun definition() = ModuleDefinition {
    Name("SovrelMobileSecurity")
    Constant("contractVersion") { 1 }

    AsyncFunction("getCapabilities") {
      val nativeStore = store
      SovrelCoreNative.call(
        JSONObject()
          .put("op", "hash_canonical")
          .put("value", JSONObject()),
      )
      mapOf(
        "contractVersion" to 1,
        "hardwareBacked" to false,
        "biometricRequired" to false,
        "keyProtection" to KEY_PROTECTION,
        "wrappingKeySecurityLevel" to nativeStore.wrappingKeySecurityLevel,
        "wrappingKeyHardwareBacked" to nativeStore.wrappingKeyHardwareBacked,
        "fallbackLabel" to "ed25519-x25519-software-keystore-wrapped",
        "secureEnrollmentStorage" to true,
        "enrollmentTransport" to "relay-mobile-protocol-v1",
        "secureCredentialStorage" to true,
        "credentialIssuance" to "native-derived",
        "noiseState" to "native-memory-handle",
        "noiseAuditStatus" to "prototype-unreviewed",
      )
    }

    AsyncFunction("getOrCreateDeviceIdentity") { input: Map<String, Any?> ->
      identityView(displayLabel(input))
    }

    AsyncFunction("verifyGatewayIdentity") { input: Map<String, Any?> ->
      val publicBundle = input["publicBundle"] as? Map<*, *>
        ?: throw SovrelSecurityException("gateway_verification_failed")
      val expected = input["expectedFingerprint"] as? String
        ?: throw SovrelSecurityException("gateway_verification_failed")
      core(
        JSONObject()
          .put("op", "verify_gateway")
          .put("publicBundle", jsonValue(publicBundle))
          .put("expectedFingerprint", expected),
      )
      null
    }

    AsyncFunction("beginPairingEnrollment") { input: Map<String, Any?> ->
      beginPairingEnrollment(input)
    }

    AsyncFunction("probePairing") { input: Map<String, Any?> ->
      probePairing(input)
    }

    AsyncFunction("applyPairingDecision") { input: Map<String, Any?> ->
      synchronized(sshLock) { applyPairingDecision(input) }
      null
    }

    AsyncFunction("markPairingSubmitted") { requestId: String ->
      markPairingSubmitted(requestId)
      null
    }

    AsyncFunction("getRelayCredentialStatus") { input: Map<String, Any?> ->
      relayCredentialStatus(input)
    }

    AsyncFunction("applyRelayCredentialRefresh") { input: Map<String, Any?> ->
      applyRelayCredentialRefresh(input)
      null
    }

    AsyncFunction("revokeDevice") { input: Map<String, Any?> ->
      synchronized(sshLock) { revokeDevice(input) }
      null
    }

    AsyncFunction("relayOpen") { input: Map<String, Any?> ->
      relayOpen(input)
    }

    AsyncFunction("relaySend") { handleId: String, frame: ByteArray ->
      relayTransport.send(handleId, frame)
      null
    }

    AsyncFunction("relayPoll") { handleId: String, timeoutMs: Int ->
      val poll = relayTransport.poll(handleId, timeoutMs)
      when (poll.kind) {
        "frame" -> mapOf(
          "kind" to "frame",
          "bytes" to requireNotNull(poll.bytes).map { it.toInt() and 0xff },
        )
        "closed" -> mapOf(
          "kind" to "closed",
          "code" to poll.code,
          "reason" to poll.reason,
        )
        else -> mapOf("kind" to "timeout")
      }
    }

    AsyncFunction("relayClose") { handleId: String, code: Int, reason: String ->
      relayTransport.close(handleId, code, reason)
      null
    }

    AsyncFunction("e2eeStartInitiator") { input: Map<String, Any?> ->
      e2eeStartInitiator(input)
    }

    AsyncFunction("e2eeCreateInitiatorMessage") { handleId: String ->
      e2eeHandleCall("e2ee_create_initiator_message", handleId)
    }

    AsyncFunction("e2eeAcceptResponderMessage") { handleId: String, responderMessage: ByteArray ->
      core(
        JSONObject()
          .put("op", "e2ee_accept_responder_message")
          .put("handleId", handleId)
          .put("frame", base64(responderMessage)),
      )
      null
    }

    AsyncFunction("e2eeFinishInitiator") {
      handleId: String, expectedGatewayStaticPublicKey: ByteArray ->
      if (expectedGatewayStaticPublicKey.size != 32) {
        throw SovrelSecurityException("identity_mismatch")
      }
      core(
        JSONObject()
          .put("op", "e2ee_finish")
          .put("handleId", handleId),
      )
      null
    }

    AsyncFunction("e2eeSeal") { handleId: String, payload: ByteArray ->
      e2eeBytesCall("e2ee_seal", handleId, "payload", payload)
    }

    AsyncFunction("e2eeOpen") { handleId: String, ciphertext: ByteArray ->
      e2eeBytesCall("e2ee_open", handleId, "frame", ciphertext)
    }

    AsyncFunction("e2eeClose") { handleId: String ->
      e2eeHandleCall("e2ee_close", handleId)
      null
    }

    AsyncFunction("sshRoutePrepare") { input: Map<String, Any?> ->
      synchronized(sshLock) {
        SovrelSshRuntime(store).routePrepare(input, System.currentTimeMillis())
      }
    }

    AsyncFunction("sshRouteAuthorize") { input: Map<String, Any?> ->
      synchronized(sshLock) { SovrelSshRuntime(store).routeAuthorize(input) }
    }

    AsyncFunction("sshRoutesRevoke") { input: Map<String, Any?> ->
      synchronized(sshLock) {
        SovrelSshRuntime(store).routesRevoke(input, System.currentTimeMillis())
      }
      null
    }

    AsyncFunction("sshKeyExport") { input: Map<String, Any?> ->
      synchronized(sshLock) { SovrelSshRuntime(store).keyExport(input) }
    }

    AsyncFunction("sshKeyRotate") { input: Map<String, Any?> ->
      synchronized(sshLock) {
        SovrelSshRuntime(store).keyRotate(input, System.currentTimeMillis())
      }
    }

    AsyncFunction("sshKeyRevoke") { input: Map<String, Any?> ->
      synchronized(sshLock) {
        SovrelSshRuntime(store).keyRevoke(input, System.currentTimeMillis())
      }
      null
    }

    AsyncFunction("sshOpenFixedForward") { input: Map<String, Any?> ->
      synchronized(sshLock) { SovrelSshRuntime(store).openFixedForward(input) }
    }

    AsyncFunction("sshPoll") { handleId: String, timeoutMs: Int ->
      SovrelSshRuntime.poll(handleId, timeoutMs)
    }

    AsyncFunction("sshSend") { handleId: String, frame: ByteArray ->
      SovrelSshRuntime.send(handleId, frame)
      null
    }

    AsyncFunction("sshClose") { handleId: String ->
      SovrelSshRuntime.close(handleId)
      null
    }
  }

  private fun identityView(displayLabel: String): Map<String, Any?> {
    val nativeStore = store
    val record = nativeStore.read(IDENTITY_KEY) ?: createIdentityRecord(nativeStore, displayLabel)
    if (record.optString("displayLabel") != displayLabel) {
      record.put("displayLabel", displayLabel)
      nativeStore.write(IDENTITY_KEY, record)
    }
    val handleId = record.getString("keyHandle")
    val rootSeed = record.getString("rootSeed")
    val derived = try {
      core(
        JSONObject()
          .put("op", "register_identity")
          .put("handleId", handleId)
          .put("rootSeed", rootSeed)
          .put("deviceId", record.getString("deviceId"))
          .put("keyEpoch", record.getLong("keyEpoch"))
          .put("createdAt", record.getLong("createdAt")),
      )
    } finally {
      record.remove("rootSeed")
    }
    return mapOf(
      "deviceId" to record.getString("deviceId"),
      "platform" to "android",
      "displayLabel" to displayLabel,
      "publicBundle" to mapOf(
        "version" to "device-public-bundle-v1",
        "deviceId" to record.getString("deviceId"),
        "ed25519PublicKey" to derived.getString("ed25519PublicKey"),
        "x25519PublicKey" to derived.getString("x25519PublicKey"),
        "signingAlgorithm" to "Ed25519",
        "encryptionAlgorithm" to "X25519",
        "keyEpoch" to record.getLong("keyEpoch"),
        "createdAt" to record.getLong("createdAt"),
      ),
      "keyFingerprint" to derived.getString("keyFingerprint"),
      "hardwareBacked" to false,
      "biometricRequired" to false,
      "keyProtection" to KEY_PROTECTION,
      "keyHandle" to mapOf(
        "kind" to "opaque-key-handle",
        "id" to handleId,
      ),
    )
  }

  private fun createIdentityRecord(
    nativeStore: SovrelNativeStore,
    displayLabel: String,
  ): JSONObject {
    val seed = ByteArray(32).also(secureRandom::nextBytes)
    val record = JSONObject()
      .put("v", 1)
      .put("deviceId", "dev:v1:${UUID.randomUUID()}")
      .put("keyHandle", "keyh:v1:${UUID.randomUUID()}")
      .put("keyEpoch", 1L)
      .put("createdAt", System.currentTimeMillis())
      .put("displayLabel", displayLabel)
      .put("rootSeed", base64(seed))
    seed.fill(0)
    nativeStore.write(IDENTITY_KEY, record)
    return record
  }

  private fun beginPairingEnrollment(input: Map<String, Any?>): Map<String, Any?> {
    val nativeStore = store
    val storedIdentity = nativeStore.read(IDENTITY_KEY)
    val identity = identityView(
      storedIdentity?.optString("displayLabel")?.takeIf { it.isNotBlank() }
        ?: displayLabel(input),
    )
    val bootstrap = input["bootstrap"] as? Map<*, *>
      ?: throw SovrelSecurityException("enrollment_rejected")
    val gateway = bootstrap["gateway"] as? Map<*, *>
      ?: throw SovrelSecurityException("enrollment_rejected")
    val gatewayBundle = gateway["publicBundle"] as? Map<*, *>
      ?: throw SovrelSecurityException("enrollment_rejected")
    val routes = bootstrap["routes"] as? List<*>
      ?: throw SovrelSecurityException("enrollment_rejected")
    val requestedGrants = input["requestedGrants"] as? List<*>
      ?: throw SovrelSecurityException("enrollment_rejected")
    val keyHandle = input["keyHandle"] as? Map<*, *>
    if (keyHandle?.get("id") != (identity["keyHandle"] as Map<*, *>)["id"]) {
      throw SovrelSecurityException("invalid_opaque_handle")
    }
    if (gatewayBundle["gatewayId"] != gateway["id"] || gateway["keyFingerprint"] !is String) {
      throw SovrelSecurityException("gateway_verification_failed")
    }
    core(
      JSONObject()
        .put("op", "verify_gateway")
        .put("publicBundle", jsonValue(gatewayBundle))
        .put("expectedFingerprint", gateway["keyFingerprint"]),
    )
    val bootstrapJson = jsonValue(bootstrap)
    val digestResult = core(
      JSONObject()
        .put("op", "hash_canonical")
        .put("value", bootstrapJson),
    )
    val digest = digestResult.getString("digest")
    val grantsDigest = core(
      JSONObject()
        .put("op", "hash_mobile_grants")
        .put("grants", jsonValue(requestedGrants)),
    ).getString("digest")
    val current = nativeStore.read(ENROLLMENT_CURRENT_KEY)
    if (
      current != null &&
      current.optString("bootstrapDigest") == digest &&
      current.optString("requestedGrantsDigest") == grantsDigest &&
      current.optString("keyFingerprint") == identity["keyFingerprint"] &&
      current.optString("status") == "pending_owner_confirmation" &&
      current.optString("transportState") in setOf("prepared_not_submitted", "submitted")
    ) {
      val existingId = current.getString("requestId")
      nativeStore.write(ENROLLMENT_PREFIX + existingId, current)
      return receipt(current)
    }
    val requestUuid = core(JSONObject().put("op", "random_uuid")).getString("uuid")
    val requestId = "mpr:v1:$requestUuid"
    val submittedAt = System.currentTimeMillis()
    val nonceBytes = ByteArray(32).also(secureRandom::nextBytes)
    val nonce = base64(nonceBytes)
    nonceBytes.fill(0)
    val signing = core(
      JSONObject()
        .put("op", "sign_mobile_pairing_enrollment")
        .put("handleId", (identity["keyHandle"] as Map<*, *>)["id"])
        .put("gatewayId", gateway["id"])
        .put("gatewayFingerprint", gateway["keyFingerprint"])
        .put("intentId", bootstrap["intentId"])
        .put("pairingCode", bootstrap["pairingCode"])
        .put("requestedGrants", jsonValue(requestedGrants))
        .put("nonce", nonce)
        .put("issuedAt", submittedAt),
    )
    val signature = signing.getString("signature")
    val record = JSONObject()
      .put("status", "pending_owner_confirmation")
      .put("requestId", requestId)
      .put("keyFingerprint", identity["keyFingerprint"])
      .put("displayLabel", identity["displayLabel"])
      .put("bootstrapDigest", digest)
      .put("requestedGrantsDigest", grantsDigest)
      .put("submittedAt", submittedAt)
      .put("nonce", nonce)
      .put("enrollmentSignature", signature)
      .put("pairingCode", bootstrap["pairingCode"])
      .put("gatewayId", gateway["id"])
      .put("gatewayFingerprint", gateway["keyFingerprint"])
      .put("gatewayEd25519PublicKey", gatewayBundle["ed25519PublicKey"])
      .put("gatewayKeyEpoch", gatewayBundle["keyEpoch"])
      .put("gatewayExpiresAt", (bootstrap["expiresAt"] as Number).toLong())
      .put("deviceId", identity["deviceId"])
      .put("deviceKeyEpoch", (identity["publicBundle"] as Map<*, *>)["keyEpoch"])
      .put("requestedGrants", jsonValue(requestedGrants))
      .put("requestedRoutes", jsonValue(routes))
      .put("signature", signing.getString("signature"))
      .put("transportState", "prepared_not_submitted")
    nativeStore.write(ENROLLMENT_PREFIX + requestId, record)
    nativeStore.write(ENROLLMENT_CURRENT_KEY, record)
    return receipt(record)
  }

  private fun probePairing(input: Map<String, Any?>): Map<String, Any?> {
    val requestId = input["requestId"] as? String
      ?: throw SovrelSecurityException("enrollment_rejected")
    val record = store.read(ENROLLMENT_PREFIX + requestId)
      ?: throw SovrelSecurityException("enrollment_rejected")
    val bootstrap = input["bootstrap"] as? Map<*, *>
      ?: throw SovrelSecurityException("enrollment_rejected")
    val expectedDigest = core(
      JSONObject()
        .put("op", "hash_canonical")
        .put("value", jsonValue(bootstrap)),
    ).getString("digest")
    if (expectedDigest != record.optString("bootstrapDigest")) {
      throw SovrelSecurityException("enrollment_rejected")
    }
    val status = record.optString("status")
    if (status != "approved") return mapOf("requestId" to requestId, "status" to status)
    return mapOf(
      "requestId" to requestId,
      "status" to "approved",
      "approvedGrants" to SovrelCoreNative.kotlinValue(record.optJSONArray("approvedGrants")),
      "approvedRoutes" to SovrelCoreNative.kotlinValue(record.optJSONArray("approvedRoutes")),
      "grantRevision" to record.optLong("grantRevision").takeIf { it > 0 },
      "capabilitySetDigest" to record.optString("capabilitySetDigest").takeIf { it.isNotBlank() },
      "decidedAt" to record.optLong("decidedAt").takeIf { it > 0 },
    ).filterValues { it != null }
  }

  private fun markPairingSubmitted(requestId: String) {
    val nativeStore = store
    val record = nativeStore.read(ENROLLMENT_PREFIX + requestId)
      ?: throw SovrelSecurityException("enrollment_rejected")
    if (record.optString("transportState") == "submitted") return
    if (
      record.optString("status") != "pending_owner_confirmation" ||
      record.optString("transportState") != "prepared_not_submitted"
    ) {
      throw SovrelSecurityException("enrollment_rejected")
    }
    record.put("transportState", "submitted")
    persistEnrollment(nativeStore, requestId, record)
  }

  private fun applyPairingDecision(input: Map<String, Any?>): Map<String, Any?> {
    val requestId = input["requestId"] as? String
      ?: throw SovrelSecurityException("enrollment_rejected")
    val nativeStore = store
    val record = nativeStore.read(ENROLLMENT_PREFIX + requestId)
      ?: throw SovrelSecurityException("enrollment_rejected")
    val decision = input["decision"] as? Map<*, *>
      ?: throw SovrelSecurityException("enrollment_rejected")
    val signature = input["signature"] as? String
      ?: throw SovrelSecurityException("enrollment_rejected")
    val decisionJson = jsonValue(decision) as JSONObject
    if (
      decisionJson.optString("requestId") != requestId ||
      decisionJson.optString("gatewayId") != record.optString("gatewayId") ||
      decisionJson.optString("bootstrapDigest") != record.optString("bootstrapDigest") ||
      decisionJson.optString("deviceId") != record.optString("deviceId") ||
      decisionJson.optLong("deviceKeyEpoch") != record.optLong("deviceKeyEpoch")
    ) {
      throw SovrelSecurityException("enrollment_rejected")
    }
    val verified = try {
      core(
        JSONObject()
          .put("op", "verify_pairing_decision")
          .put("gatewayEd25519PublicKey", record.getString("gatewayEd25519PublicKey"))
          .put("decision", decisionJson)
          .put("signature", signature)
          .put("currentStatus", record.getString("status"))
          .put("requestedGrants", record.getJSONArray("requestedGrants"))
          .put("requestedRoutes", record.getJSONArray("requestedRoutes"))
          .put("expectedGatewayId", record.getString("gatewayId"))
          .put("expectedRequestId", requestId)
          .put("expectedBootstrapDigest", record.getString("bootstrapDigest"))
          .put("expectedDeviceId", record.getString("deviceId"))
          .put("expectedDeviceKeyEpoch", record.getLong("deviceKeyEpoch"))
          .put("now", System.currentTimeMillis()),
      )
    } catch (_: Throwable) {
      throw SovrelSecurityException("enrollment_rejected")
    }
    if (verified.optBoolean("idempotent")) {
      if (
        record.optString("lastDecisionDigest") !=
        verified.getString("decisionDigest")
      ) {
        throw SovrelSecurityException("enrollment_rejected")
      }
      return mapOf("requestId" to requestId, "status" to record.getString("status"))
    }
    val status = verified.getString("status")
    if (status == "approved") {
      val now = System.currentTimeMillis()
      SovrelSshRouteStore(nativeStore).promoteApproved(
        record.getString("deviceId"),
        record.getString("gatewayId"),
        record.getString("deviceId"),
        record.getString("bootstrapDigest"),
        SovrelCoreNative.kotlinValue(decisionJson.getJSONArray("approvedRoutes")) as? List<*> ?: emptyList<Any>(),
        decisionJson.getLong("grantRevision"),
        now,
      )
      val credentialStore = SovrelRelayCredentialStore(nativeStore)
      credentialStore.removeCredentials(record)
      val approvedRoutes = decisionJson.getJSONArray("approvedRoutes")
      credentialStore.storeApprovedCredentials(record, decisionJson, approvedRoutes)
      record.put("approvedGrants", decisionJson.getJSONArray("approvedGrants"))
      record.put("approvedRoutes", approvedRoutes)
      record.put("grantRevision", decisionJson.getLong("grantRevision"))
      record.put("capabilitySetDigest", decisionJson.getString("capabilitySetDigest"))
      record.put("decidedAt", decisionJson.getLong("issuedAt"))
      record.put("credentialExpiresAt", expiresAt)
    } else {
      SovrelSshRouteStore(nativeStore).revokePendingForPairing(
        record.getString("deviceId"),
        record.getString("gatewayId"),
        record.getString("deviceId"),
        record.getString("bootstrapDigest"),
        System.currentTimeMillis(),
      )
      SovrelRelayCredentialStore(nativeStore).removeCredentials(record)
    }
    record.put("status", status)
    record.put("transportState", status)
    record.put("lastDecisionDigest", verified.getString("decisionDigest"))
    record.remove("pairingCode")
    persistEnrollment(nativeStore, requestId, record)
    return mapOf("requestId" to requestId, "status" to status)
  }

  private fun persistEnrollment(
    nativeStore: SovrelNativeStore,
    requestId: String,
    record: JSONObject,
  ) {
    nativeStore.write(ENROLLMENT_PREFIX + requestId, record)
    val current = nativeStore.read(ENROLLMENT_CURRENT_KEY)
    if (current?.optString("requestId") == requestId) {
      nativeStore.write(ENROLLMENT_CURRENT_KEY, record)
    }
  }

  private fun relayOpen(input: Map<String, Any?>): Map<String, Any?> {
    val origin = input["origin"] as? String
      ?: throw SovrelSecurityException("protocol_error")
    val routeId = input["routeId"] as? String
      ?: throw SovrelSecurityException("protocol_error")
    val deviceId = input["deviceId"] as? String
      ?: throw SovrelSecurityException("protocol_error")
    val timeoutMs = (input["joinTimeoutMs"] as? Number)?.toLong() ?: 8_000L
    val nativeStore = store
    val credential = SovrelRelayCredentialStore(nativeStore).resolveCredential(
      origin,
      routeId,
      deviceId,
      System.currentTimeMillis(),
    )
    val accepted = try {
      relayTransport.open(origin, routeId, credential, timeoutMs)
    } finally {
      credential.fill(0)
    }
    return mapOf(
      "handleId" to accepted.handleId,
      "connectionId" to accepted.connectionId,
      "maxFrameBytes" to accepted.maxFrameBytes,
      "maxQueuedBytes" to accepted.maxQueuedBytes,
    )
  }

  private fun relayCredentialStatus(input: Map<String, Any?>): Map<String, Any?> {
    val routeId = input["routeId"] as? String
      ?: throw SovrelSecurityException("protocol_error")
    val deviceId = input["deviceId"] as? String
      ?: throw SovrelSecurityException("protocol_error")
    return SovrelRelayCredentialStore(store).status(
      routeId,
      deviceId,
      System.currentTimeMillis(),
    )
  }

  private fun applyRelayCredentialRefresh(input: Map<String, Any?>) {
    val routeId = input["routeId"] as? String
      ?: throw SovrelSecurityException("enrollment_rejected")
    val deviceId = input["deviceId"] as? String
      ?: throw SovrelSecurityException("enrollment_rejected")
    val decision = input["decision"] as? Map<*, *>
      ?: throw SovrelSecurityException("enrollment_rejected")
    val signature = input["signature"] as? String
      ?: throw SovrelSecurityException("enrollment_rejected")
    val descriptor = jsonValue(decision) as JSONObject
    SovrelRelayCredentialStore(store).applyRefresh(
      routeId,
      descriptor,
      signature,
      deviceId,
      System.currentTimeMillis(),
    )
  }

  private fun revokeDevice(input: Map<String, Any?>) {
    val nativeStore = store
    val current = nativeStore.read(IDENTITY_KEY)
    val requested = input["deviceId"] as? String
    if (requested != null) {
      if (current == null) throw SovrelSecurityException("identity_unavailable")
      if (requested != current.optString("deviceId")) {
        throw SovrelSecurityException("device_identity_mismatch")
      }
    }
    val marker = JSONObject().put(
      "deviceId",
      current?.optString("deviceId") ?: requested ?: "",
    )
    var storeFailure: Throwable? = null
    var coreFailure: Throwable? = null
    var sshRevocationEpoch: Long? = null
    val sshDeviceId = current?.optString("deviceId")?.takeIf { it.isNotEmpty() }
      ?: requested
      ?: ""
    if (sshDeviceId.isNotEmpty()) {
      try {
        sshRevocationEpoch = SovrelSshRouteStore(nativeStore).beginDeviceRevocation(
          sshDeviceId,
          System.currentTimeMillis(),
        )
      } catch (error: Throwable) {
        storeFailure = error
      }
    }
    if (sshRevocationEpoch != null) {
      marker.put("revocationEpoch", sshRevocationEpoch)
    }
    try {
      nativeStore.write(PENDING_REVOKE_KEY, marker)
    } catch (error: Throwable) {
      storeFailure = error
    }
    try {
      core(JSONObject().put("op", "revoke_identity"))
    } catch (error: Throwable) {
      coreFailure = error
    }
    try {
      nativeStore.clear()
      if (sshRevocationEpoch != null) {
        SovrelSshRouteStore(nativeStore).restoreRevocationEpoch(sshRevocationEpoch)
      }
    } catch (error: Throwable) {
      if (storeFailure == null) storeFailure = error
    }
    if (coreFailure != null) {
      try {
        nativeStore.write(PENDING_REVOKE_KEY, marker)
      } catch (error: Throwable) {
        if (storeFailure == null) storeFailure = error
      }
    }
    if (storeFailure != null) throw SovrelSecurityException("keystore_unavailable")
    if (coreFailure != null) throw SovrelSecurityException("native_security_unavailable")
  }

  private fun e2eeStartInitiator(input: Map<String, Any?>): String {
    val storedLabel = store.read(IDENTITY_KEY)?.optString("displayLabel")
      ?.takeIf { it.isNotBlank() }
      ?: "Sovrel Mobile"
    val identity = identityView(storedLabel)
    val keyHandle = input["keyHandle"] as? Map<*, *>
    val handleId = keyHandle?.get("id") as? String
      ?: throw SovrelSecurityException("invalid_opaque_handle")
    val expectedHandleId = (identity["keyHandle"] as Map<*, *>)["id"]
    if (handleId != expectedHandleId) throw SovrelSecurityException("invalid_opaque_handle")
    val gatewayKey = byteInput(input["gatewayX25519PublicKey"])
      ?: throw SovrelSecurityException("invalid_binding")
    val binding = input["binding"] as? Map<*, *>
      ?: throw SovrelSecurityException("invalid_binding")
    val route = binding["route"] as? Map<*, *>
      ?: throw SovrelSecurityException("invalid_binding")
    val capabilityDigest = byteInput(binding["capabilitySetDigest"])
      ?: throw SovrelSecurityException("invalid_binding")
    val bootstrapDigest = byteInput(binding["bootstrapDigest"])
      ?: throw SovrelSecurityException("invalid_binding")
    val connectionNonce = byteInput(binding["connectionNonce"])
      ?: throw SovrelSecurityException("invalid_binding")
    val coreRoute = when (route["kind"] as? String) {
      "relay" -> JSONObject().put("kind", "relay").put("routeId", route["routeId"])
      "ssh" -> JSONObject()
        .put("kind", "ssh")
        .put("host", route["host"])
        .put("port", route["port"])
        .put("username", route["username"])
        .put("hostKeyFingerprint", route["hostKeyFingerprint"])
        .put("mobileProtocolPort", route["mobileProtocolPort"])
      "p2p" -> {
        if (route["bindingVersion"] != "p2p-binding-v1") {
          throw SovrelSecurityException("invalid_binding")
        }
        val digest = hexDigestInput(route["p2pBindingDigest"])
          ?: throw SovrelSecurityException("invalid_binding")
        JSONObject().put("kind", "p2p").put("p2pBindingDigest", base64(digest))
      }
      else -> throw SovrelSecurityException("invalid_binding")
    }
    val coreBinding = JSONObject()
      .put("protocol", binding["protocol"])
      .put("protocolVersion", binding["protocolVersion"])
      .put("gatewayId", binding["gatewayId"])
      .put("deviceId", binding["deviceId"])
      .put("gatewayKeyEpoch", binding["gatewayKeyEpoch"])
      .put("deviceKeyEpoch", binding["deviceKeyEpoch"])
      .put("capabilitySetDigest", base64(capabilityDigest))
      .put("bootstrapDigest", base64(bootstrapDigest))
      .put("connectionNonce", base64(connectionNonce))
      .put("route", coreRoute)
    return core(
      JSONObject()
        .put("op", "e2ee_start")
        .put("keyHandle", handleId)
        .put("gatewayX25519PublicKey", base64(gatewayKey))
        .put("binding", coreBinding),
    ).getString("handleId")
  }

  private fun e2eeHandleCall(operation: String, handleId: String): List<Int> {
    val result = core(JSONObject().put("op", operation).put("handleId", handleId))
    if (!result.has("bytes")) return emptyList()
    return decodeBase64(result.getString("bytes")).map { it.toInt() and 0xff }
  }

  private fun e2eeBytesCall(
    operation: String,
    handleId: String,
    field: String,
    bytes: ByteArray,
  ): List<Int> {
    val result = core(
      JSONObject()
        .put("op", operation)
        .put("handleId", handleId)
        .put(field, base64(bytes)),
    )
    return decodeBase64(result.getString("bytes")).map { it.toInt() and 0xff }
  }

  private fun core(request: JSONObject): JSONObject = SovrelCoreNative.call(request)

  private fun receipt(record: JSONObject): Map<String, Any?> = mapOf(
    "requestId" to record.getString("requestId"),
    "keyFingerprint" to record.getString("keyFingerprint"),
    "displayLabel" to record.getString("displayLabel"),
    "status" to record.getString("status"),
    "transportState" to record.getString("transportState"),
    "nonce" to record.getString("nonce"),
    "enrollmentSignature" to record.getString("enrollmentSignature"),
    "bootstrapDigest" to record.getString("bootstrapDigest"),
    "submittedAt" to record.getLong("submittedAt"),
  )

  private fun displayLabel(input: Map<String, Any?>): String {
    val raw = input["displayLabel"] as? String ?: "Sovrel Mobile"
    return raw.trim().takeIf { it.isNotEmpty() && it.length <= 120 } ?: "Sovrel Mobile"
  }

  private fun byteInput(value: Any?): ByteArray? = when (value) {
    is ByteArray -> value
    is Array<*> -> value.map { (it as Number).toInt().toByte() }.toByteArray()
    is List<*> -> value.map { (it as Number).toInt().toByte() }.toByteArray()
    else -> null
  }

  private fun hexDigestInput(value: Any?): ByteArray? {
    val text = value as? String ?: return null
    if (text.length != 64) return null
    fun nibble(character: Char): Int? = when (character) {
      in '0'..'9' -> character - '0'
      in 'a'..'f' -> character - 'a' + 10
      else -> null
    }
    val bytes = ByteArray(32)
    for (index in bytes.indices) {
      val high = nibble(text[index * 2]) ?: return null
      val low = nibble(text[index * 2 + 1]) ?: return null
      bytes[index] = ((high shl 4) or low).toByte()
    }
    return if (bytes.any { it != 0.toByte() }) bytes else null
  }

  private fun jsonValue(value: Any?): Any = when (value) {
    is Map<*, *> -> JSONObject().also { objectValue ->
      value.forEach { (key, child) ->
        if (key is String) objectValue.put(key, jsonValue(child))
      }
    }
    is List<*> -> JSONArray().also { arrayValue ->
      value.forEach { arrayValue.put(jsonValue(it)) }
    }
    is Array<*> -> JSONArray().also { arrayValue ->
      value.forEach { arrayValue.put(jsonValue(it)) }
    }
    else -> value ?: JSONObject.NULL
  }

  private fun base64(bytes: ByteArray): String =
    Base64.encodeToString(bytes, Base64.URL_SAFE or Base64.NO_WRAP or Base64.NO_PADDING)

  private fun decodeBase64(value: String): ByteArray =
    Base64.decode(value, Base64.URL_SAFE or Base64.NO_WRAP)

  companion object {
    private const val IDENTITY_KEY = "identity.v1"
    private const val ENROLLMENT_PREFIX = "enrollment.v1."
    private const val ENROLLMENT_CURRENT_KEY = "enrollment.v1.current"
    private const val PENDING_REVOKE_KEY = "revocation.v1.pending"
    private const val KEY_PROTECTION = "os-keystore-wrapped-software"
  }
}
