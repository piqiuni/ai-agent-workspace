package com.sovrel.mobile.security

import expo.modules.kotlin.exception.CodedException
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString
import okio.ByteString.Companion.toByteString
import java.nio.ByteBuffer
import java.net.URI
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicLong

internal class SovrelRelayException(
  code: String,
) : CodedException(code, code, null)

internal data class NativeRelayAccepted(
  val handleId: String,
  val connectionId: String,
  val maxFrameBytes: Long,
  val maxQueuedBytes: Long,
)

internal data class NativeRelayPoll(
  val kind: String,
  val bytes: ByteArray? = null,
  val code: Int = 0,
  val reason: String = "",
)

internal class SovrelRelayTransport {
  private data class Connection(
    val socket: WebSocket,
    val queue: EventQueue,
    val maxFrameBytes: Long,
    val maxQueuedBytes: Long,
  )

  private sealed class Event {
    data class Binary(val bytes: ByteArray) : Event()
    data class Closed(val code: Int, val reason: String) : Event()
    data class Failed(val code: String) : Event()
  }

  private class EventQueue {
    val events = LinkedBlockingQueue<Event>()
    private val maxBytes = AtomicLong(RELAY_MAX_CONTROL_BYTES)
    private val queuedBytes = AtomicLong(0)

    fun setLimit(limit: Long): Boolean {
      maxBytes.set(limit)
      return queuedBytes.get() <= limit
    }

    fun offerBinary(bytes: ByteArray): Boolean {
      while (true) {
        val current = queuedBytes.get()
        val next = current + bytes.size
        if (next > maxBytes.get()) return false
        if (queuedBytes.compareAndSet(current, next)) {
          if (events.offer(Event.Binary(bytes))) return true
          queuedBytes.addAndGet(-bytes.size.toLong())
          return false
        }
      }
    }

    fun offerControl(event: Event) {
      if (!events.offer(event)) {
        events.clear()
        queuedBytes.set(0)
        events.offer(event)
      }
    }

    fun failSlowConsumer() {
      events.clear()
      queuedBytes.set(0)
      events.offer(Event.Closed(4008, "slow_consumer"))
    }

    fun poll(timeoutMs: Long, unit: TimeUnit): Event? {
      val event = events.poll(timeoutMs, unit)
      if (event is Event.Binary) {
        queuedBytes.addAndGet(-event.bytes.size.toLong())
      }
      return event
    }
  }

  private val client = OkHttpClient.Builder()
    .connectTimeout(10, TimeUnit.SECONDS)
    .readTimeout(0, TimeUnit.MILLISECONDS)
    .followRedirects(false)
    .followSslRedirects(false)
    .build()
  private val connections = ConcurrentHashMap<String, Connection>()

