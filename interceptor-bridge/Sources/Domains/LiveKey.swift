import Carbon
import Foundation
import InputKeycodes

/// The talk key for `interceptor live`.
///
/// `RegisterEventHotKey` is the one macOS call that gives a press and a release for a global
/// key without the key reaching the app in front (CarbonEvents.h: "Registers a global hot key
/// based on the virtual key code and modifiers you pass in"). A global `NSEvent` monitor cannot
/// do it: "you can only observe the event; you cannot modify or otherwise prevent the event
/// from being delivered".
struct LiveKeyCombo: Equatable, Sendable {
    let keyCode: UInt32
    let carbonModifiers: UInt32
    let label: String

    static let controlOptionSpace = "ctrl+option+space"
    static let controlShiftSpace = "ctrl+shift+space"

    /// "ctrl+space", "ctrl+shift+space", "f5". One key, with a modifier unless it is F1 to F12.
    static func parse(_ text: String) -> LiveKeyCombo? {
        guard let chord = InputKeycodes.macChord(text) else { return nil }
        let key = text.split(separator: "+").last.map { $0.trimmingCharacters(in: .whitespaces).lowercased() } ?? ""
        let functionKey = key.hasPrefix("f") && Int(key.dropFirst()) != nil
        guard !chord.modifiers.isEmpty || functionKey else { return nil }
        var mask: UInt32 = 0
        var names: [String] = []
        let table: [(String, String, Int)] = [("control", "ctrl", controlKey), ("shift", "shift", shiftKey), ("option", "option", optionKey), ("command", "cmd", cmdKey)]
        for (name, short, bit) in table where chord.modifiers.contains(name) {
            mask |= UInt32(bit)
            names.append(short)
        }
        return LiveKeyCombo(keyCode: UInt32(chord.code), carbonModifiers: mask, label: (names + [key]).joined(separator: "+"))
    }

    /// macOS itself takes a combination when the matching input-source shortcut is on and more
    /// than one keyboard layout is enabled: Control+Space is "Select the previous input source"
    /// (symbolic hot key 60) and Control+Option+Space is "Select next source in Input menu" (61).
    /// A shortcut counts as on when its entry is missing, which is the system default. One the
    /// person has moved to other keys no longer takes ours: its saved parameters are the
    /// character, the key code (49 is Space) and the modifier mask.
    static func systemOwns(_ label: String, symbolicHotKeys: [String: Any]?, inputSources: Int) -> Bool {
        guard let (id, mask) = ["ctrl+space": ("60", 262_144), controlOptionSpace: ("61", 786_432)][label] else { return false }
        let entry = symbolicHotKeys?[id] as? [String: Any]
        let enabled = (entry?["enabled"] as? Bool) ?? true
        if let saved = (entry?["value"] as? [String: Any])?["parameters"] as? [NSNumber], saved.count >= 3,
           saved[1].intValue != 49 || saved[2].intValue != mask { return false }
        return enabled && inputSources > 1
    }

    /// Control+Option+Space, or Control+Shift+Space on a Mac where macOS owns the first.
    static func defaultLabel() -> (label: String, fellBack: Bool) {
        let hotKeys = UserDefaults(suiteName: "com.apple.symbolichotkeys")?.dictionary(forKey: "AppleSymbolicHotKeys")
        let sources = UserDefaults(suiteName: "com.apple.HIToolbox")?.array(forKey: "AppleEnabledInputSources")?.count ?? 1
        let taken = systemOwns(controlOptionSpace, symbolicHotKeys: hotKeys, inputSources: sources)
        return (taken ? controlShiftSpace : controlOptionSpace, taken)
    }
}

/// One registered hot key. Main thread only (Carbon: "Not thread safe").
final class LiveHotKey: @unchecked Sendable {
    private var hotKeyRef: EventHotKeyRef?
    private var handlerRef: EventHandlerRef?
    private let onPress: @Sendable () -> Void
    private let onRelease: @Sendable () -> Void
    /// Which hot key this is. The helper app has two: the talk key (1) and the shortcut that
    /// opens Interceptor Live (2).
    fileprivate let id: UInt32

    init(id: UInt32 = 1, onPress: @escaping @Sendable () -> Void, onRelease: @escaping @Sendable () -> Void) {
        self.id = id
        self.onPress = onPress
        self.onRelease = onRelease
    }

    func register(_ combo: LiveKeyCombo) -> OSStatus {
        unregister()
        var types = [
            EventTypeSpec(eventClass: OSType(kEventClassKeyboard), eventKind: UInt32(kEventHotKeyPressed)),
            EventTypeSpec(eventClass: OSType(kEventClassKeyboard), eventKind: UInt32(kEventHotKeyReleased)),
        ]
        var status = InstallEventHandler(GetApplicationEventTarget(), liveHotKeyCallback, types.count, &types, Unmanaged.passUnretained(self).toOpaque(), &handlerRef)
        guard status == noErr else { return status }
        // 'INTC': the same four characters Interceptor uses to tag its own synthetic events.
        let hotKeyID = EventHotKeyID(signature: 0x494E_5443, id: id)
        status = RegisterEventHotKey(combo.keyCode, combo.carbonModifiers, hotKeyID, GetApplicationEventTarget(), 0, &hotKeyRef)
        if status != noErr { unregister() }
        return status
    }

    func unregister() {
        if let hotKeyRef { UnregisterEventHotKey(hotKeyRef) }
        hotKeyRef = nil
        if let handlerRef { RemoveEventHandler(handlerRef) }
        handlerRef = nil
    }

    fileprivate func fire(_ kind: UInt32) {
        if kind == UInt32(kEventHotKeyPressed) { onPress() } else if kind == UInt32(kEventHotKeyReleased) { onRelease() }
    }
}

private func liveHotKeyCallback(_: EventHandlerCallRef?, _ event: EventRef?, _ userData: UnsafeMutableRawPointer?) -> OSStatus {
    guard let event, let userData else { return OSStatus(eventNotHandledErr) }
    let key = Unmanaged<LiveHotKey>.fromOpaque(userData).takeUnretainedValue()
    // Each hot key installs its own handler on the same target, so every handler sees every
    // hot key. One that is not for this key says so and the event goes on to the next handler.
    var pressed = EventHotKeyID()
    let status = GetEventParameter(event, EventParamName(kEventParamDirectObject), EventParamType(typeEventHotKeyID), nil, MemoryLayout<EventHotKeyID>.size, nil, &pressed)
    guard status == noErr, pressed.id == key.id else { return OSStatus(eventNotHandledErr) }
    key.fire(GetEventKind(event))
    return noErr
}
