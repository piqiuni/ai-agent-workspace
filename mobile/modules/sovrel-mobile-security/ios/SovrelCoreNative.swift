import ExpoModulesCore
import Foundation

@_silgen_name("sovrel_core_call")
private func sovrel_core_call_c(
  _ input: UnsafePointer<UInt8>?,
  _ inputLength: Int,
  _ output: UnsafeMutablePointer<UnsafeMutablePointer<UInt8>?>?,
  _ outputLength: UnsafeMutablePointer<Int>?
) -> Int32

@_silgen_name("sovrel_core_free")
private func sovrel_core_free_c(
  _ pointer: UnsafeMutablePointer<UInt8>?,
  _ length: Int
)

@_silgen_name("sovrel_core_ssh_inspect")
private func sovrel_core_ssh_inspect_c(
  _ seed: UnsafePointer<UInt8>?,
  _ seedLength: Int,
  _ output: UnsafeMutablePointer<UnsafeMutablePointer<UInt8>?>?,
  _ outputLength: UnsafeMutablePointer<Int>?
) -> Int32

@_silgen_name("sovrel_core_ssh_open")
private func sovrel_core_ssh_open_c(
  _ input: UnsafePointer<UInt8>?,
  _ inputLength: Int,
  _ seed: UnsafePointer<UInt8>?,
  _ seedLength: Int,
  _ output: UnsafeMutablePointer<UnsafeMutablePointer<UInt8>?>?,
  _ outputLength: UnsafeMutablePointer<Int>?
) -> Int32

func sovrelError(_ code: String) -> Exception {
  Exception(name: code, description: code, code: code)
}

enum SovrelCoreNative {
  static func call(_ request: [String: Any]) throws -> [String: Any] {
    var input = try JSONSerialization.data(withJSONObject: request, options: [])
    defer { input.resetBytes(in: 0..<input.count) }
    var outputPointer: UnsafeMutablePointer<UInt8>?
    var outputLength = 0
    let status = input.withUnsafeBytes { rawBuffer in
      sovrel_core_call_c(
        rawBuffer.bindMemory(to: UInt8.self).baseAddress,
        rawBuffer.count,
        &outputPointer,
        &outputLength
      )
    }
    guard status == 0, let outputPointer, outputLength > 0 else {
      throw sovrelError("native_security_unavailable")
    }
    defer { sovrel_core_free_c(outputPointer, outputLength) }
    var output = Data(bytes: outputPointer, count: outputLength)
    defer { output.resetBytes(in: 0..<output.count) }
    guard
      let envelope = try JSONSerialization.jsonObject(with: output) as? [String: Any]
    else {
      throw sovrelError("native_security_unavailable")
    }
    guard envelope["ok"] as? Bool == true else {
      let error = envelope["error"] as? [String: Any]
      let code = error?["code"] as? String ?? "native_security_unavailable"
      throw sovrelError(code)
    }
    return envelope["result"] as? [String: Any] ?? [:]
  }

  static func sshInspect(seed: [UInt8]) throws -> [String: Any] {
    var seedBytes = seed
    defer { for index in seedBytes.indices { seedBytes[index] = 0 } }
    var outputPointer: UnsafeMutablePointer<UInt8>?
    var outputLength = 0
    let status = seedBytes.withUnsafeBytes { rawBuffer in
      sovrel_core_ssh_inspect_c(
        rawBuffer.bindMemory(to: UInt8.self).baseAddress,
        rawBuffer.count,
        &outputPointer,
        &outputLength
      )
    }
    return try decodeSSHOutput(status: status, pointer: outputPointer, length: outputLength)
  }

  static func sshOpen(request: [String: Any], seed: [UInt8]) throws -> [String: Any] {
    var input = try JSONSerialization.data(withJSONObject: request, options: [])
    defer { input.resetBytes(in: 0..<input.count) }
    var seedBytes = seed
    defer { for index in seedBytes.indices { seedBytes[index] = 0 } }
    var outputPointer: UnsafeMutablePointer<UInt8>?
    var outputLength = 0
    let status = input.withUnsafeBytes { inputBuffer in
      seedBytes.withUnsafeBytes { seedBuffer in
        sovrel_core_ssh_open_c(
          inputBuffer.bindMemory(to: UInt8.self).baseAddress,
          inputBuffer.count,
          seedBuffer.bindMemory(to: UInt8.self).baseAddress,
          seedBuffer.count,
          &outputPointer,
          &outputLength
        )
      }
    }
    return try decodeSSHOutput(status: status, pointer: outputPointer, length: outputLength)
  }

  private static func decodeSSHOutput(
    status: Int32,
    pointer: UnsafeMutablePointer<UInt8>?,
    length: Int
  ) throws -> [String: Any] {
    guard status == 0, let pointer, length > 0 else {
      throw sovrelError("native_security_unavailable")
    }
    defer { sovrel_core_free_c(pointer, length) }
    var output = Data(bytes: pointer, count: length)
    defer { output.resetBytes(in: 0..<output.count) }
    guard
      let envelope = try JSONSerialization.jsonObject(with: output) as? [String: Any]
    else {
      throw sovrelError("native_security_unavailable")
    }
    guard envelope["ok"] as? Bool == true else {
      let error = envelope["error"] as? [String: Any]
      let code = error?["code"] as? String ?? "native_security_unavailable"
      throw sovrelError(code)
    }
    return envelope["result"] as? [String: Any] ?? [:]
  }
}
