import Foundation

struct NativeRelayAccepted {
  let handleId: String
  let connectionId: String
  let maxFrameBytes: Int
  let maxQueuedBytes: Int
}

struct NativeRelayPoll {
  let kind: String
  let bytes: Data?
  let code: Int
  let reason: String
}

final class SovrelRelayTransport: NSObject, URLSessionWebSocketDelegate {
  private enum Event {
    case binary(Data)
    case closed(code: Int, reason: String)
  }

  private final class Connection {
    let socket: URLSessionWebSocketTask
    let maxFrameBytes: Int
    let maxQueuedBytes: Int
    let condition = NSCondition()
    var events: [Event] = []
    var queuedBytes = 0
    var closed = false

    init(socket: URLSessionWebSocketTask, maxFrameBytes: Int, maxQueuedBytes: Int) {
      self.socket = socket
      self.maxFrameBytes = maxFrameBytes
      self.maxQueuedBytes = maxQueuedBytes
    }

    func enqueue(_ event: Event) -> Bool {
      condition.lock()
      defer { condition.unlock() }
      if closed { return false }
      if case .binary(let data) = event {
        if data.isEmpty {
          events.removeAll(keepingCapacity: true)
          queuedBytes = 0
          events.append(.closed(code: 1002, reason: "invalid_frame"))
          closed = true
          condition.broadcast()
          return false
        }
        if queuedBytes + data.count > maxQueuedBytes {
          events.removeAll(keepingCapacity: true)
          queuedBytes = 0
          events.append(.closed(code: 4008, reason: "slow_consumer"))
          closed = true
          condition.broadcast()
          return false
        }
        queuedBytes += data.count
      }
      events.append(event)
      condition.broadcast()
      return true
    }

    func markClosed() {
      condition.lock()
      closed = true
      condition.broadcast()
      condition.unlock()
    }

    func next(timeoutMs: Int) -> NativeRelayPoll {
      let deadline = Date().addingTimeInterval(Double(timeoutMs) / 1000.0)
      condition.lock()
      defer { condition.unlock() }
      while events.isEmpty && !closed {
        if !condition.wait(until: deadline) {
          return NativeRelayPoll(kind: "timeout", bytes: nil, code: 0, reason: "")
        }
      }
      guard !events.isEmpty else {
        return NativeRelayPoll(kind: "closed", bytes: nil, code: 1006, reason: "transport_offline")
      }
      switch events.removeFirst() {
      case .binary(let data):
        queuedBytes -= data.count
        return NativeRelayPoll(kind: "frame", bytes: data, code: 0, reason: "")
      case .closed(let code, let reason):
        return NativeRelayPoll(kind: "closed", bytes: nil, code: code, reason: reason)
      }
    }
  }

  private final class OpenGate {
    let condition = NSCondition()
    var opened = false
    var failure: String?

    func resolveOpened() {
      condition.lock()
      opened = true
      condition.broadcast()
      condition.unlock()
    }

    func resolveFailure(_ code: String) {
      condition.lock()
      if !opened && failure == nil { failure = code }
      condition.broadcast()
      condition.unlock()
    }

    func wait(timeoutMs: Int) -> String? {
      let deadline = Date().addingTimeInterval(Double(max(1, timeoutMs)) / 1000.0)
      condition.lock()
      defer { condition.unlock() }
      while !opened && failure == nil {
        if !condition.wait(until: deadline) { return "join_timeout" }
      }
      return failure
    }
  }

  private final class OpenState {
    let expectedHost: String
    let expectedPort: Int
    let expectedPath: String
    let gate = OpenGate()

    init(expectedHost: String, expectedPort: Int, expectedPath: String) {
      self.expectedHost = expectedHost
      self.expectedPort = expectedPort
      self.expectedPath = expectedPath
    }
  }

  private var session: URLSession!
  private let lock = NSLock()
  private var connections: [String: Connection] = [:]
  private var openStates: [Int: OpenState] = [:]

  override init() {
    let configuration = URLSessionConfiguration.default
    configuration.waitsForConnectivity = false
    configuration.timeoutIntervalForRequest = 15
    configuration.httpShouldSetCookies = false
    configuration.httpCookieStorage = nil
    super.init()
    self.session = URLSession(configuration: configuration, delegate: self, delegateQueue: nil)
  }

