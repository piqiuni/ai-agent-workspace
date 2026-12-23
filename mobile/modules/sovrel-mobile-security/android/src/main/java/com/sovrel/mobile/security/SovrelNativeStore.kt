package com.sovrel.mobile.security

import android.content.Context
import android.os.Build
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyInfo
import android.security.keystore.KeyProperties
import android.util.Base64
import org.json.JSONObject
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.SecretKeyFactory
import javax.crypto.spec.GCMParameterSpec

internal class SovrelNativeStore(
  context: Context,
) {
  private val preferences = context.getSharedPreferences(PREFERENCES_NAME, Context.MODE_PRIVATE)
  private val keyStore = KeyStore.getInstance(ANDROID_KEYSTORE).apply { load(null) }

  val wrappingKeySecurityLevel: String
    get() = inspectHardwareBacking(getOrCreateWrappingKey())

  val wrappingKeyHardwareBacked: Boolean
    get() = wrappingKeySecurityLevel in setOf(
      KeyInfo.SECURITY_LEVEL_STRONGBOX,
      KeyInfo.SECURITY_LEVEL_TRUSTED_ENVIRONMENT,
    )

  @Synchronized
  fun read(name: String): JSONObject? {
    val sealedRaw = preferences.getString(PREFIX + name, null) ?: return null
    return try {
      val sealed = JSONObject(sealedRaw)
      if (
        sealed.keys().asSequence().toSet() != setOf("v", "iv", "ciphertext") ||
        sealed.optInt("v") != 1
      ) {
        throw SovrelSecurityException("keystore_unavailable")
      }
      val iv = Base64.decode(sealed.getString("iv"), Base64.NO_WRAP)
      val ciphertext = Base64.decode(sealed.getString("ciphertext"), Base64.NO_WRAP)
      val cipher = Cipher.getInstance(TRANSFORMATION)
      cipher.init(
        Cipher.DECRYPT_MODE,
        getOrCreateWrappingKey(),
        GCMParameterSpec(128, iv),
      )
      cipher.updateAAD(name.toByteArray(Charsets.UTF_8))
      val plaintext = try {
        cipher.doFinal(ciphertext)
      } finally {
        ciphertext.fill(0)
      }
      try {
        JSONObject(String(plaintext, Charsets.UTF_8))
      } finally {
        plaintext.fill(0)
      }
    } catch (error: SovrelSecurityException) {
      throw error
    } catch (_: Exception) {
      throw SovrelSecurityException("keystore_unavailable")
    }
  }

  @Synchronized
  fun write(name: String, value: JSONObject) {
    val plaintext = value.toString().toByteArray(Charsets.UTF_8)
    try {
      val cipher = Cipher.getInstance(TRANSFORMATION)
      cipher.init(Cipher.ENCRYPT_MODE, getOrCreateWrappingKey())
      cipher.updateAAD(name.toByteArray(Charsets.UTF_8))
      val ciphertext = cipher.doFinal(plaintext)
      try {
        val sealed = JSONObject()
          .put("v", 1)
          .put("iv", Base64.encodeToString(cipher.iv, Base64.NO_WRAP))
          .put("ciphertext", Base64.encodeToString(ciphertext, Base64.NO_WRAP))
        if (!preferences.edit().putString(PREFIX + name, sealed.toString()).commit()) {
          throw SovrelSecurityException("keystore_unavailable")
        }
      } finally {
        ciphertext.fill(0)
      }
    } catch (error: SovrelSecurityException) {
      throw error
    } catch (_: Exception) {
      throw SovrelSecurityException("keystore_unavailable")
    } finally {
      plaintext.fill(0)
    }
  }

  @Synchronized
  fun readBytes(name: String): ByteArray? {
    val sealedRaw = preferences.getString(PREFIX + name, null) ?: return null
    return try {
      val sealed = JSONObject(sealedRaw)
      if (
        sealed.keys().asSequence().toSet() != setOf("v", "iv", "ciphertext") ||
        sealed.optInt("v") != 1
      ) {
        throw SovrelSecurityException("keystore_unavailable")
      }
      val iv = Base64.decode(sealed.getString("iv"), Base64.NO_WRAP)
      val ciphertext = Base64.decode(sealed.getString("ciphertext"), Base64.NO_WRAP)
      val cipher = Cipher.getInstance(TRANSFORMATION)
      cipher.init(
        Cipher.DECRYPT_MODE,
        getOrCreateWrappingKey(),
        GCMParameterSpec(128, iv),
      )
      cipher.updateAAD(name.toByteArray(Charsets.UTF_8))
      try {
        cipher.doFinal(ciphertext)
      } finally {
        ciphertext.fill(0)
      }
    } catch (error: SovrelSecurityException) {
      throw error
    } catch (_: Exception) {
      throw SovrelSecurityException("keystore_unavailable")
    }
  }

  @Synchronized
  fun writeBytes(name: String, value: ByteArray) {
    try {
      val cipher = Cipher.getInstance(TRANSFORMATION)
      cipher.init(Cipher.ENCRYPT_MODE, getOrCreateWrappingKey())
      cipher.updateAAD(name.toByteArray(Charsets.UTF_8))
      val ciphertext = cipher.doFinal(value)
      try {
        val sealed = JSONObject()
          .put("v", 1)
          .put("iv", Base64.encodeToString(cipher.iv, Base64.NO_WRAP))
          .put("ciphertext", Base64.encodeToString(ciphertext, Base64.NO_WRAP))
        if (!preferences.edit().putString(PREFIX + name, sealed.toString()).commit()) {
          throw SovrelSecurityException("keystore_unavailable")
        }
      } finally {
        ciphertext.fill(0)
      }
    } catch (error: SovrelSecurityException) {
      throw error
    } catch (_: Exception) {
      throw SovrelSecurityException("keystore_unavailable")
    }
  }

  @Synchronized
  fun remove(name: String) {
    if (!preferences.edit().remove(PREFIX + name).commit()) {
      throw SovrelSecurityException("keystore_unavailable")
    }
  }

  @Synchronized
  fun has(name: String): Boolean = preferences.contains(PREFIX + name)

  @Synchronized
  fun removeByPrefix(prefix: String) {
    val editor = preferences.edit()
    var found = false
    preferences.all.keys
      .filter { it.startsWith(PREFIX + prefix) }
      .forEach {
        editor.remove(it)
        found = true
      }
    if (found && !editor.commit()) throw SovrelSecurityException("keystore_unavailable")
  }

  @Synchronized
  fun clear() {
    if (!preferences.edit().clear().commit()) {
      throw SovrelSecurityException("keystore_unavailable")
    }
    if (keyStore.containsAlias(WRAPPING_KEY_ALIAS)) {
      keyStore.deleteEntry(WRAPPING_KEY_ALIAS)
    }
  }

  private fun getOrCreateWrappingKey(): SecretKey {
    val existing = keyStore.getKey(WRAPPING_KEY_ALIAS, null)
    if (existing is SecretKey) return existing
    return try {
      generateWrappingKey(strongBox = true)
    } catch (_: Exception) {
      if (keyStore.containsAlias(WRAPPING_KEY_ALIAS)) {
        keyStore.deleteEntry(WRAPPING_KEY_ALIAS)
      }
      generateWrappingKey(strongBox = false)
    }
  }

  private fun generateWrappingKey(strongBox: Boolean): SecretKey {
    val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, ANDROID_KEYSTORE)
    val builder = KeyGenParameterSpec.Builder(
      WRAPPING_KEY_ALIAS,
      KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT,
    )
      .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
      .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
      .setKeySize(256)
      .setRandomizedEncryptionRequired(true)
      .setUserAuthenticationRequired(false)
    if (strongBox && Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
      builder.setIsStrongBoxBacked(true)
    }
    generator.init(builder.build())
    return generator.generateKey()
  }

  @Suppress("DEPRECATION")
  private fun inspectHardwareBacking(key: SecretKey): String {
    return try {
      val factory = SecretKeyFactory.getInstance(key.algorithm, ANDROID_KEYSTORE)
      val info = factory.getKeySpec(key, KeyInfo::class.java) as KeyInfo
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
        when (info.securityLevel) {
          KeyInfo.SECURITY_LEVEL_STRONGBOX -> "strongbox"
          KeyInfo.SECURITY_LEVEL_TRUSTED_ENVIRONMENT -> "trusted-environment"
          KeyInfo.SECURITY_LEVEL_SOFTWARE -> "software"
          else -> "unknown"
        }
      } else if (info.isInsideSecureHardware) {
        "trusted-environment"
      } else {
        "unknown"
      }
    } catch (_: Exception) {
      "unknown"
    }
  }

  companion object {
    private const val ANDROID_KEYSTORE = "AndroidKeyStore"
    private const val TRANSFORMATION = "AES/GCM/NoPadding"
    private const val WRAPPING_KEY_ALIAS = "sovrel.mobile.security.v1.wrapping"
    private const val PREFERENCES_NAME = "sovrel-mobile-security-v1"
    private const val PREFIX = "sealed."
  }
}
