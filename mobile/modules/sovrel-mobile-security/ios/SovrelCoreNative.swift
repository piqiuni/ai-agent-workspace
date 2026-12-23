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
}
