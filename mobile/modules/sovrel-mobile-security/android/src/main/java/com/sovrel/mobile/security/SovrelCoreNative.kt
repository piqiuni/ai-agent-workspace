package com.sovrel.mobile.security

import expo.modules.kotlin.exception.CodedException
import org.json.JSONArray
import org.json.JSONObject

internal class SovrelSecurityException(
  code: String,
) : CodedException(code, code, null)

internal object SovrelCoreNative {
  init {
    System.loadLibrary("sovrel_mobile_security_core")
  }

  private external fun callNative(input: ByteArray): ByteArray

  fun call(request: JSONObject): JSONObject {
    val inputBytes = request.toString().toByteArray(Charsets.UTF_8)
    val responseBytes = try {
      callNative(inputBytes)
    } catch (_: Throwable) {
      throw SovrelSecurityException("native_security_unavailable")
    } finally {
      inputBytes.fill(0)
    }
    val response = try {
      JSONObject(String(responseBytes, Charsets.UTF_8))
    } catch (_: Exception) {
      responseBytes.fill(0)
      throw SovrelSecurityException("native_security_unavailable")
    }
    responseBytes.fill(0)
    if (!response.optBoolean("ok", false)) {
      val code = response.optJSONObject("error")?.optString("code")
      throw SovrelSecurityException(code?.takeIf { it.isNotBlank() } ?: "native_security_unavailable")
    }
    return response.optJSONObject("result") ?: JSONObject()
  }

  fun kotlinValue(value: Any?): Any? = when (value) {
    null,
    JSONObject.NULL -> null
    is JSONObject -> value.keys().asSequence().associateWith { key -> kotlinValue(value.opt(key)) }
    is JSONArray -> (0 until value.length()).map { index -> kotlinValue(value.opt(index)) }
    else -> value
  }
}
