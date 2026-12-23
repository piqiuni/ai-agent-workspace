package com.sovrel.mobile.security

import org.json.JSONObject

internal class SovrelSshCredentialStore(
  private val store: SovrelNativeStore,
) {
  private data class IssuedKey(
    val handle: String,
    val algorithm: String,
    val publicKey: String,
    val fingerprint: String,
    val privateSeed: String,
  )

  fun ensure(identityDeviceId: String, requestedDeviceId: String, now: Long): Map<String, Any?> {
    if (requestedDeviceId != identityDeviceId) {
      throw SovrelSecurityException("device_identity_mismatch")
    }
    val record = store.read(CREDENTIAL_KEY)
    if (record != null) {
      val keyHandle = record.optString("keyHandle")
      if (!HANDLE.matches(keyHandle)) {
        throw SovrelSecurityException("ssh_credential_unavailable")
      }
      validateRecord(record, identityDeviceId, keyHandle)
      return inspectView(record, identityDeviceId)
    }

    val issued = issueKey(null)
    val recordValue = JSONObject()
      .put("v", 1)
      .put("deviceId", identityDeviceId)
      .put("keyHandle", issued.handle)
      .put("privateSeed", issued.privateSeed)
      .put("revision", 1)
      .put("createdAt", now)
    try {
      store.write(CREDENTIAL_KEY, recordValue)
    } finally {
      recordValue.remove("privateSeed")
    }
    return view(issued.handle, identityDeviceId, issued, 1, now, null)
  }

  fun export(identityDeviceId: String, keyHandle: String): Map<String, Any?> {
    val record = readRecord(identityDeviceId, keyHandle)
    return inspectView(record, identityDeviceId)
  }

  fun rotate(identityDeviceId: String, keyHandle: String, now: Long): Map<String, Any?> {
    val record = readRecord(identityDeviceId, keyHandle)
    val revision = record.getLong("revision")
    val createdAt = record.getLong("createdAt")
    if (revision >= Long.MAX_VALUE) throw SovrelSecurityException("ssh_key_generation_failed")
    record.remove("privateSeed")

    core(
      JSONObject()
        .put("op", "ssh_quiesce_credential")
        .put("keyHandle", keyHandle),
    )
    val issued = issueKey(keyHandle)
    val rotated = JSONObject()
      .put("v", 1)
      .put("deviceId", identityDeviceId)
      .put("keyHandle", keyHandle)
      .put("privateSeed", issued.privateSeed)
      .put("revision", revision + 1)
      .put("createdAt", createdAt)
      .put("rotatedAt", now)
    try {
      store.write(CREDENTIAL_KEY, rotated)
    } finally {
      rotated.remove("privateSeed")
    }
    return view(keyHandle, identityDeviceId, issued, revision + 1, createdAt, now)
  }

  fun revoke(identityDeviceId: String, keyHandle: String): Map<String, Any?> {
    validateHandle(keyHandle)
    val record = store.read(CREDENTIAL_KEY)
    if (record != null) readRecord(identityDeviceId, keyHandle)

    var coreFailure: Throwable? = null
    try {
      core(
        JSONObject()
          .put("op", "ssh_revoke_credential")
          .put("keyHandle", keyHandle),
      )
    } catch (error: Throwable) {
      coreFailure = error
    }
    if (record != null) {
      try {
        store.remove(CREDENTIAL_KEY)
      } catch (_: Throwable) {
        throw SovrelSecurityException("keystore_unavailable")
      }
    }
    if (coreFailure != null) throw coreFailure
    return mapOf("revoked" to true)
  }

  fun openFixedForward(
    identityDeviceId: String,
    request: Map<String, Any?>,
  ): Map<String, Any?> {
    val keyHandle = request["credentialHandle"] as? String
      ?: throw SovrelSecurityException("invalid_opaque_handle")
    validateHandle(keyHandle)
    val record = readRecord(identityDeviceId, keyHandle)
    val seed = record.getString("privateSeed")
    record.remove("privateSeed")
    val coreRequest = JSONObject()
      .put("op", "ssh_open")
      .put("handleId", keyHandle)
      .put("privateSeed", seed)
    val opened = try {
      val endpoint = request["endpoint"] as? Map<*, *>
        ?: throw SovrelSecurityException("ssh_policy_invalid")
      val hostKey = request["hostKey"] as? Map<*, *>
        ?: throw SovrelSecurityException("ssh_policy_invalid")
      val forward = request["forward"] as? Map<*, *>
        ?: throw SovrelSecurityException("ssh_policy_invalid")
      val policyVersion = request["policyVersion"] as? String
        ?: throw SovrelSecurityException("ssh_policy_invalid")
      coreRequest
        .put("policyVersion", policyVersion)
        .put(
          "endpoint",
          JSONObject()
            .put("host", endpoint["host"])
            .put("port", integerValue(endpoint["port"]))
            .put("username", endpoint["username"]),
        )
        .put(
          "hostKey",
          JSONObject()
            .put("algorithm", hostKey["algorithm"])
            .put("fingerprint", hostKey["fingerprint"]),
        )
        .put(
          "forward",
          JSONObject()
            .put("mode", forward["mode"])
            .put("destinationHost", forward["destinationHost"])
            .put("destinationPort", integerValue(forward["destinationPort"]))
            .put("maxConnections", integerValue(forward["maxConnections"])),
        )
        .put("connectTimeoutMs", integerValue(request["connectTimeoutMs"]))
      core(coreRequest)
    } finally {
      coreRequest.remove("privateSeed")
    }
    val tunnelHandle = opened.optString("handleId")
    if (!TUNNEL_HANDLE.matches(tunnelHandle)) {
      throw SovrelSecurityException("ssh_native_connect_failed")
    }
    return mapOf("handleId" to tunnelHandle)
  }

  private fun inspectView(record: JSONObject, identityDeviceId: String): Map<String, Any?> {
    val keyHandle = record.getString("keyHandle")
    val seed = record.getString("privateSeed")
    val inspected = try {
      core(
        JSONObject()
          .put("op", "ssh_key_inspect")
          .put("privateSeed", seed),
      )
    } finally {
      record.remove("privateSeed")
    }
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
    return view(
      keyHandle,
      identityDeviceId,
      IssuedKey(keyHandle, algorithm, publicKey, fingerprint, ""),
      record.getLong("revision"),
      record.getLong("createdAt"),
      record.optLong("rotatedAt").takeIf { it > 0 },
    )
  }

  private fun readRecord(identityDeviceId: String, keyHandle: String): JSONObject {
    val record = store.read(CREDENTIAL_KEY)
      ?: throw SovrelSecurityException("ssh_credential_unavailable")
    validateRecord(record, identityDeviceId, keyHandle)
    return record
  }

  private fun validateRecord(
    record: JSONObject,
    identityDeviceId: String,
    keyHandle: String,
  ) {
    val keys = record.keys().asSequence().toSet()
    val version = (record.opt("v") as? Number)?.toInt()
    val revision = (record.opt("revision") as? Number)?.toLong()
    val createdAt = (record.opt("createdAt") as? Number)?.toLong()
    if (
      !REQUIRED_RECORD_KEYS.all { it in keys } ||
      !keys.all { it in ALLOWED_RECORD_KEYS } ||
      version != 1 ||
      record.optString("deviceId") != identityDeviceId ||
      record.optString("keyHandle") != keyHandle ||
      !HANDLE.matches(keyHandle) ||
      record.optString("privateSeed").isEmpty() ||
      revision == null ||
      revision <= 0 ||
      createdAt == null ||
      createdAt <= 0
    ) {
      throw SovrelSecurityException("ssh_credential_unavailable")
    }
    if (record.has("rotatedAt")) {
      val rotatedAt = (record.opt("rotatedAt") as? Number)?.toLong()
        ?: throw SovrelSecurityException("ssh_credential_unavailable")
      if (rotatedAt < createdAt) {
        throw SovrelSecurityException("ssh_credential_unavailable")
      }
    }
  }

  private fun issueKey(existingHandle: String?): IssuedKey {
    val request = JSONObject().put("op", "ssh_key_issue")
    if (existingHandle != null) request.put("handleId", existingHandle)
    val issued = try {
      core(request)
    } finally {
      request.remove("handleId")
    }
    val handle = issued.optString("handleId")
    val algorithm = issued.optString("algorithm")
    val publicKey = issued.optString("publicKey")
    val fingerprint = issued.optString("fingerprint")
    val seed = issued.optString("privateSeed")
    issued.remove("privateSeed")
    if (
      !HANDLE.matches(handle) ||
      algorithm != "ssh-ed25519" ||
      !PUBLIC_KEY.matches(publicKey) ||
      !FINGERPRINT.matches(fingerprint) ||
      seed.isEmpty()
    ) {
      throw SovrelSecurityException("ssh_key_generation_failed")
    }
    return IssuedKey(handle, algorithm, publicKey, fingerprint, seed)
  }

  private fun view(
    keyHandle: String,
    deviceId: String,
    issued: IssuedKey,
    revision: Long,
    createdAt: Long,
    rotatedAt: Long?,
  ): Map<String, Any?> {
    val output = linkedMapOf<String, Any?>(
      "keyHandle" to keyHandle,
      "deviceId" to deviceId,
      "algorithm" to issued.algorithm,
      "publicKey" to issued.publicKey,
      "fingerprint" to issued.fingerprint,
      "revision" to revision,
      "createdAt" to createdAt,
    )
    if (rotatedAt != null) output["rotatedAt"] = rotatedAt
    return output
  }

  private fun validateHandle(keyHandle: String) {
    if (!HANDLE.matches(keyHandle)) {
      throw SovrelSecurityException("invalid_opaque_handle")
    }
  }

  private fun core(request: JSONObject): JSONObject = SovrelCoreNative.call(request)

  private fun integerValue(value: Any?): Long {
    val number = value as? Number
      ?: throw SovrelSecurityException("ssh_policy_invalid")
    val integer = number.toLong()
    if (!number.toDouble().isFinite() || number.toDouble() != integer.toDouble()) {
      throw SovrelSecurityException("ssh_policy_invalid")
    }
    return integer
  }

  companion object {
    private const val CREDENTIAL_KEY = "ssh.v1.credential"
    private val HANDLE =
      Regex("^sshkey:v1:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$")
    private val TUNNEL_HANDLE = Regex("^sshfwd:v1:[A-Za-z0-9_-]{8,96}$")
    private val PUBLIC_KEY = Regex("^ssh-ed25519 [A-Za-z0-9+/]{68}$")
    private val FINGERPRINT = Regex("^SHA256:[A-Za-z0-9+/]{43}$")
    private val REQUIRED_RECORD_KEYS = setOf(
      "v",
      "deviceId",
      "keyHandle",
      "privateSeed",
      "revision",
      "createdAt",
    )
    private val ALLOWED_RECORD_KEYS = REQUIRED_RECORD_KEYS + "rotatedAt"
  }
}
