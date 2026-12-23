package com.sovrel.mobile.p2p

import android.content.Context
import android.content.pm.PackageManager
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.os.Build
import android.os.Handler
import android.os.Looper
import androidx.core.app.ActivityCompat
import androidx.core.content.ContextCompat
import expo.modules.kotlin.Promise
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

private const val ACCESS_LOCAL_NETWORK = "android.permission.ACCESS_LOCAL_NETWORK"
private const val LOCAL_NETWORK_PERMISSION_REQUEST = 46601
private const val TARGET_API_LOCAL_NETWORK = 37

class SovrelP2pModule : Module() {
  private val mainHandler = Handler(Looper.getMainLooper())
  private var networkCallback: ConnectivityManager.NetworkCallback? = null
  private var observingNetwork = false
  private var networkObserverState = "not_started"
  private var pendingPermission: Promise? = null
  private var permissionDenied = false

  override fun definition() = ModuleDefinition {
    Name("SovrelP2p")
    Constant("contractVersion") { 1 }
    Events("onNetworkChanged", "onNetworkObserverError", "onAppBackgrounded")

    AsyncFunction("getCapabilities") {
      capabilities()
    }

    AsyncFunction("getNetworkSnapshot") {
      networkSnapshot()
    }

    AsyncFunction("requestLocalNetworkPermission") { promise: Promise ->
      requestLocalNetworkPermission(promise)
    }

    OnActivityResult { _, payload ->
      if (payload.requestCode == LOCAL_NETWORK_PERMISSION_REQUEST) {
        val context = appContext.reactContext
        val granted =
          context != null &&
            ContextCompat.checkSelfPermission(context, ACCESS_LOCAL_NETWORK) ==
            PackageManager.PERMISSION_GRANTED
        permissionDenied = !granted
        val pending = pendingPermission
        pendingPermission = null
        pending?.resolve(if (granted) "granted" else "denied")
      }
    }

    OnStartObserving("onNetworkChanged") {
      startNetworkObserving()
    }

    OnStopObserving("onNetworkChanged") {
      stopNetworkObserving()
    }

    OnActivityEntersBackground {
      sendEvent("onAppBackgrounded", mapOf("reason" to "background"))
    }

    OnDestroy {
      this@SovrelP2pModule.stopNetworkObserving()
      pendingPermission?.resolve("denied")
      pendingPermission = null
    }
  }

  private fun contextOrThrow(): Context =
    requireNotNull(appContext.reactContext) { "React context unavailable" }

  private fun runtimePermissionRequired(context: Context): Boolean =
    context.applicationInfo.targetSdkVersion >= TARGET_API_LOCAL_NETWORK &&
      Build.VERSION.SDK_INT >= TARGET_API_LOCAL_NETWORK

  private fun permissionState(context: Context): String {
    if (!runtimePermissionRequired(context)) return "not_required"
    val granted =
      ContextCompat.checkSelfPermission(context, ACCESS_LOCAL_NETWORK) ==
        PackageManager.PERMISSION_GRANTED
    if (granted) return "granted"
    return if (permissionDenied) "denied" else "not_determined"
  }

  private fun capabilities(): Map<String, Any?> {
    val context = contextOrThrow()
    if (networkObserverState == "not_started") startNetworkObserving()
    val policy =
      if (runtimePermissionRequired(context)) "runtime-permission" else "implicit-internet"
    return mapOf(
      "contractVersion" to 1,
      "runtimeVersion" to "react-native-webrtc@155.0.2",
      "nativeDependencyVersion" to "org.jitsi:webrtc:155.0.1",
      "platform" to "android",
      "dataOnly" to true,
      "mediaPermissions" to false,
      "bluetoothPermissions" to false,
      "overlayPermissions" to false,
      "wakeLockPermissions" to false,
      "localNetworkPolicy" to policy,
      "localNetworkPermission" to permissionState(context),
      "networkObserver" to networkObserverState,
      "androidTargetSdk" to context.applicationInfo.targetSdkVersion,
    )
  }

  private fun requestLocalNetworkPermission(promise: Promise) {
    val context = contextOrThrow()
    if (!runtimePermissionRequired(context)) {
      promise.resolve("not_required")
      return
    }
    if (permissionState(context) == "granted") {
      promise.resolve("granted")
      return
    }
    if (pendingPermission != null) {
      promise.reject("local_network_permission_busy", null, null)
      return
    }
    val activity = appContext.currentActivity
    if (activity == null) {
      promise.reject("local_network_permission_unavailable", null, null)
      return
    }
    pendingPermission = promise
    ActivityCompat.requestPermissions(
      activity,
      arrayOf(ACCESS_LOCAL_NETWORK),
      LOCAL_NETWORK_PERMISSION_REQUEST,
    )
  }

  private fun connectivityManager(): ConnectivityManager? =
    contextOrThrow().getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager

  private fun networkSnapshot(): Map<String, Any?> {
    val manager = connectivityManager()
      ?: return mapOf(
        "online" to null,
        "validated" to null,
        "vpnActive" to null,
        "proxyConfigured" to null,
        "source" to "android-connectivity",
      )
    val network = manager.activeNetwork
    val capabilities = network?.let { manager.getNetworkCapabilities(it) }
    val linkProperties = network?.let { manager.getLinkProperties(it) }
    val proxy = linkProperties?.httpProxy
    val proxyConfigured = proxy != null && !proxy.host.isNullOrEmpty()
    return mapOf(
      "online" to capabilities?.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET),
      "validated" to capabilities?.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED),
      "vpnActive" to (capabilities?.hasTransport(NetworkCapabilities.TRANSPORT_VPN) ?: false),
      "proxyConfigured" to proxyConfigured,
      "source" to "android-connectivity",
    )
  }

  private fun startNetworkObserving() {
    if (observingNetwork) {
      networkObserverState = "ready"
      return
    }
    val manager = try {
      connectivityManager()
    } catch (_: Throwable) {
      markNetworkObserverFailed()
      return
    }
    if (manager == null) {
      markNetworkObserverFailed()
      return
    }
    val callback = object : ConnectivityManager.NetworkCallback() {
      override fun onAvailable(network: Network) = emitNetworkChanged()
      override fun onLost(network: Network) = emitNetworkChanged()
      override fun onCapabilitiesChanged(network: Network, capabilities: NetworkCapabilities) =
        emitNetworkChanged()
      override fun onLinkPropertiesChanged(network: Network, linkProperties: android.net.LinkProperties) =
        emitNetworkChanged()
    }
    try {
      manager.registerDefaultNetworkCallback(callback)
      networkCallback = callback
      observingNetwork = true
      networkObserverState = "ready"
    } catch (_: Throwable) {
      networkCallback = null
      observingNetwork = false
      markNetworkObserverFailed()
    }
  }

  private fun stopNetworkObserving() {
    val callback = networkCallback
    networkCallback = null
    observingNetwork = false
    if (networkObserverState == "ready") networkObserverState = "not_started"
    if (callback == null) return
    try {
      connectivityManager()?.unregisterNetworkCallback(callback)
    } catch (_: Throwable) {
      // Callback may already be unregistered during process teardown.
    }
  }

  private fun emitNetworkChanged() {
    mainHandler.post {
      if (!observingNetwork) return@post
      try {
        sendEvent("onNetworkChanged", networkSnapshot())
      } catch (_: Throwable) {
        observingNetwork = false
        markNetworkObserverFailed()
      }
    }
  }

  private fun markNetworkObserverFailed() {
    networkObserverState = "failed"
    sendEvent("onNetworkObserverError", mapOf("reason" to "registration_failed"))
  }
}