  func open(
    origin: String,
    routeId: String,
    credential: Data,
    timeoutMs: Int
  ) async throws -> NativeRelayAccepted {
    guard
      origin.count <= 300,
      var components = URLComponents(string: origin),
      components.scheme == "wss",
      components.host?.isEmpty == false,
      components.user == nil,
      components.password == nil,
      components.query == nil,
      components.fragment == nil,
      components.path.isEmpty || components.path == "/"
    else {
      throw sovrelError("protocol_error")
    }
    components.path = "/relay/v1"
    guard let url = components.url else {
      throw sovrelError("protocol_error")
    }
    var joinFrame = try buildJoinFrame(routeId: routeId, credential: credential)
    let socket = session.webSocketTask(with: url)
    let state = OpenState(
      expectedHost: (components.host ?? "").lowercased(),
      expectedPort: components.port ?? 443,
      expectedPath: "/relay/v1"
    )
    lock.lock()
    openStates[socket.taskIdentifier] = state
    lock.unlock()
    socket.resume()
    let openFailure = state.gate.wait(timeoutMs: timeoutMs)
    lock.lock()
    openStates.removeValue(forKey: socket.taskIdentifier)
    lock.unlock()
    if let openFailure {
      for index in joinFrame.indices { joinFrame[index] = 0 }
      socket.cancel()
      throw sovrelError(openFailure)
    }
    do {
      try await socket.send(.data(joinFrame))
      for index in joinFrame.indices { joinFrame[index] = 0 }
    } catch {
      for index in joinFrame.indices { joinFrame[index] = 0 }
      throw sovrelError("transport_offline")
    }

    // Start one persistent receive pump so a poll timeout never leaves a second receive pending.
    let initial: Data
    do {
      initial = try await receiveFirst(socket: socket, timeoutMs: timeoutMs)
    } catch {
      socket.cancel()
      throw error
    }
    let accepted = try parseAccepted(initial)
    let stored = Connection(
      socket: socket,
      maxFrameBytes: accepted.maxFrameBytes,
      maxQueuedBytes: accepted.maxQueuedBytes
    )
    startReceivePump(socket: socket, connection: stored)
    let handleId = "relay:v1:\(UUID().uuidString.replacingOccurrences(of: "-", with: ""))"
    lock.lock()
    connections[handleId] = stored
    lock.unlock()
    return NativeRelayAccepted(
      handleId: handleId,
      connectionId: accepted.connectionId,
      maxFrameBytes: accepted.maxFrameBytes,
      maxQueuedBytes: accepted.maxQueuedBytes
    )
  }

  func send(handleId: String, frame: Data) async throws {
    let connection = try connection(handleId)
    guard !frame.isEmpty else {
      throw sovrelError("protocol_error")
    }
    guard frame.count <= connection.maxFrameBytes else {
      throw sovrelError("message_too_large")
    }
    do {
      try await connection.socket.send(.data(frame))
    } catch {
      connection.markClosed()
      throw sovrelError("transport_offline")
    }
  }

  func poll(handleId: String, timeoutMs: Int) throws -> NativeRelayPoll {
    let connection = try connection(handleId)
    let result = connection.next(timeoutMs: timeoutMs)
    if result.kind == "closed" {
      lock.lock()
      connections.removeValue(forKey: handleId)
      lock.unlock()
    }
    return result
  }

  func close(handleId: String, code: Int, reason: String) {
    lock.lock()
    let connection = connections.removeValue(forKey: handleId)
    lock.unlock()
    let closeCode: URLSessionWebSocketTask.CloseCode = switch code {
    case 1002: .protocolError
    case 1008: .policyViolation
    case 1009: .messageTooBig
    case 1011: .internalServerError
    default: .normalClosure
    }
    connection?.socket.cancel(with: closeCode, reason: Data(reason.prefix(120).utf8))
    connection?.markClosed()
  }

  func urlSession(
    _ session: URLSession,
    task: URLSessionTask,
    willPerformHTTPRedirection response: HTTPURLResponse,
    newRequest request: URLRequest,
    completionHandler: @escaping (URLRequest?) -> Void
  ) {
    completionHandler(nil)
    lock.lock()
    let state = openStates[task.taskIdentifier]
    lock.unlock()
    state?.gate.resolveFailure("protocol_error")
  }

  func urlSession(
    _ session: URLSession,
    webSocketTask: URLSessionWebSocketTask,
    didOpenWithProtocol protocol: String?
  ) {
    lock.lock()
    let state = openStates[webSocketTask.taskIdentifier]
    lock.unlock()
    guard let state else { return }
    guard let current = webSocketTask.currentRequest?.url ?? webSocketTask.originalRequest?.url,
      sameEndpoint(current, state: state) else {
      state.gate.resolveFailure("protocol_error")
      webSocketTask.cancel(with: .protocolError, reason: Data("endpoint_mismatch".utf8))
      return
    }
    state.gate.resolveOpened()
  }

  func urlSession(
    _ session: URLSession,
    task: URLSessionTask,
    didCompleteWithError error: Error?
  ) {
    guard error != nil else { return }
    lock.lock()
    let state = openStates[task.taskIdentifier]
    lock.unlock()
    state?.gate.resolveFailure("transport_offline")
  }

  private func sameEndpoint(_ url: URL, state: OpenState) -> Bool {
    guard let components = URLComponents(url: url, resolvingAgainstBaseURL: false),
      ["wss", "https"].contains(components.scheme),
      components.user == nil,
      components.password == nil,
      components.query == nil,
      components.fragment == nil,
      components.path == state.expectedPath,
      (components.host ?? "").lowercased() == state.expectedHost,
      (components.port ?? 443) == state.expectedPort
    else { return false }
    return true
  }

