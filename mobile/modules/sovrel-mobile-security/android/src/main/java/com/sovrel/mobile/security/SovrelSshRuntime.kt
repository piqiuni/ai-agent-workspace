package com.sovrel.mobile.security

import android.util.Base64
import org.json.JSONObject

internal class SovrelSshRuntime(
  private val nativeStore: SovrelNativeStore,
) {
  private val identityDeviceId = requireIdentityDeviceId(nativeStore)
  private val routes = SovrelSshRouteStore(nativeStore)

  fun routePrepare(input: Map<String, Any?>, now: Long): Map<String, Any?> =
    routes.prepare(identityDeviceId, input, now)

  fun routeAuthorize(input: Map<String, Any?>): Map<String, Any?> =
    routes.authorize(identityDeviceId, input)

  fun routesRevoke(input: Map<String, Any?>, now: Long) {
    val gatewayId = input["gatewayId"] as? String
      ?: throw SovrelSecurityException("ssh_policy_invalid")
    val deviceId = input["deviceId"] as? String
      ?: throw SovrelSecurityException("ssh_policy_invalid")
    routes.revokeGateway(identityDeviceId, gatewayId, deviceId, now)
  }

  fun keyExport(input: Map<String, Any?>): Map<String, Any?> {
    val routeHandle = input["routeHandle"] as? String
      ?: throw SovrelSecurityException("invalid_opaque_handle")
    return routes.export(identityDeviceId, routeHandle)
  }

  fun keyRotate(input: Map<String, Any?>, now: Long): Map<String, Any?> {
    val routeHandle = input["routeHandle"] as? String
      ?: throw SovrelSecurityException("invalid_opaque_handle")
    return routes.rotate(identityDeviceId, routeHandle, now)
  }

  fun keyRevoke(input: Map<String, Any?>, now: Long) {
    val routeHandle = input["routeHandle"] as? String
      ?: throw SovrelSecurityException("invalid_opaque_handle")
    val keyHandle = input["keyHandle"] as? String
    routes.revoke(identityDeviceId, routeHandle, keyHandle, now)
  }

  fun openFixedForward(input: Map<String, Any?>): Map<String, Any?> =
    routes.openFixedForward(identityDeviceId, input)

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
