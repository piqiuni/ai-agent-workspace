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

  private val store: SovrelNativeStore
    get() = SovrelNativeStore(
      requireNotNull(appContext.reactContext) { "React context unavailable" },
    )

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
        "wrappingKeyHardwareBacked" to nativeStore.wrappingKeyHardwareBacked,
        "fallbackLabel" to "ed25519-x25519-software-keystore-wrapped",
        "secureEnrollmentStorage" to true,
        "enrollmentTransport" to "prepared-local-only",
        "secureCredentialStorage" to true,
        "credentialIssuance" to "stored-value-only",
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

    AsyncFunction("issueRelayJoinCredential") { input: Map<String, Any?> ->
      issueRelayJoinCredential(input)
    }

    AsyncFunction("storeRelayJoinCredential") { input: Map<String, Any?> ->
      storeRelayJoinCredential(input)
      null
    }

    AsyncFunction("applyPairingDecision") { input: Map<String, Any?> ->
      applyPairingDecision(input)
    }

    AsyncFunction("revokeDevice") { input: Map<String, Any?> ->
      revokeDevice(input)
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
    val keyHandle = input["keyHandle"] as? Map<*, *>
    if (keyHandle?.get("id") != (identity["keyHandle"] as Map<*, *>)["id"]) {
      throw SovrelSecurityException("invalid_opaque_handle")
    }
    val bootstrapJson = jsonValue(bootstrap)
    val digestResult = core(
      JSONObject()
        .put("op", "hash_canonical")
        .put("value", bootstrapJson),
    )
    val digest = digestResult.getString("digest")
    val current = nativeStore.read(ENROLLMENT_CURRENT_KEY)
    if (
      current != null &&
      current.optString("bootstrapDigest") == digest &&
      current.optString("keyFingerprint") == identity["keyFingerprint"] &&
      current.optString("status") == "pending_owner_confirmation" &&
      current.optString("transportState") == "prepared_not_submitted"
    ) {
      val existingId = current.getString("requestId")
      nativeStore.write(ENROLLMENT_PREFIX + existingId, current)
      return receipt(current)
    }
    val requestUuid = core(JSONObject().put("op", "random_uuid")).getString("uuid")
    val requestId = "mpr:v1:$requestUuid"
    val submittedAt = System.currentTimeMillis()
    val signedPayload = JSONObject()
      .put("bootstrapDigest", digest)
      .put("deviceId", identity["deviceId"])
      .put("keyHandle", (identity["keyHandle"] as Map<*, *>)["id"])
      .put("requestId", requestId)
      .put("submittedAt", submittedAt)
      .toString()
    val signature = core(
      JSONObject()
        .put("op", "sign_payload")
        .put("handleId", (identity["keyHandle"] as Map<*, *>)["id"])
        .put("payload", base64(signedPayload.toByteArray(Charsets.UTF_8))),
    ).getString("signature")
    val record = JSONObject()
      .put("status", "pending_owner_confirmation")
      .put("requestId", requestId)
      .put("keyFingerprint", identity["keyFingerprint"])
      .put("displayLabel", identity["displayLabel"])
      .put("bootstrapDigest", digestResult.getString("digest"))
      .put("submittedAt", submittedAt)
      .put("signature", signature)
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

  private fun applyPairingDecision(input: Map<String, Any?>): Map<String, Any?> {
    val requestId = input["requestId"] as? String
      ?: throw SovrelSecurityException("enrollment_rejected")
    val record = store.read(ENROLLMENT_PREFIX + requestId)
      ?: throw SovrelSecurityException("enrollment_rejected")
    val status = input["status"] as? String
      ?: throw SovrelSecurityException("enrollment_rejected")
    if (status !in setOf("approved", "denied", "expired", "burned", "revoked")) {
      throw SovrelSecurityException("enrollment_rejected")
    }
    record.put("status", status)
    input["approvedGrants"]?.let { record.put("approvedGrants", jsonValue(it)) }
    input["approvedRoutes"]?.let { record.put("approvedRoutes", jsonValue(it)) }
    input["grantRevision"]?.let { record.put("grantRevision", it) }
    input["capabilitySetDigest"]?.let { record.put("capabilitySetDigest", it) }
    input["decidedAt"]?.let { record.put("decidedAt", it) }
    store.write(ENROLLMENT_PREFIX + requestId, record)
    val current = store.read(ENROLLMENT_CURRENT_KEY)
    if (current?.optString("requestId") == requestId) {
      store.write(ENROLLMENT_CURRENT_KEY, record)
    }
    return mapOf("requestId" to requestId, "status" to status)
  }

  private fun issueRelayJoinCredential(input: Map<String, Any?>): Map<String, Any?> {
    val routeId = input["routeId"] as? String
      ?: throw SovrelSecurityException("relay_credential_unavailable")
    val deviceId = input["deviceId"] as? String
      ?: throw SovrelSecurityException("relay_credential_unavailable")
    val identity = store.read(IDENTITY_KEY)
    if (identity == null || identity.optString("deviceId") != deviceId) {
      throw SovrelSecurityException("relay_credential_unavailable")
    }
    val record = store.read("$CREDENTIAL_PREFIX$routeId.$deviceId")
      ?: throw SovrelSecurityException("relay_credential_unavailable")
    val expiresAt = record.optLong("expiresAt")
    if (expiresAt <= System.currentTimeMillis()) {
      store.remove("$CREDENTIAL_PREFIX$routeId.$deviceId")
      throw SovrelSecurityException("relay_credential_unavailable")
    }
    val bytes = Base64.decode(record.getString("credential"), Base64.URL_SAFE or Base64.NO_WRAP)
    if (bytes.size !in 16..2048) throw SovrelSecurityException("relay_credential_unavailable")
    return mapOf(
      "routeId" to routeId,
      "bytes" to bytes.map { it.toInt() and 0xff },
      "expiresAt" to expiresAt,
    )
  }

  private fun storeRelayJoinCredential(input: Map<String, Any?>) {
    val routeId = input["routeId"] as? String
    val deviceId = input["deviceId"] as? String
    val bytes = byteInput(input["bytes"])
    val expiresAt = (input["expiresAt"] as? Number)?.toLong()
    if (
      routeId.isNullOrBlank() ||
      deviceId.isNullOrBlank() ||
      bytes == null ||
      bytes.size !in 16..2048 ||
      expiresAt == null ||
      expiresAt <= System.currentTimeMillis()
    ) {
      throw SovrelSecurityException("relay_credential_unavailable")
    }
    val record = JSONObject()
      .put("routeId", routeId)
      .put("deviceId", deviceId)
      .put("credential", base64(bytes))
      .put("expiresAt", expiresAt)
    store.write("$CREDENTIAL_PREFIX$routeId.$deviceId", record)
  }

  private fun revokeDevice(input: Map<String, Any?>) {
    val nativeStore = store
    val current = nativeStore.read(IDENTITY_KEY)
    val requested = input["deviceId"] as? String
    if (current != null && requested != null && requested != current.optString("deviceId")) {
      return
    }
    nativeStore.clear()
    core(JSONObject().put("op", "revoke_identity"))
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
      .put(
        "route",
        if (route["kind"] == "relay") {
          JSONObject().put("kind", "relay").put("routeId", route["routeId"])
        } else {
          JSONObject()
            .put("kind", "ssh")
            .put("hostKeyFingerprint", route["hostKeyFingerprint"])
        },
      )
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
    private const val CREDENTIAL_PREFIX = "credential.v1."
    private const val KEY_PROTECTION = "os-keystore-wrapped-software"
  }
}