  fun open(
    origin: String,
    routeId: String,
    credential: ByteArray,
    timeoutMs: Long,
  ): NativeRelayAccepted {
    val url = relayUrl(origin)
    val queue = EventQueue()
    val joinFrame = buildJoinFrame(routeId, credential)
    credential.fill(0)
    val request = try {
      Request.Builder().url(url).build()
    } catch (_: Exception) {
      joinFrame.fill(0)
      throw SovrelRelayException("protocol_error")
    }
    val expectedUrl = request.url
    val socket = client.newWebSocket(
      request,
      object : WebSocketListener() {
        override fun onOpen(webSocket: WebSocket, response: Response) {
          if (response.request.url != expectedUrl) {
            joinFrame.fill(0)
            queue.offerControl(Event.Failed("protocol_error"))
            webSocket.cancel()
            return
          }
          val encoded = joinFrame.toByteString()
          joinFrame.fill(0)
          if (!webSocket.send(encoded)) {
            queue.offerControl(Event.Failed("transport_offline"))
          }
        }

        override fun onMessage(webSocket: WebSocket, bytes: ByteString) {
          if (bytes.size == 0) {
            queue.offerControl(Event.Closed(1002, "invalid_frame"))
            webSocket.close(1002, "invalid_frame")
            return
          }
          if (!queue.offerBinary(bytes.toByteArray())) {
            queue.failSlowConsumer()
            webSocket.close(4008, "slow_consumer")
          }
        }

        override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
          queue.offerControl(Event.Closed(code, reason.take(120)))
          webSocket.close(1000, null)
        }

        override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
          queue.offerControl(Event.Closed(code, reason.take(120)))
        }

        override fun onFailure(webSocket: WebSocket, error: Throwable, response: Response?) {
          val code = if (response?.code == 403) "join_rejected" else "transport_offline"
          queue.offerControl(Event.Failed(code))
        }
      },
    )
    val first = try {
      queue.poll(timeoutMs.coerceIn(1, 60_000), TimeUnit.MILLISECONDS)
    } catch (_: InterruptedException) {
      Thread.currentThread().interrupt()
      null
    } ?: run {
      joinFrame.fill(0)
      socket.cancel()
      throw SovrelRelayException("join_timeout")
    }
    val accepted = try {
      when (first) {
        is Event.Binary -> parseAccepted(first.bytes)
        is Event.Closed -> throw SovrelRelayException(closeCodeToError(first.code))
        is Event.Failed -> throw SovrelRelayException(first.code)
      }
    } catch (error: Throwable) {
      joinFrame.fill(0)
      socket.cancel()
      throw error
    }
    if (!queue.setLimit(accepted.maxQueuedBytes)) {
      queue.failSlowConsumer()
      socket.close(4008, "slow_consumer")
      throw SovrelRelayException("slow_consumer")
    }
    val handleId = "relay:v1:${UUID.randomUUID().toString().replace("-", "")}"
    connections[handleId] = Connection(
      socket = socket,
      queue = queue,
      maxFrameBytes = accepted.maxFrameBytes,
      maxQueuedBytes = accepted.maxQueuedBytes,
    )
    return accepted.copy(handleId = handleId)
  }

  fun send(handleId: String, frame: ByteArray) {
    val connection = connections[handleId]
      ?: throw SovrelRelayException("transport_offline")
    if (frame.isEmpty()) throw SovrelRelayException("protocol_error")
    if (frame.size.toLong() > connection.maxFrameBytes) throw SovrelRelayException("message_too_large")
    if (!connection.socket.send(frame.toByteString())) {
      throw SovrelRelayException("transport_offline")
    }
  }

  fun poll(handleId: String, timeoutMs: Int): NativeRelayPoll {
    val connection = connections[handleId]
      ?: return NativeRelayPoll("closed", code = 1006, reason = "transport_offline")
    val event = try {
      connection.queue.poll(timeoutMs.coerceIn(1, 5_000).toLong(), TimeUnit.MILLISECONDS)
    } catch (_: InterruptedException) {
      Thread.currentThread().interrupt()
      null
    } ?: return NativeRelayPoll("timeout")
    return when (event) {
      is Event.Binary -> {
        if (event.bytes.size.toLong() > connection.maxFrameBytes) {
          connections.remove(handleId)
          connection.socket.cancel()
          NativeRelayPoll("closed", code = 1009, reason = "message_too_large")
        } else {
          NativeRelayPoll("frame", bytes = event.bytes)
        }
      }
      is Event.Closed -> {
        connections.remove(handleId)
        NativeRelayPoll("closed", code = event.code, reason = event.reason)
      }
      is Event.Failed -> {
        connections.remove(handleId)
        NativeRelayPoll("closed", code = 1006, reason = event.code)
      }
    }
  }

  fun close(handleId: String, code: Int, reason: String) {
    val connection = connections.remove(handleId) ?: return
    connection.socket.close(code.coerceIn(1000, 4999), reason.take(120))
  }

  private fun buildJoinFrame(routeId: String, credential: ByteArray): ByteArray {
    val route = routeId.toByteArray(Charsets.US_ASCII)
    if (
      route.size !in 16..128 ||
      route.any { !(it.isAsciiAlphanumeric() || it == '_'.code.toByte() || it == '-'.code.toByte()) } ||
      credential.size !in 16..2048
    ) {
      throw SovrelRelayException("join_rejected")
    }
    val header = ByteArray(12)
    header[0] = 0x53
    header[1] = 0x52
    header[2] = 0x4c
    header[3] = 0x31
    header[4] = 1
    header[5] = 2
    header[8] = route.size.toByte()
    header[10] = ((credential.size ushr 8) and 0xff).toByte()
    header[11] = (credential.size and 0xff).toByte()
    return header + route + credential
  }

  private fun relayUrl(origin: String): String {
    if (origin.length > 300) throw SovrelRelayException("protocol_error")
    val uri = try {
      URI(origin)
    } catch (_: Exception) {
      throw SovrelRelayException("protocol_error")
    }
    if (
      uri.scheme != "wss" ||
      uri.host.isNullOrBlank() ||
      uri.rawUserInfo != null ||
      uri.rawQuery != null ||
      uri.rawFragment != null ||
      !(uri.rawPath.isNullOrEmpty() || uri.rawPath == "/")
    ) {
      throw SovrelRelayException("protocol_error")
    }
    return "${origin.trimEnd('/')}/relay/v1"
  }

  private fun parseAccepted(bytes: ByteArray): NativeRelayAccepted {
    if (
      bytes.size != 36 ||
      bytes[0] != 0x53.toByte() ||
      bytes[1] != 0x52.toByte() ||
      bytes[2] != 0x4c.toByte() ||
      bytes[3] != 0x31.toByte() ||
      bytes[4] != 2.toByte() ||
      bytes[5] != 2.toByte() ||
      bytes[6] != 0.toByte() ||
      bytes[7] != 0.toByte() ||
      bytes[8] != 0.toByte() ||
      bytes[9] != 0.toByte() ||
      bytes[10] != 0.toByte() ||
      bytes[11] != 24.toByte()
    ) {
      throw SovrelRelayException("protocol_error")
    }
    val buffer = ByteBuffer.wrap(bytes, 12, 24)
    val high = buffer.long
    val low = buffer.long
    val uuid = UUID(high, low).toString()
    val maxFrame = buffer.int.toLong() and 0xffff_ffffL
    val maxQueued = buffer.int.toLong() and 0xffff_ffffL
    if (maxFrame < 4096L || maxQueued <= 0L) {
      throw SovrelRelayException("protocol_error")
    }
    return NativeRelayAccepted(
      handleId = "",
      connectionId = uuid,
      maxFrameBytes = maxFrame,
      maxQueuedBytes = maxQueued,
    )
  }

  private fun closeCodeToError(code: Int): String = when (code) {
    4001 -> "join_rejected"
    4002 -> "protocol_error"
    4003 -> "route_not_found"
    4004 -> "role_occupied"
    4005 -> "counterpart_offline"
    4008 -> "slow_consumer"
    4009 -> "heartbeat_timeout"
    4010 -> "capacity_exceeded"
    4011 -> "control_unavailable"
    1009 -> "message_too_large"
    else -> "transport_offline"
  }

  private fun Byte.isAsciiAlphanumeric(): Boolean =
    this in '0'.code.toByte()..'9'.code.toByte() ||
      this in 'A'.code.toByte()..'Z'.code.toByte() ||
      this in 'a'.code.toByte()..'z'.code.toByte()

  companion object {
    private const val RELAY_MAX_CONTROL_BYTES = 4096L
  }
}
