import Foundation
import Security

/// Small wrapper over generic-password Keychain items, in the data-protection keychain on every
/// platform (on the Mac that's the iOS-style keychain, tied to the team and app rather than to
/// one build's code signature, so a rebuild can still read what an earlier build saved).
enum Keychain {
    private static let service = "com.sidebyrner.planner"

    private static func query(_ account: String, group: String?) -> [String: Any] {
        var q: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
            kSecUseDataProtectionKeychain as String: true,
        ]
        if let group { q[kSecAttrAccessGroup as String] = group }
        return q
    }

    /// The value in `group`, or in any group this app can see when `group` is nil.
    static func read(account: String, group: String? = nil) -> String? {
        var q = query(account, group: group)
        q[kSecReturnData as String] = true
        q[kSecMatchLimit as String] = kSecMatchLimitOne
        var result: AnyObject?
        guard SecItemCopyMatching(q as CFDictionary, &result) == errSecSuccess, let data = result as? Data else { return nil }
        return String(data: data, encoding: .utf8)
    }

    /// Saves `value` in `group` (or the app's default group), updating it in place. Never deletes
    /// anything in another group. Returns false if the Keychain refused (no entitlement for it).
    @discardableResult
    static func write(_ value: String, account: String, group: String? = nil) -> Bool {
        let q = query(account, group: group)
        let data = [kSecValueData as String: Data(value.utf8)] as CFDictionary
        let updated = SecItemUpdate(q as CFDictionary, data)
        if updated == errSecSuccess { return true }
        guard updated == errSecItemNotFound else { return false }
        var item = q
        item[kSecValueData as String] = Data(value.utf8)
        item[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlock
        return SecItemAdd(item as CFDictionary, nil) == errSecSuccess
    }

    /// Removes the item from every group this app can see (clearing the token on purpose).
    static func delete(account: String) {
        SecItemDelete(query(account, group: nil) as CFDictionary)
        #if os(macOS)
        SecItemDelete([kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service, kSecAttrAccount as String: account] as CFDictionary)
        #endif
    }

    #if os(macOS)
    /// What earlier Mac builds saved in the old file-based login keychain.
    static func readLegacyMac(account: String) -> String? {
        let q: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
            kSecReturnData as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne,
        ]
        var result: AnyObject?
        guard SecItemCopyMatching(q as CFDictionary, &result) == errSecSuccess, let data = result as? Data else { return nil }
        return String(data: data, encoding: .utf8)
    }
    #endif

    /// The team-prefixed form of `suffix` ("H9B7A5KQP3.com.sidebyrner.planner.shared"), worked
    /// out at run time from where the Keychain files a new item by default. Nil without signing.
    static func teamGroup(_ suffix: String) -> String? {
        let probe = "team-probe"
        var q = query(probe, group: nil)
        q[kSecValueData as String] = Data("x".utf8)
        q[kSecReturnAttributes as String] = true
        var result: AnyObject?
        var status = SecItemAdd(q as CFDictionary, &result)
        if status == errSecDuplicateItem {
            var find = query(probe, group: nil)
            find[kSecReturnAttributes as String] = true
            find[kSecMatchLimit as String] = kSecMatchLimitOne
            status = SecItemCopyMatching(find as CFDictionary, &result)
        }
        SecItemDelete(query(probe, group: nil) as CFDictionary)
        guard status == errSecSuccess, let group = (result as? [String: Any])?[kSecAttrAccessGroup as String] as? String,
              let prefix = group.split(separator: ".").first, prefix.count == 10 else { return nil }
        return "\(prefix).\(suffix)"
    }
}

/// The server address and device token, shared by the app, its widget, Siri and the share
/// extension, and kept across rebuilds.
///
/// Kept in three places, read in this order and copied to whichever are missing it:
/// 1. the Keychain group shared with the extensions,
/// 2. the app's own Keychain (and, on the Mac, the old login keychain of earlier builds),
/// 3. a file in the App Group (`SharedStore`), so a build signed differently still finds it.
enum SharedCredentials {
    static let tokenAccount = "deviceToken"
    static let serverAccount = "serverURL"
    private static let suffix = "com.sidebyrner.planner.shared"

    /// "<team>.com.sidebyrner.planner.shared": from Info.plist when it was filled in at build
    /// time, else worked out from the Keychain.
    static let group: String? = {
        let value = Bundle.main.object(forInfoDictionaryKey: "PlannerKeychainGroup") as? String
        if let value, !value.hasPrefix("$("), value.split(separator: ".").first?.count == 10 { return value }
        return Keychain.teamGroup(suffix)
    }()

    static var token: String? {
        get { read(tokenAccount) }
        set { write(newValue, tokenAccount) }
    }

    static var serverURL: String? {
        get { read(serverAccount) ?? UserDefaults.standard.string(forKey: "serverURL") }
        set { write(newValue, serverAccount) }
    }

    /// One place a credential can live.
    struct Slot {
        var name: String
        var read: () -> String?
        var write: (String) -> Bool
    }

    private static func slots(_ account: String) -> [Slot] {
        var slots: [Slot] = []
        if let group {
            slots.append(Slot(name: "shared", read: { Keychain.read(account: account, group: group) }, write: { Keychain.write($0, account: account, group: group) }))
        }
        slots.append(Slot(name: "app", read: { Keychain.read(account: account) }, write: { Keychain.write($0, account: account) }))
        #if os(macOS)
        slots.append(Slot(name: "legacy", read: { Keychain.readLegacyMac(account: account) }, write: { _ in true }))
        #endif
        slots.append(Slot(name: "appGroup", read: { SharedStore.credential(account) }, write: { SharedStore.setCredential($0, account) }))
        return slots
    }

    /// The first place that has it, copied into every place that doesn't.
    static func resolve(_ slots: [Slot]) -> String? {
        let values = slots.map { $0.read() }
        guard let value = values.compactMap({ $0 }).first(where: { !$0.isEmpty }) else { return nil }
        for (slot, current) in zip(slots, values) where current != value { _ = slot.write(value) }
        return value
    }

    private static func read(_ account: String) -> String? {
        resolve(slots(account))
    }

    private static func write(_ value: String?, _ account: String) {
        guard let value, !value.isEmpty else {
            Keychain.delete(account: account)
            SharedStore.setCredential(nil, account)
            return
        }
        for slot in slots(account) { _ = slot.write(value) }
    }

    /// Where the token is saved now, for Settings: in the shared Keychain (what the widget and
    /// Siri read), and in the App Group copy.
    static func tokenStatus() -> (shared: Bool, appGroup: Bool) {
        (group.flatMap { Keychain.read(account: tokenAccount, group: $0) } != nil, SharedStore.credential(tokenAccount) != nil)
    }
}
