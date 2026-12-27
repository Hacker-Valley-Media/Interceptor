import AppKit
import AVFoundation
import Carbon
import Foundation

/// `interceptor macro` in the helper app: the key that opens the tray, the messages a recording or
/// a run sends about itself, and the commands the tray runs. It knows nothing of how a macro is
/// recorded or run: that is the CLI's.
final class MacroDomain: DomainHandler, @unchecked Sendable {
    private let live: LiveDomain
    // Main thread only.
    private var key = "" { didSet { let key = key; MainActor.assumeIsolated { panel.key = key } } }
    private var hotKey: LiveHotKey?
    /// Live's keys are 1 and 2. The new macros key is held before the old one is let go, so it needs a number of its own.
    private var keyID: UInt32 = 3
    private var problem = ""
    private var opens = true
    @MainActor private lazy var panel = MacroPanel(live: live)

    init(live: LiveDomain) { self.live = live }

    func handle(_ command: String, action: [String: Any], completion: @escaping @Sendable ([String: Any]) -> Void) {
        let sub = action["sub"] as? String ?? (command == "macro" ? "status" : command)
        let box = UncheckedSendableBox(action)
        switch sub {
        case "show":
            switch MacroActivity.read(action) {
            case .failure(let failure): completion(WireFormat.error(failure.text))
            case .success(var state):
                // Refused at once: a recording on the pill that its own Stop cannot reach would be worse than none.
                guard let owner = MacroFiles.owner(of: state.id) else { completion(WireFormat.error("no recording or run has the id \(state.id.prefix(64))")); return }
                state.pid = owner.pid
                state.control = owner.control
                DispatchQueue.main.async { [self, state] in completion(WireFormat.success(["shown": panel.show(state)])) }
            }
        case "draft":
            guard let id = action["id"] as? String, let draft = Self.decode(MacroDraft.self, action["draft"]) else {
                completion(WireFormat.error("macro draft needs an id and a draft")); return
            }
            DispatchQueue.main.async { [self] in panel.took(draft, id: id); completion(WireFormat.success(["taken": true])) }
        case "open":
            DispatchQueue.main.async { [self] in
                let problem = panel.open(box.value["face"] as? String ?? "macros", record: box.value["record"] as? String)
                completion(problem.map { WireFormat.error($0) } ?? WireFormat.success(["face": panel.model.face.rawValue]))
            }
        case "front":
            DispatchQueue.main.async { completion(WireFormat.success(MacroPanel.front())) }
        case "status":
            DispatchQueue.main.async { [self] in
                var reply: [String: Any] = ["key": key, "openKey": opens, "face": panel.model.face.rawValue, "keyboard": panel.hasKeyboard,
                                            "liveOn": live.isOn, "liveAnswering": live.liveAnswering]
                if !problem.isEmpty { reply["keyProblem"] = problem }
                if let id = panel.board.front?.id { reply["id"] = id }
                completion(WireFormat.success(reply))
            }
        case "checkkey":
            DispatchQueue.main.async { [self] in
                switch check(box.value["key"] as? String ?? "") {
                case .success(let combo): completion(WireFormat.success(["key": combo.label]))
                case .failure(let failure): completion(WireFormat.error(failure.text))
                }
            }
        case "key":
            DispatchQueue.main.async { [self] in
                if let problem = hold(box.value["key"] as? String ?? "", enabled: box.value["enabled"] as? Bool ?? true) { completion(WireFormat.error(problem)); return }
                completion(WireFormat.success(["key": key]))
            }
        default:
            completion(WireFormat.error("macro \(sub) is not a macro command (show, draft, open, front, status, key, checkkey)"))
        }
    }

    static func decode<T: Decodable>(_ type: T.Type, _ value: Any?) -> T? {
        guard let value, JSONSerialization.isValidJSONObject(value), let data = try? JSONSerialization.data(withJSONObject: value) else { return nil }
        return try? JSONDecoder().decode(type, from: data)
    }

    // MARK: the key

