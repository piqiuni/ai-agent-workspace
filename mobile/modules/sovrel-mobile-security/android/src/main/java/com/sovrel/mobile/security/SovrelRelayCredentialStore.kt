package com.sovrel.mobile.security

import android.util.Base64
import org.json.JSONArray
import org.json.JSONObject

internal class SovrelRelayCredentialStore(
  private val store: SovrelNativeStore,
) {
  fun removeCredentials(record: JSONObject) {
    val routes = record.optJSONArray("requestedRoutes") ?: return
    val deviceId = record.optString("deviceId")
    for (index in 0 until routes.length()) {
      val route = routes.optJSONObject(index) ?: continue
      if (route.optString("kind") == "relay") {
        store.remove(CREDENTIAL_PREFIX + route.optString("routeId") + "." + deviceId)
      }
    }
  }

  fun removeStaleCredentials(enrollment: JSONObject, approvedRoutes: JSONArray) {
    val requested = enrollment.optJSONArray("requestedRoutes") ?: return
    val approved = mutableSetOf<String>()
    for (index in 0 until approvedRoutes.length()) {
      val route = approvedRoutes.optJSONObject(index) ?: continue
      if (route.optString("kind") == "relay") approved.add(route.optString("routeId"))
    }
    val deviceId = enrollment.optString("deviceId")
    for (index in 0 until requested.length()) {
      val route = requested.optJSONObject(index) ?: continue
      if (route.optString("kind") != "relay") continue
      val routeId = route.optString("routeId")
      if (routeId !in approved) {
        store.remove(CREDENTIAL_PREFIX + routeId + "." + deviceId)
      }
    }
  }

  fun storeApprovedCredentials(
    enrollment: JSONObject,
    decision: JSONObject,
    approvedRoutes: JSONArray,
  ) {
    val descriptors = mutableMapOf<String, JSONObject>()
    val listed = decision.optJSONArray("relayCredentials")
    if (listed != null) {
      for (index in 0 until listed.length()) {
        val entry = listed.optJSONObject(index) ?: continue
        descriptors[entry.getString("routeId")] = entry
      }
    }
    val pairingCode = enrollment.getString("pairingCode")
    val gatewayId = enrollment.getString("gatewayId")
    val deviceId = enrollment.getString("deviceId")
    val fallbackExpiry = decision.getLong("credentialExpiresAt")
    for (index in 0 until approvedRoutes.length()) {
      val route = approvedRoutes.optJSONObject(index) ?: continue
      if (route.optString("kind") != "relay") continue
      val routeId = route.getString("routeId")
      val descriptor = descriptors[routeId]
      val expiresAt = descriptor?.optLong("expiresAt") ?: fallbackExpiry
      val seed = deriveSeed(pairingCode, gatewayId, routeId, expiresAt)
      val seedBytes = decodeBase64(seed)
      try {
        val epoch = descriptor?.optLong("epoch") ?: 0L
        val recoveryEpoch = descriptor?.optLong("recoveryEpoch") ?: 0L
        val recoveryExpiresAt = descriptor?.optLong("recoveryExpiresAt") ?: 0L
        val credential =
          if (epoch > 0L) deriveEpochCredential(seed, gatewayId, routeId, epoch, "mobile")
          else seed
        val recoveryCredential =
          if (recoveryEpoch > 0L) deriveEpochCredential(seed, gatewayId, routeId, recoveryEpoch, "recovery")
          else ""
        val record = JSONObject()
          .put("v", 1)
          .put("routeId", routeId)
          .put("deviceId", deviceId)
          .put("gatewayId", gatewayId)
          .put("seed", seed)
          .put("epoch", epoch)
          .put("expiresAt", expiresAt)
          .put("recoveryEpoch", recoveryEpoch)
          .put("recoveryExpiresAt", recoveryExpiresAt)
          .put("credential", credential)
          .put("recoveryCredential", recoveryCredential)
        store.write(CREDENTIAL_PREFIX + routeId + "." + deviceId, record)
      } finally {
        seedBytes.fill(0)
      }
    }
  }

  fun status(routeId: String, deviceId: String, now: Long): Map<String, Any?> {
    requireIdentity(deviceId)
    val enrollment = store.read(ENROLLMENT_CURRENT_KEY)
      ?: return missingStatus()
    val status = enrollment.optString("status")
    if (status == "pending_owner_confirmation") {
      if (!routeAllowed(enrollment.optJSONArray("requestedRoutes"), routeId)) return missingStatus()
      return statusMap(
        "pending",
        0,
        enrollment.optLong("gatewayExpiresAt"),
        0,
        0,
      )
    }
    if (status != "approved" || !routeAllowed(enrollment.optJSONArray("approvedRoutes"), routeId)) {
      return missingStatus()
    }
    val record = readCredential(enrollment, routeId, deviceId) ?: return missingStatus()
    val epoch = record.optLong("epoch")
    val expiresAt = record.optLong("expiresAt")
    val recoveryEpoch = record.optLong("recoveryEpoch")
    val recoveryExpiresAt = record.optLong("recoveryExpiresAt")
    val state = when {
      epoch > 0L && expiresAt > now && isValidCredential(record.optString("credential")) -> "valid"
      recoveryEpoch > 0L &&
        recoveryExpiresAt > now &&
        isValidCredential(record.optString("recoveryCredential")) -> "recovery"
      else -> "expired"
    }
    return statusMap(state, epoch, expiresAt, recoveryEpoch, recoveryExpiresAt)
  }

  fun resolveCredential(
    origin: String,
    routeId: String,
    deviceId: String,
    now: Long,
  ): ByteArray {
    requireIdentity(deviceId)
    val enrollment = store.read(ENROLLMENT_CURRENT_KEY)
      ?: throw SovrelSecurityException("relay_credential_unavailable")
    val status = enrollment.optString("status")
    if (status == "pending_owner_confirmation") {
      if (
        !routeMatches(enrollment.optJSONArray("requestedRoutes"), origin, routeId) ||
        enrollment.optString("deviceId") != deviceId ||
        enrollment.optLong("gatewayExpiresAt") <= now
      ) {
        throw SovrelSecurityException("relay_credential_unavailable")
      }
      val pairingCode = enrollment.optString("pairingCode")
      if (pairingCode.isBlank()) throw SovrelSecurityException("relay_credential_unavailable")
      return decodeRequired(
        deriveSeed(
          pairingCode,
          enrollment.getString("gatewayId"),
          routeId,
          enrollment.optLong("gatewayExpiresAt"),
        ),
      )
    }
    if (
      status != "approved" ||
      !routeMatches(enrollment.optJSONArray("approvedRoutes"), origin, routeId)
    ) {
      throw SovrelSecurityException("relay_credential_unavailable")
    }
    val record = readCredential(enrollment, routeId, deviceId)
      ?: throw SovrelSecurityException("relay_credential_unavailable")
    val epoch = record.optLong("epoch")
    val expiresAt = record.optLong("expiresAt")
    if (epoch > 0L && expiresAt > now) {
      return decodeRequired(record.optString("credential"))
    }
    val recoveryEpoch = record.optLong("recoveryEpoch")
    val recoveryExpiresAt = record.optLong("recoveryExpiresAt")
    if (recoveryEpoch > 0L && recoveryExpiresAt > now) {
      return decodeRequired(record.optString("recoveryCredential"))
    }
    throw SovrelSecurityException("relay_credential_unavailable")
  }

  fun applyRefresh(
    routeId: String,
    descriptor: JSONObject,
    signature: String,
    deviceId: String,
    now: Long,
  ) {
    requireIdentity(deviceId)
    val enrollment = store.read(ENROLLMENT_CURRENT_KEY)
      ?: throw SovrelSecurityException("relay_credential_unavailable")
    if (
      enrollment.optString("status") != "approved" ||
      !routeAllowed(enrollment.optJSONArray("approvedRoutes"), routeId)
    ) {
      throw SovrelSecurityException("relay_credential_unavailable")
    }
    val current = readCredential(enrollment, routeId, deviceId)
      ?: throw SovrelSecurityException("relay_credential_unavailable")
    val verified = try {
      core(
        JSONObject()
          .put("op", "verify_relay_credential_refresh")
          .put("gatewayEd25519PublicKey", enrollment.getString("gatewayEd25519PublicKey"))
          .put("decision", descriptor)
          .put("signature", signature)
          .put("expectedGatewayId", enrollment.getString("gatewayId"))
          .put("expectedDeviceId", deviceId)
          .put("expectedRouteId", routeId)
          .put("currentEpoch", current.getLong("epoch"))
          .put("currentExpiresAt", current.getLong("expiresAt"))
          .put("currentRecoveryEpoch", current.getLong("recoveryEpoch"))
          .put("currentRecoveryExpiresAt", current.getLong("recoveryExpiresAt"))
          .put("now", now),
      )
    } catch (_: Throwable) {
      throw SovrelSecurityException("relay_credential_unavailable")
    }
    val epoch = verified.getLong("epoch")
    val expiresAt = verified.getLong("expiresAt")
    val recoveryEpoch = verified.getLong("recoveryEpoch")
    val recoveryExpiresAt = verified.getLong("recoveryExpiresAt")
    if (
      epoch == current.optLong("epoch") &&
      expiresAt == current.optLong("expiresAt") &&
      recoveryEpoch == current.optLong("recoveryEpoch") &&
      recoveryExpiresAt == current.optLong("recoveryExpiresAt")
    ) {
      return
    }
    val seed = current.getString("seed")
    val seedBytes = decodeBase64(seed)
    try {
      val credential =
        if (epoch > 0L) deriveEpochCredential(seed, current.getString("gatewayId"), routeId, epoch, "mobile")
        else current.getString("credential")
      val recoveryCredential =
        if (recoveryEpoch > 0L) deriveEpochCredential(seed, current.getString("gatewayId"), routeId, recoveryEpoch, "recovery")
        else ""
      current
        .put("epoch", epoch)
        .put("expiresAt", expiresAt)
        .put("recoveryEpoch", recoveryEpoch)
        .put("recoveryExpiresAt", recoveryExpiresAt)
        .put("credential", credential)
        .put("recoveryCredential", recoveryCredential)
      store.write(CREDENTIAL_PREFIX + routeId + "." + deviceId, current)
    } finally {
      seedBytes.fill(0)
    }
  }

  private fun readCredential(
    enrollment: JSONObject,
    routeId: String,
    deviceId: String,
  ): JSONObject? {
    val record = store.read(CREDENTIAL_PREFIX + routeId + "." + deviceId) ?: return null
    if (
      record.optInt("v") != 1 ||
      record.optString("routeId") != routeId ||
      record.optString("deviceId") != deviceId ||
      record.optString("gatewayId") != enrollment.optString("gatewayId") ||
      record.optString("seed").isBlank()
    ) {
      return null
    }
    return record
  }

  private fun requireIdentity(deviceId: String) {
    val identity = store.read(IDENTITY_KEY)
    if (identity == null || identity.optString("deviceId") != deviceId) {
      throw SovrelSecurityException("device_identity_mismatch")
    }
  }

  private fun routeAllowed(routes: JSONArray?, routeId: String): Boolean {
    if (routes == null) return false
    for (index in 0 until routes.length()) {
      val route = routes.optJSONObject(index) ?: continue
      if (route.optString("kind") == "relay" && route.optString("routeId") == routeId) return true
    }
    return false
  }

  private fun routeMatches(routes: JSONArray?, origin: String, routeId: String): Boolean {
    if (routes == null) return false
    for (index in 0 until routes.length()) {
      val route = routes.optJSONObject(index) ?: continue
      if (
        route.optString("kind") == "relay" &&
        route.optString("origin").trimEnd('/') == origin.trimEnd('/') &&
        route.optString("routeId") == routeId
      ) {
        return true
      }
    }
    return false
  }

  private fun deriveSeed(
    pairingCode: String,
    gatewayId: String,
    routeId: String,
    expiresAt: Long,
  ): String = core(
    JSONObject()
      .put("op", "derive_relay_credential")
      .put("pairingCode", pairingCode)
      .put("gatewayId", gatewayId)
      .put("routeId", routeId)
      .put("expiresAt", expiresAt),
  ).getString("bytes")

  private fun deriveEpochCredential(
    seed: String,
    gatewayId: String,
    routeId: String,
    epoch: Long,
    kind: String,
  ): String = core(
    JSONObject()
      .put("op", "derive_relay_epoch_credential")
      .put("seed", seed)
      .put("gatewayId", gatewayId)
      .put("routeId", routeId)
      .put("epoch", epoch)
      .put("kind", kind),
  ).getString("bytes")

  private fun core(request: JSONObject): JSONObject = SovrelCoreNative.call(request)

  private fun decodeRequired(value: String): ByteArray =
    decodeCredential(value) ?: throw SovrelSecurityException("relay_credential_unavailable")

  private fun isValidCredential(value: String): Boolean {
    val bytes = decodeCredential(value) ?: return false
    bytes.fill(0)
    return true
  }

  private fun decodeCredential(value: String): ByteArray? {
    if (value.isBlank()) return null
    return try {
      val decoded = decodeBase64(value)
      if (decoded.size == 32) decoded else {
        decoded.fill(0)
        null
      }
    } catch (_: Throwable) {
      null
    }
  }

  private fun decodeBase64(value: String): ByteArray =
    Base64.decode(value, Base64.URL_SAFE or Base64.NO_WRAP)

  private fun missingStatus(): Map<String, Any?> =
    statusMap("missing", 0L, 0L, 0L, 0L)

  private fun statusMap(
    state: String,
    epoch: Long,
    expiresAt: Long,
    recoveryEpoch: Long,
    recoveryExpiresAt: Long,
  ): Map<String, Any?> = mapOf(
    "state" to state,
    "epoch" to epoch,
    "expiresAt" to expiresAt,
    "recoveryEpoch" to recoveryEpoch,
    "recoveryExpiresAt" to recoveryExpiresAt,
  )

  companion object {
    private const val IDENTITY_KEY = "identity.v1"
    private const val ENROLLMENT_CURRENT_KEY = "enrollment.v1.current"
    private const val CREDENTIAL_PREFIX = "credential.v1."
  }
}
