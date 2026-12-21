import AVFoundation
import Foundation

/// `interceptor live say`: the Mac's built-in voice, spoken from this process.
///
/// The synthesizer lives as long as the helper app. Apple: "The system doesn't automatically
/// retain the speech synthesizer, so you need to manually retain it until speech concludes."
/// Staying loaded is also the speed: the `say` command pays about a second of startup each time.
final class SpeakDomain: NSObject, DomainHandler, AVSpeechSynthesizerDelegate, @unchecked Sendable {
    static let maxCharacters = 2_000
    static let waitLimit: TimeInterval = 120

    private let synthesizer = AVSpeechSynthesizer()
    private let lock = NSLock()
    /// Callers that passed `wait`, keyed by their utterance.
    /// Who is waiting for which utterance. The token tells one wait from a later one for an
    /// utterance that happens to get the same address once the first is gone.
    private var waiters: [ObjectIdentifier: (token: UUID, reply: @Sendable (Bool) -> Void)] = [:]

    override init() {
        super.init()
        synthesizer.delegate = self
    }

    func handle(_ command: String, action: [String: Any], completion: @escaping @Sendable ([String: Any]) -> Void) {
        let sub = action["sub"] as? String ?? (command == "speak" ? "status" : command)
        switch sub {
        case "say": say(action, completion: completion)
        case "stop":
            let box = UncheckedSendableBox(synthesizer)
            DispatchQueue.main.async {
                let was = box.value.isSpeaking
                box.value.stopSpeaking(at: .immediate)
                completion(WireFormat.success(["stopped": was]))
            }
        case "status":
            let box = UncheckedSendableBox(synthesizer)
            DispatchQueue.main.async { completion(WireFormat.success(["speaking": box.value.isSpeaking])) }
        case "voices":
            let all = action["all"] as? Bool ?? false
            let language = Locale.current.language.languageCode?.identifier ?? "en"
            let voices = AVSpeechSynthesisVoice.speechVoices()
                .filter { all || $0.language.hasPrefix(language) }
                .map { ["name": $0.name, "id": $0.identifier, "language": $0.language, "quality": Self.qualityName($0.quality)] }
            completion(WireFormat.success(["voices": voices, "default": AVSpeechSynthesisVoice(language: nil)?.name ?? ""]))
        default:
            completion(WireFormat.error("speak \(sub) is not a speak command (say, stop, status, voices)"))
        }
    }

    /// Cut speech off now. Safe from any thread; used when the talk key goes down.
    func stopNow() {
        let box = UncheckedSendableBox(synthesizer)
        DispatchQueue.main.async { box.value.stopSpeaking(at: .immediate) }
    }

    static func validationError(text: String?, rate: Double?) -> String? {
        guard let text, !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return "speak needs text" }
        if text.count > maxCharacters { return "speak text is over \(maxCharacters) characters; say one or two sentences" }
        if text.contains("\0") { return "speak text is invalid" }
        if let rate, !(0.1...1).contains(rate) { return "speak rate must be between 0.1 and 1" }
        return nil
    }

    /// A voice by identifier, or by name without regard to case.
    static func voice(named name: String, in voices: [AVSpeechSynthesisVoice]) -> AVSpeechSynthesisVoice? {
        voices.first { $0.identifier == name } ?? voices.first { $0.name.caseInsensitiveCompare(name) == .orderedSame }
    }

    private static func qualityName(_ quality: AVSpeechSynthesisVoiceQuality) -> String {
        switch quality {
        case .premium: return "premium"
        case .enhanced: return "enhanced"
        default: return "default"
        }
    }

    private func say(_ action: [String: Any], completion: @escaping @Sendable ([String: Any]) -> Void) {
        let text = action["text"] as? String
        let rate = (action["rate"] as? NSNumber)?.doubleValue
        if let error = Self.validationError(text: text, rate: rate) { completion(WireFormat.error(error)); return }
        let utterance = AVSpeechUtterance(string: text ?? "")
        if let name = action["voice"] as? String {
            guard let voice = Self.voice(named: name, in: AVSpeechSynthesisVoice.speechVoices()) else {
                completion(WireFormat.error("no voice named \(name); run interceptor live say voices")); return
            }
            utterance.voice = voice
        }
        if let rate { utterance.rate = Float(rate) }
        let wait = action["wait"] as? Bool ?? false
        let voiceName = utterance.voice?.name ?? AVSpeechSynthesisVoice(language: nil)?.name ?? "system"
        let characters = text?.count ?? 0
        let id = ObjectIdentifier(utterance)
        if wait {
            let once = AtomicFlag()
            let reply: @Sendable (Bool) -> Void = { finished in
                if once.set() { completion(WireFormat.success(["spoke": finished, "voice": voiceName, "characters": characters])) }
            }
            let token = UUID()
            lock.lock(); waiters[id] = (token, reply); lock.unlock()
            DispatchQueue.global().asyncAfter(deadline: .now() + Self.waitLimit) { [weak self] in
                guard let self else { return }
                self.lock.lock()
                let late = self.waiters[id]?.token == token ? self.waiters.removeValue(forKey: id) : nil
                self.lock.unlock()
                late?.reply(false)
            }
        }
        let box = UncheckedSendableBox((synthesizer, utterance))
        DispatchQueue.main.async {
            // A new sentence replaces the one being spoken: a voice reply that queues behind an
            // old one is answering a question the person has already moved past.
            box.value.0.stopSpeaking(at: .immediate)
            box.value.0.speak(box.value.1)
            if !wait { completion(WireFormat.success(["speaking": true, "voice": voiceName, "characters": characters])) }
        }
    }

    private func finish(_ utterance: AVSpeechUtterance, finished: Bool) {
        lock.lock(); let waiter = waiters.removeValue(forKey: ObjectIdentifier(utterance)); lock.unlock()
        waiter?.reply(finished)
    }

    func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didFinish utterance: AVSpeechUtterance) { finish(utterance, finished: true) }
    func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didCancel utterance: AVSpeechUtterance) { finish(utterance, finished: false) }
}