  private func connection(_ handleId: String) throws -> Connection {
    lock.lock()
    let value = connections[handleId]
    lock.unlock()
    guard let value else {
      throw sovrelError("transport_offline")
    }
    return value
  }

  private func receiveFirst(socket: URLSessionWebSocketTask, timeoutMs: Int) async throws -> Data {
    try await withThrowingTaskGroup(of: Data.self) { group in
      group.addTask {
        let message: URLSessionWebSocketTask.Message
        do {
          message = try await socket.receive()
        } catch {
          throw sovrelError("transport_offline")
        }
        switch message {
        case .data(let data):
          return data
        case .string:
          throw sovrelError("protocol_error")
        @unknown default:
          throw sovrelError("protocol_error")
        }
      }
      group.addTask {
        try await Task.sleep(nanoseconds: UInt64(max(1, timeoutMs)) * 1_000_000)
        throw sovrelError("join_timeout")
      }
      defer { group.cancelAll() }
      guard let first = try await group.next() else {
        throw sovrelError("join_timeout")
      }
      return first
    }
  }

  private func startReceivePump(socket: URLSessionWebSocketTask, connection: Connection) {
    socket.receive { [weak self, weak connection] result in
      guard let self, let connection else { return }
      switch result {
      case .success(.data(let data)):
        if data.count > connection.maxFrameBytes {
          connection.enqueue(.closed(code: 1009, reason: "message_too_large"))
          socket.cancel(with: .messageTooBig, reason: Data("message_too_large".utf8))
          return
        }
        if !connection.enqueue(.binary(data)) {
          socket.cancel(with: .policyViolation, reason: Data("slow_consumer".utf8))
        } else {
          self.startReceivePump(socket: socket, connection: connection)
        }
      case .success(.string):
        connection.enqueue(.closed(code: 1002, reason: "text_frames_forbidden"))
        socket.cancel(with: .protocolError, reason: Data("text_frames_forbidden".utf8))
      case .success:
        connection.enqueue(.closed(code: 1002, reason: "protocol_error"))
        socket.cancel(with: .protocolError, reason: Data("protocol_error".utf8))
      case .failure:
        connection.enqueue(.closed(code: 1006, reason: "transport_offline"))
      @unknown default:
        connection.enqueue(.closed(code: 1006, reason: "transport_offline"))
      }
    }
  }

  private func buildJoinFrame(routeId: String, credential: Data) throws -> Data {
    let route = Array(routeId.utf8)
    guard
      (16...128).contains(route.count),
      route.allSatisfy({
        ($0 >= 48 && $0 <= 57) || ($0 >= 65 && $0 <= 90) ||
          ($0 >= 97 && $0 <= 122) || $0 == 95 || $0 == 45
      }),
      (16...2048).contains(credential.count)
    else {
      throw sovrelError("join_rejected")
    }
    var frame = Data([0x53, 0x52, 0x4c, 0x31, 1, 2, 0, 0, UInt8(route.count), 0])
    frame.append(UInt8((credential.count >> 8) & 0xff))
    frame.append(UInt8(credential.count & 0xff))
    frame.append(contentsOf: route)
    frame.append(credential)
    return frame
  }

  private func parseAccepted(_ data: Data) throws -> NativeRelayAccepted {
    let bytes = [UInt8](data)
    guard
      bytes.count == 36,
      bytes[0] == 0x53,
      bytes[1] == 0x52,
      bytes[2] == 0x4c,
      bytes[3] == 0x31,
      bytes[4] == 2,
      bytes[5] == 2,
      bytes[6] == 0,
      bytes[7] == 0,
      bytes[8] == 0,
      bytes[9] == 0,
      bytes[10] == 0,
      bytes[11] == 24
    else {
      throw sovrelError("protocol_error")
    }
    let idBytes = Array(bytes[12..<28])
    let hex = idBytes.map { String(format: "%02x", $0) }.joined()
    let part1 = String(hex.prefix(8))
    let part2 = String(hex.dropFirst(8).prefix(4))
    let part3 = String(hex.dropFirst(12).prefix(4))
    let part4 = String(hex.dropFirst(16).prefix(4))
    let part5 = String(hex.dropFirst(20))
    let connectionId = "\(part1)-\(part2)-\(part3)-\(part4)-\(part5)"
    func uint32(_ offset: Int) -> Int {
      (Int(bytes[offset]) << 24) |
        (Int(bytes[offset + 1]) << 16) |
        (Int(bytes[offset + 2]) << 8) |
        Int(bytes[offset + 3])
    }
    let maxFrameBytes = uint32(28)
    let maxQueuedBytes = uint32(32)
    guard maxFrameBytes >= 4096, maxQueuedBytes > 0 else {
      throw sovrelError("protocol_error")
    }
    return NativeRelayAccepted(
      handleId: "",
      connectionId: connectionId,
      maxFrameBytes: maxFrameBytes,
      maxQueuedBytes: maxQueuedBytes
    )
  }
}
