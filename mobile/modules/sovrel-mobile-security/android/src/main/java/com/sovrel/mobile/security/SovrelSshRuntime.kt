package com.sovrel.mobile.security

import android.util.Base64
import org.json.JSONObject

internal class SovrelSshRuntime(
  private val nativeStore: SovrelNativeStore,
) {
  private val identityDeviceId = requireIdentityDeviceId(nativeStore)

  fun keyEnsure(input: Map<String, Any?>, now: Long): Map<String, Any?> {
    val deviceId = input["deviceId"] as? String
      ?: throw SovrelSecurityException("device_identity_mismatch")
    if (!DEVICE_ID.matches(deviceId)) {
      throw SovrelSecurityException("device_identity_mismatch")
    }
    return SovrelSshCredentialStore(nativeStore).ensure(identityDeviceId, deviceId, now)
  }

  fun keyExport(input: Map<String, Any?>): Map<String, Any?> {
    val keyHandle = input["keyHandle"] as? String
      ?: throw SovrelSecurityException("invalid_opaque_handle")
    return SovrelSshCredentialStore(nativeStore).export(identityDeviceId, keyHandle)
  }

  fun keyRotate(input: Map<String, Any?>, now: Long): Map<String, Any?> {
    val keyHandle = input["keyHandle"] as? String
      ?: throw SovrelSecurityException("invalid_opaque_handle")
    return SovrelSshCredentialStore(nativeStore).rotate(identityDeviceId, keyHandle, now)
  }

  fun keyRevoke(input: Map<String, Any?>): Map<String, Any?> {
    val keyHandle = input["keyHandle"] as? String
      ?: throw SovrelSecurityException("invalid_opaque_handle")
    return SovrelSshCredentialStore(nativeStore).revoke(identityDeviceId, keyHandle)
  }

  fun openFixedForward(input: Map<String, Any?>): Map<String, Any?> =
    SovrelSshCredentialStore(nativeStore).openFixedForward(identityDeviceId, input)

  companion object {
    private val DEVICE_ID =
      Regex("^dev:v1:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$")
    private const val IDENTITY_KEY = "identity.v1"

    fun requireIdentityDeviceId(nativeStore: SovrelNativeStore): String {
      val deviceId = nativeStore.read(IDENTITY_KEY)?.optString("deviceId") ?: ""
      if (!DEVICE_ID.matches(deviceId)) {
        throw SovrelSecurityException("identity_unavailable")
      }
      return deviceId
    }

    fun poll(handleId: String, timeoutMs: Int): Map<String, Any?> {
      val result = core(
        JSONObject()
          .put("op", "ssh_poll")
          .put("handleId", handleId)
          .put("timeoutMs", timeoutMs),
      )
      return when (result.optString("kind")) {
        "data" -> mapOf(
          "kind" to "data",
          "bytes" to decodeBase64(result.getString("bytes")).map { it.toInt() and 0xff },
        )
        "closed" -> mapOf(
          "kind" to "closed",
          "code" to result.optString("code"),
        )
        else -> mapOf("kind" to "timeout")
      }
    }

    fun send(handleId: String, frame: ByteArray) {
      core(
        JSONObject()
          .put("op", "ssh_send")
          .put("handleId", handleId)
          .put("frame", encodeBase64(frame)),
      )
    }

    fun close(handleId: String) {
      core(JSONObject().put("op", "ssh_close").put("handleId", handleId))
    }

    private fun core(request: JSONObject): JSONObject = SovrelCoreNative.call(request)

    private fun encodeBase64(bytes: ByteArray): String =
      Base64.encodeToString(bytes, Base64.URL_SAFE or Base64.NO_WRAP or Base64.NO_PADDING)

    private fun decodeBase64(value: String): ByteArray =
      Base64.decode(value, Base64.URL_SAFE or Base64.NO_WRAP)
  }
}