    /// Called once when the helper app launches, after Live has its own key.
    func registerSavedKey() {
        let saved = MacroSettings.read(FileManager.default.contents(atPath: MacroFiles.folder + "/config.json"))
        DispatchQueue.main.async { [self] in
            // Made now: the macros button on Live's pill works also when there is no key.
            panel.key = ""
            if let problem = hold(saved.key, enabled: saved.openKey) { Platform.log("macros key not registered: \(problem)") }
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 2) { [self] in if opens { panel.warm() } }
    }

    /// Main thread. Whether `text` can be the macros key, in the words Live uses for its own.
    private func check(_ text: String) -> Result<LiveKeyCombo, MacroFailure> {
        guard let combo = LiveKeyCombo.parse(text.isEmpty ? MacroSettings.defaultKey : text) else { return .failure(MacroFailure(LiveDomain.notAKey(text))) }
        return Self.conflict(combo, talkKeys: live.talkKeys, system: Self.systemKeys()).map { .failure(MacroFailure($0)) } ?? .success(combo)
    }

    /// Why a combination cannot be the macros key, or nil. `system`: the shortcuts macOS has for
    /// itself and that are on. macOS takes those first, and registering one succeeds all the same.
    static func conflict(_ combo: LiveKeyCombo, talkKeys: [String], system: [(code: UInt32, modifiers: UInt32)]) -> String? {
        if talkKeys.contains(combo.label) { return "\(combo.label) is the key you talk with; choose a different combination for macros" }
        let mask = UInt32(cmdKey | shiftKey | optionKey | controlKey)
        if system.contains(where: { $0.code == combo.keyCode && $0.modifiers & mask == combo.carbonModifiers }) {
            return "macOS uses \(combo.label) itself (System Settings > Keyboard > Keyboard Shortcuts); choose a different combination"
        }
        return nil
    }

    private static func systemKeys() -> [(code: UInt32, modifiers: UInt32)] {
        var list: Unmanaged<CFArray>?
        guard CopySymbolicHotKeys(&list) == noErr, let rows = list?.takeRetainedValue() as? [[String: Any]] else { return [] }
        return rows.compactMap { row in
            guard row[kHISymbolicHotKeyEnabled as String] as? Bool == true, let code = row[kHISymbolicHotKeyCode as String] as? Int,
                  let modifiers = row[kHISymbolicHotKeyModifiers as String] as? Int, code >= 0, modifiers >= 0 else { return nil }
            return (UInt32(truncatingIfNeeded: code), UInt32(truncatingIfNeeded: modifiers))
        }
    }

    /// Main thread. Hold the macros key, or none. Returns why it could not be; the one held before
    /// then stays, and `status` says why there is none when there was none.
    private func hold(_ text: String, enabled: Bool) -> String? {
        guard enabled else { hotKey?.unregister(); hotKey = nil; key = ""; problem = ""; opens = false; return nil }
        opens = true
        let failed: String
        switch check(text) {
        case .failure(let failure): failed = failure.text
        case .success(let combo):
            if combo.label == key { return nil }
            let next = LiveHotKey(id: keyID == 3 ? 4 : 3, onPress: { [weak self] in DispatchQueue.main.async { self?.panel.keyPressed() } }, onRelease: {})
            let status = next.register(combo)
            if status == noErr {
                hotKey?.unregister()
                hotKey = next
                keyID = keyID == 3 ? 4 : 3
                key = combo.label
                problem = ""
                return nil
            }
            failed = "could not register \(combo.label) (status \(status)); another app may own it, so choose a different combination"
        }
        if key.isEmpty { problem = failed }
        return failed
    }
}

/// The microphone of a Mac recording that listens: how loud it is now, for the pill. And whether
/// the person is talking to the agent, whose words are not a note of the recording.
final class MacroMic: @unchecked Sendable {
    static let shared = MacroMic()
    private let lock = NSLock()
    private var last: (level: Double, at: Date) = (0, .distantPast)
    /// Set once at launch.
    var talking: @Sendable () -> Bool = { false }

