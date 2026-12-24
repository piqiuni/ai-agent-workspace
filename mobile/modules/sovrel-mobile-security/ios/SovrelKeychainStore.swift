import Foundation
import Security

final class SovrelKeychainStore {
  private let service = "com.sovrel.mobile.security.v1"

  func readData(_ account: String) throws -> Data? {
    var result: CFTypeRef?
    let status = SecItemCopyMatching(query(account, returningData: true) as CFDictionary, &result)
    if status == errSecItemNotFound {
      return nil
    }
    guard status == errSecSuccess, let data = result as? Data else {
      throw sovrelError("keystore_unavailable")
    }
    return data
  }

  func writeData(_ account: String, value: Data) throws {
    let attributes: [String: Any] = [
      kSecValueData as String: value,
      kSecAttrAccessible as String: kSecAttrAccessibleWhenUnlockedThisDeviceOnly,
    ]
    let updateStatus = SecItemUpdate(
      query(account, returningData: false) as CFDictionary,
      attributes as CFDictionary
    )
    if updateStatus == errSecSuccess {
      return
    }
    guard updateStatus == errSecItemNotFound else {
      throw sovrelError("keystore_unavailable")
    }
    var insert = query(account, returningData: false)
    insert.merge(attributes) { _, new in new }
    guard SecItemAdd(insert as CFDictionary, nil) == errSecSuccess else {
      throw sovrelError("keystore_unavailable")
    }
  }

  func read(_ account: String) throws -> [String: Any]? {
    var result: CFTypeRef?
    let status = SecItemCopyMatching(
      query(account, returningData: true) as CFDictionary,
      &result
    )
    if status == errSecItemNotFound {
      return nil
    }
    guard status == errSecSuccess, var data = result as? Data else {
      throw sovrelError("keystore_unavailable")
    }
    defer { data.resetBytes(in: 0..<data.count) }
    guard let value = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
      throw sovrelError("keystore_unavailable")
    }
    return value
  }

  func write(_ account: String, value: [String: Any]) throws {
    var data = try JSONSerialization.data(withJSONObject: value, options: [])
    defer { data.resetBytes(in: 0..<data.count) }
    let attributes: [String: Any] = [
      kSecValueData as String: data,
      kSecAttrAccessible as String: kSecAttrAccessibleWhenUnlockedThisDeviceOnly,
    ]
    let updateStatus = SecItemUpdate(
      query(account, returningData: false) as CFDictionary,
      attributes as CFDictionary
    )
    if updateStatus == errSecSuccess {
      return
    }
    guard updateStatus == errSecItemNotFound else {
      throw sovrelError("keystore_unavailable")
    }
    var insert = query(account, returningData: false)
    insert.merge(attributes) { _, new in new }
    let addStatus = SecItemAdd(insert as CFDictionary, nil)
    guard addStatus == errSecSuccess else {
      throw sovrelError("keystore_unavailable")
    }
  }

  func remove(_ account: String) throws {
    let status = SecItemDelete(query(account, returningData: false) as CFDictionary)
    guard status == errSecSuccess || status == errSecItemNotFound else {
      throw sovrelError("keystore_unavailable")
    }
  }

  func clear() throws {
    let query: [String: Any] = [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: service,
      kSecUseDataProtectionKeychain as String: true,
    ]
    let status = SecItemDelete(query as CFDictionary)
    guard status == errSecSuccess || status == errSecItemNotFound else {
      throw sovrelError("keystore_unavailable")
    }
  }

  private func query(_ account: String, returningData: Bool) -> [String: Any] {
    var value: [String: Any] = [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: service,
      kSecAttrAccount as String: account,
      kSecUseDataProtectionKeychain as String: true,
    ]
    if returningData {
      value[kSecReturnData as String] = true
      value[kSecMatchLimit as String] = kSecMatchLimitOne
    }
    return value
  }
}