    func hear(_ buffer: AVAudioPCMBuffer) {
        guard let samples = buffer.floatChannelData?[0], buffer.frameLength > 0 else { return }
        var sum: Float = 0
        for k in 0..<Int(buffer.frameLength) { sum += samples[k] * samples[k] }
        let level = Self.level(rms: Double((sum / Float(buffer.frameLength)).squareRoot()))
        lock.withLock { last = (level, Date()) }
    }

    /// 0 for a quiet room, 1 for a loud voice close by.
    static func level(rms: Double) -> Double { rms <= 0 ? 0 : min(1, max(0, (20 * log10(rms) + 55) / 40)) }

    var level: Double { lock.withLock { Date().timeIntervalSince(last.at) < 0.5 ? last.level : 0 } }
}

/// The commands the tray runs: `/usr/local/bin/interceptor macro … --json`, directly. The answer
/// goes to a file and not through a pipe, so a recording started with `--detach`, which lives on,
/// cannot hold the answer open.
enum MacroCLI {
    typealias Run = @Sendable (_ arguments: [String], _ limit: TimeInterval, _ done: @escaping @Sendable (Result<Data, MacroFailure>) -> Void) -> Void

    static let run: Run = { arguments, limit, done in
        DispatchQueue.global(qos: .userInitiated).async {
            let base = NSTemporaryDirectory() + "interceptor-macro-\(UUID().uuidString)", files = [base + ".json", base + ".err"]
            for file in files { FileManager.default.createFile(atPath: file, contents: nil, attributes: [.posixPermissions: 0o600]) }
            let once = AtomicFlag()
            let answer: @Sendable (Result<Data, MacroFailure>) -> Void = { result in
                guard once.set() else { return }
                for file in files { try? FileManager.default.removeItem(atPath: file) }
                done(result)
            }
            let process = Process()
            process.executableURL = URL(fileURLWithPath: "/usr/local/bin/interceptor")
            process.arguments = arguments
            process.currentDirectoryURL = URL(fileURLWithPath: NSHomeDirectory())
            process.standardInput = FileHandle.nullDevice
            process.standardOutput = FileHandle(forWritingAtPath: files[0])
            process.standardError = FileHandle(forWritingAtPath: files[1])
            process.terminationHandler = { ended in
                let out = FileManager.default.contents(atPath: files[0]) ?? Data()
                answer(read(out, errors: String(decoding: FileManager.default.contents(atPath: files[1]) ?? Data(), as: UTF8.self), code: ended.terminationStatus))
            }
            do { try process.run() } catch { answer(.failure(MacroFailure("could not run interceptor: \(error.localizedDescription)"))); return }
            let running = UncheckedSendableBox(process)
            DispatchQueue.global().asyncAfter(deadline: .now() + limit) {
                guard running.value.isRunning else { return }
                answer(.failure(MacroFailure("interceptor \(arguments.prefix(3).joined(separator: " ")) did not answer in \(Int(limit)) seconds")))
                running.value.terminate()
            }
        }
    }

    /// The answer: `{"success":true,"data":…}` gives its data, `{"success":false,"error":…}` the reason.
    /// A command without that envelope gives what it printed.
    static func read(_ output: Data, errors: String, code: Int32) -> Result<Data, MacroFailure> {
        let object = try? JSONSerialization.jsonObject(with: output, options: [.fragmentsAllowed])
        if let reply = object as? [String: Any], let success = reply["success"] as? Bool {
            guard success else { return .failure(MacroFailure(reply["error"] as? String ?? "interceptor did not say why")) }
            return .success((try? JSONSerialization.data(withJSONObject: reply["data"] ?? [:], options: [.fragmentsAllowed])) ?? Data("{}".utf8))
        }
        if code == 0, object != nil { return .success(output) }
        let said = LiveDomain.lastError(in: errors)
        return .failure(MacroFailure(said.isEmpty ? "interceptor stopped with code \(code)" : said))
    }
}
