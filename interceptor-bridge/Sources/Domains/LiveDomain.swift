import AVFoundation
import AppKit
import Foundation
import Speech

/// What has been heard so far in one hold of the talk key.
///
/// On-device recognition restarts its transcription after each utterance: once it has
/// declared a phrase complete, the next result holds only the words that follow. Keeping
/// just the latest result would drop everything said before a pause, and people pause in
/// the middle of a request. The rule for telling a revised phrase from a new one is the
/// one monitor mode already uses (`SpeechUtteranceSegmenter`).
struct LiveTranscript {
    private(set) var committed: [String] = []
    private(set) var partial = ""
    private var boundary = false

    /// `endsUtterance`: the recognizer marked this result as the end of a phrase.
    mutating func take(_ text: String, endsUtterance: Bool) {
        guard !text.isEmpty else { return }
        if boundary, !SpeechUtteranceSegmenter.isRevision(of: partial, incoming: text) {
            committed.append(partial)
            boundary = false
        }
        partial = text
        if endsUtterance { boundary = true }
    }

    var sentence: String {
        (committed + [partial]).map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }.joined(separator: " ")
    }
}

/// One recognition request: partial results in, one sentence out.
final class LiveRecognition: @unchecked Sendable {
    let request = SFSpeechAudioBufferRecognitionRequest()
    let onDevice: Bool
    /// Nothing is recognized: the caller asked for the Mac only and this Mac cannot do it.
    /// The audio then goes to no one, here or at Apple.
    let silent: Bool
    private let recognizer: SFSpeechRecognizer
    private var task: SFSpeechRecognitionTask?
    private let lock = NSLock()
    private var transcript = LiveTranscript()
    private var ended = false
    private var finishing = false
    private var waiter: (@Sendable (String) -> Void)?

    init?(vocabulary: [String], onDeviceOnly: Bool = false) {
        guard let recognizer = SFSpeechRecognizer(), recognizer.isAvailable else { return nil }
        self.recognizer = recognizer
        silent = onDeviceOnly && !recognizer.supportsOnDeviceRecognition
        request.shouldReportPartialResults = true
        request.addsPunctuation = true
        request.taskHint = .dictation
        // Apple: "Limit the total number of phrases to no more than 100."
        request.contextualStrings = Array(vocabulary.prefix(100))
        // Apple: the request "only honors this setting if the supportsOnDeviceRecognition
        // property is also true", so the audio stays on the Mac wherever the Mac can do it.
        onDevice = recognizer.supportsOnDeviceRecognition
        if onDevice { request.requiresOnDeviceRecognition = true }
    }

    func append(_ buffer: AVAudioPCMBuffer) {
        if !silent { request.append(buffer) }
    }

    func start() {
        if silent { lock.lock(); ended = true; lock.unlock(); return }
        task = recognizer.recognitionTask(with: request) { [weak self] result, error in
            guard let self else { return }
            self.lock.lock()
            if let result {
                // A final with empty text (what on-device recognition returns for a buffer
                // request) changes nothing: what was heard is already in the transcript.
                self.transcript.take(result.bestTranscription.formattedString, endsUtterance: result.speechRecognitionMetadata != nil)
            }
            var fire: (@Sendable (String) -> Void)?
            var early = false
            if error != nil || (result?.isFinal ?? false) {
                early = !self.ended && !self.finishing
                self.ended = true
                fire = self.waiter
                self.waiter = nil
            }
            let sentence = self.transcript.sentence
            self.lock.unlock()
            // Anything said after this is not heard, and nothing else would say why.
            if early { Platform.log("live recognition ended before listening did: \(error?.localizedDescription ?? "the recognizer called it final")") }
            fire?(sentence)
        }
    }

    /// No more audio is coming. Calls back once with everything heard: when the final arrives,
    /// or after `wait` seconds with what there is.
    func finish(wait: TimeInterval, _ completion: @escaping @Sendable (String) -> Void) {
        lock.lock(); finishing = true; lock.unlock()
        request.endAudio()
        let once = AtomicFlag()
        let reply: @Sendable (String) -> Void = { text in if once.set() { completion(text) } }
        lock.lock()
        if ended {
            let sentence = transcript.sentence
            lock.unlock()
            reply(sentence)
            return
        }
        waiter = reply
        lock.unlock()
        DispatchQueue.global().asyncAfter(deadline: .now() + wait) { [self] in
            lock.lock()
            let sentence = transcript.sentence
            waiter = nil
            lock.unlock()
            task?.cancel()
            reply(sentence)
        }
    }

    func cancel() {
        lock.lock(); finishing = true; lock.unlock()
        task?.cancel()
    }

    /// Stop waiting for the last words: answer now with what has been heard. Used when the
    /// next capture begins, so two requests cannot arrive in the wrong order.
    func flush() {
        lock.lock()
        let waiting = waiter
        waiter = nil
        ended = true
        let sentence = transcript.sentence
        lock.unlock()
        guard let waiting else { return }
        task?.cancel()
        waiting(sentence)
    }
}

/// The audio of one capture, as a 16 kHz mono WAV, for a second recognizer
/// (`interceptor live --stt whisper`). Each capture has a file of its own, in a folder only
/// this user can read: a later capture must not replace one that has not been read yet. The
/// loop deletes a file once it has read it, and the folder is emptied when live stops.
final class LiveAudioKeeper: @unchecked Sendable {
    static var folder: URL { FileManager.default.temporaryDirectory.appendingPathComponent("interceptor-live", isDirectory: true) }

    /// Every recording still there.
    static func discard() { try? FileManager.default.removeItem(at: folder) }

    let url: URL
    private let file: AVAudioFile
    private let converter: AVAudioConverter
    private let lock = NSLock()
    private var closed = false

    init?(from microphone: AVAudioFormat) {
        try? FileManager.default.createDirectory(at: Self.folder, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        let url = Self.folder.appendingPathComponent("hold-\(UUID().uuidString).wav")
        let settings: [String: Any] = [
            AVFormatIDKey: kAudioFormatLinearPCM, AVSampleRateKey: 16_000, AVNumberOfChannelsKey: 1,
            AVLinearPCMBitDepthKey: 16, AVLinearPCMIsFloatKey: false, AVLinearPCMIsBigEndianKey: false,
        ]
        guard let file = try? AVAudioFile(forWriting: url, settings: settings, commonFormat: .pcmFormatInt16, interleaved: true),
              let converter = AVAudioConverter(from: microphone, to: file.processingFormat) else {
            try? FileManager.default.removeItem(at: url)
            return nil
        }
        self.url = url
        self.file = file
        self.converter = converter
    }

    func write(_ buffer: AVAudioPCMBuffer) {
        let target = file.processingFormat
        let capacity = AVAudioFrameCount(Double(buffer.frameLength) * target.sampleRate / buffer.format.sampleRate) + 64
        guard let out = AVAudioPCMBuffer(pcmFormat: target, frameCapacity: capacity) else { return }
        let fed = AtomicFlag()
        var error: NSError?
        lock.lock()
        defer { lock.unlock() }
        guard !closed else { return }
        converter.convert(to: out, error: &error) { _, status in
            if fed.set() { status.pointee = .haveData; return buffer }
            status.pointee = .noDataNow
            return nil
        }
        if error == nil, out.frameLength > 0 { try? file.write(from: out) }
    }

    /// Close the file and return its path, or nil when nothing was written.
    func finish() -> String? {
        lock.lock()
        let already = closed
        closed = true
        let frames = file.length
        if !already { file.close() }
        lock.unlock()
        if frames > 0 { return url.path }
        try? FileManager.default.removeItem(at: url)
        return nil
    }

    /// The capture was thrown away: close the file and delete it.
    func abandon() {
        lock.lock()
        let already = closed
        closed = true
        if !already { file.close() }
        lock.unlock()
        try? FileManager.default.removeItem(at: url)
    }
}

/// What a press or a release of the key means, given what came before. Pure, so the rules
/// are tested without a keyboard or a microphone:
///
///   hold           begin, then send on release
///   quick tap      begin, then `tap` (stop the agent); listening stays alive for the
///                  double-press window in case a second press follows
///   press twice    the second press latches: listening goes on with the key let go, and the
///                  next press sends. A second press that is itself held sends when it is
///                  released, like any hold.
struct LiveKeyGesture {
    enum Action: Equatable {
        case begin
        case latch
        case tap(until: Date)
        case send(since: Date, handsFree: Bool)
        case discard
        case ignore
    }

    /// A press shorter than this is a tap.
    static let tapSeconds: TimeInterval = 0.3

    /// How soon after a tap the second press has to come.
    let window: TimeInterval
    private(set) var handsFree = false
    private var startedAt: Date?
    private var tapEndsAt: Date?
    private var latchedAt: Date?
    private var skipRelease = false

    init(window: TimeInterval) { self.window = window }

    mutating func press(_ at: Date) -> Action {
        if handsFree, let since = startedAt {
            // The press that ends hands-free listening. Its own release means nothing.
            reset()
            skipRelease = true
            return .send(since: since, handsFree: true)
        }
        if let ends = tapEndsAt, startedAt != nil, at <= ends {
            tapEndsAt = nil
            handsFree = true
            latchedAt = at
            return .latch
        }
        reset()
        startedAt = at
        return .begin
    }

    mutating func release(_ at: Date) -> Action {
        if skipRelease { skipRelease = false; return .ignore }
        guard let since = startedAt else { return .ignore }
        if let latched = latchedAt {
            latchedAt = nil
            // Let go quickly: hands-free. Kept down: it was a hold after all, and this ends it.
            if at.timeIntervalSince(latched) < Self.tapSeconds { return .ignore }
            reset()
            return .send(since: since, handsFree: false)
        }
        if handsFree || tapEndsAt != nil { return .ignore }
        if at.timeIntervalSince(since) < Self.tapSeconds {
            let until = at.addingTimeInterval(window)
            tapEndsAt = until
            return .tap(until: until)
        }
        reset()
        return .send(since: since, handsFree: false)
    }

    /// The double-press window closed with no second press.
    mutating func expire() -> Action {
        guard tapEndsAt != nil, !handsFree else { return .ignore }
        reset()
        return .discard
    }

    mutating func reset() {
        handsFree = false
        startedAt = nil
        tapEndsAt = nil
        latchedAt = nil
        skipRelease = false
    }
}

/// Events waiting for the loop's next poll. Oldest first, at most `limit`.
struct LiveEventQueue {
    static let limit = 8
    private(set) var events: [[String: Any]] = []

    private static func kind(_ event: [String: Any]) -> String { event["event"] as? String ?? "" }

    mutating func push(_ event: [String: Any]) {
        // A tap is the person saying stop. It takes back what was said and not yet picked up,
        // and one stop waiting is enough.
        if Self.kind(event) == "tap" { events.removeAll { ["utterance", "silence", "tap"].contains(Self.kind($0)) } }
        // A change of agent does the same for what was said to the old one: it is not handed
        // to the old agent behind a pill that already shows the new one. The same agent chosen
        // again takes nothing back.
        if Self.kind(event) == "harness" {
            events.removeAll { ["utterance", "silence"].contains(Self.kind($0)) && $0["agent"] as? String != event["id"] as? String }
        }
        events.append(event)
        while events.count > Self.limit {
            // A choice the person made (an agent, the voice switch, quit) is never the one dropped.
            let index = events.firstIndex { !["harness", "voice", "quit"].contains(Self.kind($0)) } ?? 0
            events.remove(at: index)
        }
    }

    mutating func pop() -> [String: Any]? { events.isEmpty ? nil : events.removeFirst() }

    /// The kinds of choice (an agent, the voice switch) the loop has yet to read.
    var choices: [String] { ["harness", "voice"].filter { choice in events.contains { Self.kind($0) == choice } } }
}

/// `interceptor live` in the helper app: the talk key, the microphone, the status pill, and a
/// long-poll that hands one finished sentence at a time to the CLI loop.
final class LiveDomain: DomainHandler, @unchecked Sendable {
    /// The Mac's own idea of a double press (System Settings > Mouse), kept between a quarter
    /// and six tenths of a second so the microphone never lingers after a single tap.
    static let doublePressSeconds: TimeInterval = min(max(NSEvent.doubleClickInterval, 0.25), 0.6)
    static let handsFreeText = "Listening… press again to send"
    /// How long to wait after release for the recognizer's final text. It usually arrives in
    /// a few tenths of a second; on a busy Mac it did not arrive inside 1.5 s, and the text
    /// returned was an unrevised partial ("Adapt is in front" for "What app is in front").
    static let finalWait: TimeInterval = 2.5
    /// Apple stops recognition tasks "that last longer than one minute".
    static let maxHold: TimeInterval = 55
    static let maxPollMs = 25_000
    /// Longer than any agent takes to start: the loop does not poll while it opens a session.
    static let idleStopSeconds: TimeInterval = 120
    static let maxTextCharacters = 4_000

    private let speak: SpeakDomain
    private let lock = NSLock()
    private let captureQueue = DispatchQueue(label: "interceptor.live.capture")

    // Guarded by `lock`.
    private var active = false
    private var keyLabel = ""
    private var vocabulary: [String] = []
    private var device: String?
    private var keepAudio = false
    private var selected = ""
    /// Whether this run speaks its replies: what the loop asked for, then the pill's own switch.
    private var speaks = true
    private var queue = LiveEventQueue()
    private var waiter: (@Sendable ([String: Any]) -> Void)?
    private var waiterID: UUID?
    private var lastPoll = Date()
    private var watchdog: DispatchSourceTimer?
    /// The combination that opens Interceptor Live while it is off. Empty: none.
    private var openKeyLabel = ""
    private var opening = false
    private var keyIsDown = false
    /// The loop that started live, so the pill's close button can end it.
    private var loopPid: Int32 = 0
    private var closedByUser = false
    /// The loop that asked to start last, and when that process began. While macOS asks the person for permission it is not
    /// registered yet, and the close button ends it all the same.
    private var asking: (pid: Int32, started: UInt64)?
    /// The pill says "listening" because the microphone is open for the person.
    private var listeningShown = false
    /// What the loop last asked the pill to show while it said "listening". Shown when listening ends.
    private var heldState: (state: String, text: String, need: LiveNeed?)?
    /// When the process named by `loopPid` started. The close button signals that pid only
    /// while it is still that process, never a later one that was given the same number.
    private var loopStarted: UInt64 = 0
    /// Counts stops: a tap of the key, and live stopping. Words still being recognized when
    /// this moves on were stopped by the person, and are not sent.
    private var stopCount = 0
    /// When the person last stopped something, by a tap or by changing the agent. A request says when it was handed over,
    /// so the loop can tell that it was stopped since, also while the event that says so still waits here.
    private var stoppedAt: UInt64 = 0
    /// Microseconds since the Mac started: the same clock for a helper app that was started again.
    static func clock() -> UInt64 { DispatchTime.now().uptimeNanoseconds / 1_000 }
    /// The agent has a spoken request and has not finished with it.
    private var answering = false
    /// Who the open capture is being said to, and the stop count when it began.
    private var spokenTo: (agent: String, stops: Int)?

    // Main thread only. One key: it opens Interceptor Live when live is off and talks when it is on.
    private var hotKey: LiveHotKey?
    private var heldKey = ""
    private var pill: LivePill?

    // `captureQueue` only.
    private var engine: AVAudioEngine?
    private var recognition: LiveRecognition?
    private var pressedAt: Date?
    private var micReadyMs = 0
    private var captureError: String?
    private var holdLimit: DispatchWorkItem?
    private var keeper: LiveAudioKeeper?
    private var gesture = LiveKeyGesture(window: LiveDomain.doublePressSeconds)
    private var tapExpiry: DispatchWorkItem?
    /// The capture before this one, while its last words are still being recognized.
    private var settling: LiveRecognition?

    init(speak: SpeakDomain) { self.speak = speak }

    func handle(_ command: String, action: [String: Any], completion: @escaping @Sendable ([String: Any]) -> Void) {
        let sub = action["sub"] as? String ?? (command == "live" ? "status" : command)
        // Anything the loop asks is a sign of life, not only a poll: an agent that takes
        // minutes to start must not look like a loop that has gone.
        if sub != "start" && sub != "stop" { lock.lock(); lastPoll = Date(); lock.unlock() }
        switch sub {
        case "start": start(action, completion: completion)
        case "stop": stop(reason: "stopped", completion: completion)
        case "status":
            lock.lock()
            let reply: [String: Any] = ["active": active, "key": keyLabel, "selected": selected, "queued": queue.events.count, "polling": waiter != nil, "openKey": openKeyLabel, "speak": speaks, "stoppedAt": stoppedAt]
            lock.unlock()
            completion(WireFormat.success(reply))
        case "checkkey":
            let text = action["key"] as? String ?? ""
            guard let combo = LiveKeyCombo.parse(text) else { completion(WireFormat.error(Self.notAKey(text))); return }
            completion(WireFormat.success(["key": combo.label]))
        case "openkey":
            let text = action["key"] as? String ?? ""
            let opens = action["enabled"] as? Bool ?? true
            DispatchQueue.main.async { [self] in
                if let problem = setIdleKey(text, opens: opens) { completion(WireFormat.error(problem)); return }
                lock.lock(); let label = openKeyLabel; lock.unlock()
                completion(WireFormat.success(["openKey": label]))
            }
        case "next": next(action, completion: completion)
        case "state": setState(action, completion: completion)
        case "feed": feed(action, completion: completion)
        default:
            completion(WireFormat.error("live \(sub) is not a live command (start, stop, status, next, state, feed, checkkey, openkey)"))
        }
    }

    // MARK: start and stop

    static func harnessList(_ raw: Any?) -> [(id: String, label: String)]? {
        guard let rows = raw as? [[String: Any]], rows.count <= 24 else { return raw == nil ? [] : nil }
        var out: [(id: String, label: String)] = []
        for row in rows {
            guard let id = row["id"] as? String, let label = row["label"] as? String,
                  !id.isEmpty, id.count <= 64, !label.isEmpty, label.count <= 64 else { return nil }
            out.append((id, label))
        }
        return out
    }

    private func start(_ action: [String: Any], completion: @escaping @Sendable ([String: Any]) -> Void) {
        let requested = action["key"] as? String
        let fallback = LiveKeyCombo.defaultLabel()
        guard let combo = LiveKeyCombo.parse(requested ?? fallback.label) else {
            completion(WireFormat.error(Self.notAKey(requested ?? fallback.label))); return
        }
        guard let harnesses = Self.harnessList(action["harnesses"]) else {
            completion(WireFormat.error("live harnesses must be a list of {id, label}")); return
        }
        // The pill's close button was pressed while this start was on its way: do not come up.
        let loop = (action["pid"] as? NSNumber)?.int32Value ?? 0
        lock.lock()
        let closed = closedByUser && opening, stopsAtAsk = stopCount
        asking = Self.processStart(loop).map { (loop, $0) }
        lock.unlock()
        if closed { completion(WireFormat.failure("cancelled", "Interceptor Live was closed before it started")); return }
        let wantsVoice = action["speak"] as? Bool ?? true
        let words = (action["vocab"] as? [String] ?? []).filter { !$0.isEmpty && $0.count <= 64 }
        let microphone = action["device"] as? String
        let chosen = action["selected"] as? String ?? harnesses.first?.id ?? ""
        let wantsPill = action["pill"] as? Bool ?? true
        let repicks = action["repick"] as? Bool ?? false
        let ownCodexHome = action["ownCodexHome"] as? Bool ?? false
        let keepsAudio = action["keepAudio"] as? Bool ?? false
        let fellBack = requested == nil && fallback.fellBack
        let rows = UncheckedSendableBox(harnesses)

        Self.requestAccess { [self] problem in
            if let problem { completion(WireFormat.failure("permission_denied", problem)); return }
            DispatchQueue.main.async { [self] in
                // Checked again here, after the permission prompts: the close button can be
                // pressed while one of them is up, and the loop that asked can be gone by the
                // time one is answered. And one loop at a time: a second one is refused while
                // the first is still the process that started live.
                lock.lock()
                // `interceptor live stop` while a permission prompt was up: that start is over.
                let closedNow = (closedByUser && opening) || (!active && stopCount != stopsAtAsk)
                let other = active && loopPid > 1 && loopPid != loop && Self.processStart(loopPid) == loopStarted ? loopPid : 0
                lock.unlock()
                if closedNow { completion(WireFormat.failure("cancelled", "Interceptor Live was closed before it started")); return }
                if loop > 1, Self.processStart(loop) == nil { completion(WireFormat.failure("cancelled", "the loop that asked for Interceptor Live is no longer running")); return }
                if other != 0 { completion(WireFormat.failure("already_running", "Interceptor Live is already running (pid \(other))")); return }
                let status = holdKey(combo)
                guard status == noErr else {
                    holdIdleKey()
                    completion(WireFormat.failure("provider_failed", "could not register \(combo.label) (status \(status)); another app may own it, so pass --key with a different combination"))
                    return
                }
                let now = register(loop: loop, selected: chosen, speak: wantsVoice, readsAnswer: repicks)
                if wantsPill {
                    let view = pill ?? makePill()
                    view.keyLabel = combo.label
                    view.set(harnesses: rows.value, selected: now.selected)
                    view.set(voice: now.speak)
                    view.repicks = repicks
                    view.ownCodexHome = ownCodexHome
                    view.onNeed = { [weak self] in self?.needed($0) }
                    // A loop that reconnects while the microphone is open leaves "listening" on the pill.
                    lock.lock(); let listening = listeningShown; lock.unlock()
                    if !listening { view.set(state: "idle", text: "") }
                    view.show()
                    pill = view
                } else {
                    pill?.close()
                    pill = nil
                }
                lock.lock()
                keyLabel = combo.label
                vocabulary = words
                device = microphone
                keepAudio = keepsAudio
                lock.unlock()
                Platform.log("live started: key \(combo.label), pill \(wantsPill), \(rows.value.count) harnesses")
                let onDevice = SFSpeechRecognizer()?.supportsOnDeviceRecognition ?? false
                completion(WireFormat.success(["active": true, "key": combo.label, "fellBack": fellBack, "onDevice": onDevice, "selected": now.selected, "speak": now.speak, "waiting": now.waiting]))
            }
        }
    }

    /// Live belongs to this loop from now on. A loop that is registered already asks again when
    /// an answer or its connection was lost, and does not know what the person chose meanwhile:
    /// then the agent and the voice setting stay what they are. Returns both, and which of the
    /// two still wait as events. Nothing is dropped here: this answer can be lost as well.
    /// A loop from 2.1.33 that outlived an update does not read the answer: what it says goes, as it did then.
    /// And a new loop starts with nothing waiting, also no words that are still being recognized: those were said to the one before it.
    func register(loop: Int32, selected chosen: String, speak wantsVoice: Bool, readsAnswer: Bool = true) -> (selected: String, speak: Bool, waiting: [String]) {
        lock.lock(); defer { lock.unlock() }
        let started = loop > 1 ? Self.processStart(loop) ?? 0 : 0
        let same = active && loop > 1 && loopPid == loop && loopStarted == started
        if !same { queue = LiveEventQueue(); stopCount += 1 }
        if !same || !readsAnswer {
            selected = chosen
            speaks = wantsVoice
        }
        active = true
        loopPid = loop
        loopStarted = started
        closedByUser = false
        lastPoll = Date()
        startWatchdogLocked()
        return (selected, speaks, queue.choices)
    }

    /// Speech recognition and microphone access, asked for once up front so the first press
    /// of the talk key is not the moment a permission prompt appears.
    private static func requestAccess(_ done: @escaping @Sendable (String?) -> Void) {
        SFSpeechRecognizer.requestAuthorization { status in
            guard status == .authorized else {
                done("Speech Recognition is off for Interceptor. Turn it on in System Settings > Privacy & Security > Speech Recognition."); return
            }
            let microphoneOff = "Microphone access is off for Interceptor. Turn it on in System Settings > Privacy & Security > Microphone."
            switch AVCaptureDevice.authorizationStatus(for: .audio) {
            case .authorized: done(nil)
            case .notDetermined: AVCaptureDevice.requestAccess(for: .audio) { granted in done(granted ? nil : microphoneOff) }
            default: done(microphoneOff)
            }
        }
    }

    private func stop(reason: String, completion: (@Sendable ([String: Any]) -> Void)?) {
        lock.lock()
        let was = active
        active = false
        let pending = waiter
        waiter = nil
        waiterID = nil
        queue = LiveEventQueue()
        watchdog?.cancel()
        watchdog = nil
        loopPid = 0
        loopStarted = 0
        stopCount += 1
        lock.unlock()
        pending?(WireFormat.success(["event": "stopped", "reason": reason]))
        captureQueue.async { [self] in
            gesture.reset()
            discardCapture()
            LiveAudioKeeper.discard()
            // Answered only now: when stop returns, the microphone is closed.
            DispatchQueue.main.async { [self] in
                // Back to the key that opens it, or to no key.
                holdIdleKey()
                pill?.close()
                pill = nil
                if was { Platform.log("live stopped: \(reason)") }
                completion?(WireFormat.success(["active": false, "wasActive": was]))
            }
        }
    }

    /// When a process started, in microseconds since 1970. Nil when there is no such process.
    static func processStart(_ pid: Int32) -> UInt64? {
        var info = proc_bsdinfo()
        let size = Int32(MemoryLayout<proc_bsdinfo>.size)
        guard pid > 0, proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &info, size) == size else { return nil }
        return info.pbi_start_tvsec * 1_000_000 + info.pbi_start_tvusec
    }

    /// If the loop that started live is gone (killed, crashed), nothing polls any more. Give the
    /// key and the microphone back instead of holding them for a loop that will never ask.
    private func startWatchdogLocked() {
        watchdog?.cancel()
        let timer = DispatchSource.makeTimerSource(queue: .global())
        timer.schedule(deadline: .now() + 15, repeating: 15)
        timer.setEventHandler { [weak self] in
            guard let self else { return }
            self.lock.lock()
            let abandoned = self.active && self.waiter == nil && Date().timeIntervalSince(self.lastPoll) > Self.idleStopSeconds
            self.lock.unlock()
            if abandoned { self.stop(reason: "the live loop stopped asking for events", completion: nil) }
        }
        timer.resume()
        watchdog = timer
    }

    // MARK: events

    /// Hand an event to the loop. With `unlessStoppedSince`, the event is a request and is
    /// handed over only if no stop has come since that count was read: the check and the
    /// hand-over happen under one lock, so a tap cannot slip in between them. Returns false
    /// when the request was stopped.
    @discardableResult func push(_ event: [String: Any], unlessStoppedSince stops: Int? = nil) -> Bool {
        lock.lock()
        if let stops, stopCount != stops { lock.unlock(); return false }
        guard active else { lock.unlock(); return true }
        if event["event"] as? String == "utterance" { answering = true }
        if let ready = waiter {
            waiter = nil
            waiterID = nil
            lastPoll = Date()
            lock.unlock()
            ready(WireFormat.success(event))
        } else {
            queue.push(event)
            lock.unlock()
        }
        return true
    }

    private func next(_ action: [String: Any], completion: @escaping @Sendable ([String: Any]) -> Void) {
        let ms = min(Self.maxPollMs, max(100, (action["timeoutMs"] as? NSNumber)?.intValue ?? 20_000))
        lock.lock()
        guard active else {
            lock.unlock()
            completion(WireFormat.failure("not_started", "live is not started; run interceptor live")); return
        }
        lastPoll = Date()
        if let event = queue.pop() {
            lock.unlock()
            completion(WireFormat.success(event)); return
        }
        let replaced = waiter
        let id = UUID()
        waiter = completion
        waiterID = id
        lock.unlock()
        replaced?(WireFormat.success(["event": "timeout"]))
        DispatchQueue.global().asyncAfter(deadline: .now() + .milliseconds(ms)) { [self] in
            // Whoever clears the waiter under the lock owns the reply: this timer or `push`.
            lock.lock()
            guard waiterID == id else { lock.unlock(); return }
            waiter = nil
            waiterID = nil
            lastPoll = Date()
            lock.unlock()
            completion(WireFormat.success(["event": "timeout"]))
        }
    }

    func picked(_ id: String) {
        // What was said to the agent before this one and is still being recognized is not
        // sent: also not if the person comes back to that agent a moment later. The same agent
        // chosen again (to retry one that did not start) stops nothing.
        lock.lock(); let changed = id != selected; if changed { stopCount += 1; stoppedAt = Self.clock() }; selected = id; lock.unlock()
        push(["event": "harness", "id": id, "changed": changed])
    }

    func voiceSwitched(_ on: Bool) {
        lock.lock(); speaks = on; lock.unlock()
        push(["event": "voice", "enabled": on])
    }

    /// The person pressed the button beside Live's words. What it opens may come to the front, for that click is their own. Once
    /// it is done the loop hears of it, and tries the agent again.
    @MainActor func needed(_ need: LiveNeed) {
        Self.open(need)
        waiting?.cancel()
        waiting = Task { @MainActor [weak self] in
            for _ in 0..<300 {
                if Task.isCancelled { return }
                if Self.met(need) { self?.push(["event": "button"]); return }
                try? await Task.sleep(for: .seconds(1))
            }
        }
    }
    @MainActor private var waiting: Task<Void, Never>?

    @MainActor static var met: (LiveNeed) -> Bool = { need in
        switch need {
        case .claude: NSRunningApplication.runningApplications(withBundleIdentifier: claude).contains { $0.isFinishedLaunching }
        case .accessibility: LiveAXTransport().isProcessTrusted()
        }
    }
    private static let claude = "com.anthropic.claudefordesktop"

    @MainActor static var open: (LiveNeed) -> Void = { need in
        switch need {
        case .claude:
            guard let app = NSWorkspace.shared.urlForApplication(withBundleIdentifier: claude) else { return }
            let how = NSWorkspace.OpenConfiguration()
            how.activates = true
            NSWorkspace.shared.openApplication(at: app, configuration: how)
        case .accessibility:
            // Asking for it is what puts this app on the list.
            _ = LiveAXTransport().isProcessTrustedWithOptions(["AXTrustedCheckOptionPrompt": true] as CFDictionary)
            if let list = URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility") { NSWorkspace.shared.open(list) }
        }
    }

    /// Macros can have the pill up already, and can ask for it while live is off: there is one.
    @MainActor func makePill() -> LivePill {
        LivePill.current ?? LivePill(onPick: { [weak self] id in self?.picked(id) },
                 onClose: { [weak self] in DispatchQueue.main.async { self?.closePressed() } },
                 onVoice: { [weak self] on in self?.voiceSwitched(on) })
    }

    // What macros need to know: whether a spoken request is being worked on, whether the person is
    // talking to the agent at this moment, and which keys are taken.
    var liveAnswering: Bool { lock.lock(); defer { lock.unlock() }; return active && answering }
    var talking: Bool { lock.lock(); defer { lock.unlock() }; return keyIsDown || listeningShown }
    var isOn: Bool { lock.lock(); defer { lock.unlock() }; return active }
    var talkKeys: [String] { lock.lock(); defer { lock.unlock() }; return [active ? keyLabel : "", openKeyLabel].filter { !$0.isEmpty } }

    // MARK: the key while live is off

    static func notAKey(_ text: String) -> String {
        "\(text.isEmpty ? "that" : text) is not a key combination; use one such as ctrl+option+space, ctrl+shift+space or f6"
    }

    /// What the settings file says about the key: the combination (nil for the default), and
    /// whether it also opens Interceptor Live while live is off. It does unless turned off.
    static func savedKey(in settings: Data?) -> (key: String?, opens: Bool) {
        guard let settings, let root = try? JSONSerialization.jsonObject(with: settings) as? [String: Any],
              let live = root["live"] as? [String: Any] else { return (nil, true) }
        let key = live["key"] as? String
        return (key?.isEmpty == false ? key : nil, (live["openKey"] as? Bool) ?? true)
    }

    /// Called once when the helper app launches. The key has to open Interceptor Live while
    /// live is off, so it cannot wait for the loop to register it.
    func registerSavedKey() {
        // ponytail: reads the default settings path; a person who moved the file with
        // INTERCEPTOR_CONFIG gets the key when they next run `live use --key`.
        let saved = Self.savedKey(in: FileManager.default.contents(atPath: NSHomeDirectory() + "/.interceptor/config.json"))
        DispatchQueue.main.async { [self] in
            if let problem = setIdleKey(saved.key ?? "", opens: saved.opens) { Platform.log("live key not registered: \(problem)") }
        }
    }

    /// Main thread. Make `combo` the one combination this app holds, or hold none.
    private func holdKey(_ combo: LiveKeyCombo?) -> OSStatus {
        guard let combo else {
            hotKey?.unregister()
            hotKey = nil
            heldKey = ""
            return noErr
        }
        if combo.label == heldKey, hotKey != nil { return noErr }
        let key = hotKey ?? LiveHotKey(onPress: { [weak self] in self?.keyPressed() }, onRelease: { [weak self] in self?.keyReleased() })
        let status = key.register(combo)
        hotKey = status == noErr ? key : nil
        heldKey = status == noErr ? combo.label : ""
        return status
    }

    /// Main thread. With live off: hold the key that opens it, or no key.
    private func holdIdleKey() {
        lock.lock(); let label = openKeyLabel; lock.unlock()
        let status = holdKey(LiveKeyCombo.parse(label))
        if status != noErr { Platform.log("live key \(label) not registered (status \(status))") }
    }

    /// Main thread. Which key opens Interceptor Live while it is off: `text` (empty for the
    /// default), or none when `opens` is false. Returns what went wrong, or nil. While live
    /// is running its own key stays; the change applies when it stops. A change that cannot
    /// be registered leaves the previous key working.
    private func setIdleKey(_ text: String, opens: Bool) -> String? {
        var label = ""
        if opens {
            let wanted = text.isEmpty ? LiveKeyCombo.defaultLabel().label : text
            guard let combo = LiveKeyCombo.parse(wanted) else { return Self.notAKey(wanted) }
            label = combo.label
        }
        lock.lock(); let on = active, previous = openKeyLabel; openKeyLabel = label; lock.unlock()
        if on {
            // Live holds its own key until it stops. Prove now that the new one can be
            // registered then, so a key that works is never traded for one that does not.
            guard !label.isEmpty, label != heldKey, let combo = LiveKeyCombo.parse(label) else { return nil }
            let probe = LiveHotKey(id: 2, onPress: {}, onRelease: {})
            let status = probe.register(combo)
            probe.unregister()
            if status == noErr { return nil }
            lock.lock(); openKeyLabel = previous; lock.unlock()
            return "could not register \(label) (status \(status)); another app may own it, so choose a different combination"
        }
        let status = holdKey(LiveKeyCombo.parse(label))
        guard status == noErr else {
            lock.lock(); openKeyLabel = previous; lock.unlock()
            let back = holdKey(LiveKeyCombo.parse(previous))
            if back != noErr { Platform.log("live key \(previous) could not be registered again (status \(back))") }
            return "could not register \(label) (status \(status)); another app may own it, so choose a different combination"
        }
        if label != previous { Platform.log(label.isEmpty ? "live key: none while live is off" : "live key: \(label) opens Interceptor Live") }
        return nil
    }

    /// The command the key runs to open Interceptor Live, through the person's own login
    /// shell, interactive. The helper app runs under launchd, whose PATH has none of the
    /// places agents are installed. Measured from a bare environment: `zsh -ilc` finds claude,
    /// codex and the rest in under 0.2 s; `zsh -lc` (no -i) misses the ones a version manager
    /// puts on PATH. Only the CLI's own stderr goes to the file, so shell start-up noise never
    /// reads as an error.
    static func openCommand(shell: String, cliInstalled: Bool, errorFile: String) -> [String] {
        let cli = cliInstalled ? "/usr/local/bin/interceptor" : "interceptor"
        return [shell.isEmpty ? "/bin/zsh" : shell, "-ilc", "exec \(cli) live start 2>'\(errorFile)'"]
    }

    /// The CLI's last `error: …` line, without the prefix.
    static func lastError(in output: String) -> String {
        let lines = output.split(separator: "\n").map { $0.trimmingCharacters(in: .whitespaces) }
        guard let line = lines.last(where: { $0.hasPrefix("error: ") }) else { return "" }
        return String(line.dropFirst("error: ".count).prefix(200))
    }

    private static func runOpen(_ done: @escaping @Sendable (Int32, String) -> Void) {
        let shell = getpwuid(getuid()).map { String(cString: $0.pointee.pw_shell) } ?? ""
        let errorFile = NSTemporaryDirectory() + "interceptor-live-open.err"
        let argv = openCommand(shell: shell, cliInstalled: FileManager.default.isExecutableFile(atPath: "/usr/local/bin/interceptor"), errorFile: errorFile)
        let process = Process()
        process.executableURL = URL(fileURLWithPath: argv[0])
        process.arguments = Array(argv.dropFirst())
        process.currentDirectoryURL = URL(fileURLWithPath: NSHomeDirectory())
        process.standardInput = FileHandle.nullDevice
        process.standardOutput = FileHandle.nullDevice
        process.standardError = FileHandle.nullDevice
        process.terminationHandler = { finished in
            let text = (try? String(contentsOfFile: errorFile, encoding: .utf8)) ?? ""
            try? FileManager.default.removeItem(atPath: errorFile)
            done(finished.terminationStatus, lastError(in: text))
        }
        do { try process.run() } catch { done(-1, "could not run \(argv[0]): \(error.localizedDescription)"); return }
        // A shell start-up file that never returns must not leave the key dead.
        let running = UncheckedSendableBox(process)
        DispatchQueue.global().asyncAfter(deadline: .now() + 45) { if running.value.isRunning { running.value.terminate() } }
    }

    /// The key was pressed with live off: open Interceptor Live. The work is the CLI's
    /// (`interceptor live start`); this side shows the pill at once so the press is answered
    /// before the loop is up. A second press while that is under way does nothing.
    private func openKeyPressed() {
        lock.lock()
        if opening { lock.unlock(); return }
        opening = true
        closedByUser = false
        lock.unlock()
        Platform.log("live key pressed while live is off: opening")
        DispatchQueue.main.async { [self] in
            let view = pill ?? makePill()
            view.set(state: "thinking", text: "Starting Interceptor Live…")
            view.show()
            pill = view
        }
        Self.runOpen { [weak self] code, message in
            DispatchQueue.main.async { self?.openFinished(code: code, message: message) }
        }
    }

    @MainActor private func openFinished(code: Int32, message: String) {
        lock.lock(); opening = false; let on = active, closed = closedByUser; lock.unlock()
        if on { return } // live is running and the pill is its own now
        guard code != 0, !closed else { pill?.close(); pill = nil; return }
        // Nobody is watching a terminal, so the reason goes where the person is looking.
        Platform.log("live did not open from the key (exit \(code)): \(message)")
        let view = pill ?? makePill()
        view.set(state: "error", text: message.isEmpty ? "Interceptor Live did not start" : message)
        view.show()
        pill = view
        DispatchQueue.main.asyncAfter(deadline: .now() + 6) { [self] in
            lock.lock(); let on = active, busy = opening; lock.unlock()
            if !on && !busy { pill?.close(); pill = nil }
        }
    }

    /// The pill's close button. With live running this is what `interceptor live stop` does:
    /// the loop gets SIGTERM, closes its agent, stops live here and exits. That works while
    /// an agent is still starting, when the loop is not yet asking for events.
    @MainActor func closePressed() {
        lock.lock(); let on = active, pid = loopPid, started = loopStarted, waiting = asking; closedByUser = true; lock.unlock()
        Platform.log("live closed from the pill")
        guard on else {
            if let waiting, Self.processStart(waiting.pid) == waiting.started { kill(waiting.pid, SIGTERM) }
            pill?.close(); pill = nil; return
        }
        // The microphone closes first: the pill stops saying "listening" only once it has.
        captureQueue.async { [self] in
            gesture.reset()
            discardCapture()
            DispatchQueue.main.async { [self] in
                pill?.set(state: "thinking", text: "Closing…")
                if pid <= 1 { push(["event": "quit"]); return }
                // Signal the loop only while that number is still the process that started
                // live. If the loop is gone, there is nobody to ask: stop here.
                if started != 0, Self.processStart(pid) == started { kill(pid, SIGTERM) } else { stop(reason: "closed from the pill; its loop had gone", completion: nil) }
            }
        }
    }

    private func setState(_ action: [String: Any], completion: @escaping @Sendable ([String: Any]) -> Void) {
        let state = action["state"] as? String ?? "idle"
        guard ["idle", "listening", "thinking", "working", "speaking", "error"].contains(state) else {
            completion(WireFormat.error("live state must be idle, listening, thinking, working, speaking or error")); return
        }
        let text = String((action["text"] as? String ?? "").prefix(300))
        let pick = action["selected"] as? String, need = (action["need"] as? String).flatMap(LiveNeed.init)
        // While the microphone is open the pill says so, and nothing the loop reports (a step,
        // "Stopped", a reply) may replace that: after a double press the pill is the only sign
        // that the Mac is still listening.
        if let pick { lock.lock(); selected = pick; lock.unlock() }
        lock.lock(); answering = active && ["thinking", "working", "speaking"].contains(state); lock.unlock()
        DispatchQueue.main.async { [self] in
            if let pick { pill?.select(pick) }
            // Decided here, on the queue that draws the pill, so a capture that began after
            // the loop sent this is not painted over.
            lock.lock()
            let listening = listeningShown
            if listening { heldState = (state, text, need) }
            lock.unlock()
            if !listening { pill?.set(state: state, text: text, need: need) }
            completion(WireFormat.success(["state": state]))
        }
    }

    private func showListening(_ text: String) {
        lock.lock(); listeningShown = true; lock.unlock()
        show("listening", text)
    }

    /// The microphone is closed. Returns what the loop asked the pill to show meanwhile.
    @discardableResult private func listeningOver() -> (state: String, text: String, need: LiveNeed?)? {
        lock.lock()
        listeningShown = false
        let held = heldState
        heldState = nil
        lock.unlock()
        return held
    }

    /// A status from the helper app's own work. It does not replace "listening" while the
    /// microphone is open for a newer capture.
    private func showQuietly(_ state: String, _ text: String) {
        DispatchQueue.main.async { [self] in
            lock.lock(); let listening = listeningShown; lock.unlock()
            if !listening { pill?.set(state: state, text: text) }
        }
    }

    private func show(_ state: String, _ text: String, _ need: LiveNeed? = nil) {
        DispatchQueue.main.async { [self] in pill?.set(state: state, text: text, need: need) }
    }

    // MARK: the key

    /// The key went down. With live off it opens Interceptor Live; with live on it talks.
    private func keyPressed() {
        lock.lock(); let on = active; keyIsDown = true; lock.unlock()
        guard on else { openKeyPressed(); return }
        speak.stopNow()
        let at = Date()
        Platform.log("live key pressed")
        captureQueue.async { [self] in apply(gesture.press(at), at) }
    }

    private func keyReleased() {
        lock.lock(); keyIsDown = false; lock.unlock()
        let at = Date()
        captureQueue.async { [self] in apply(gesture.release(at), at) }
    }

    /// `captureQueue`. Carry out what the gesture rules decided.
    private func apply(_ action: LiveKeyGesture.Action, _ at: Date) {
        switch action {
        case .begin:
            discardCapture()
            beginCapture(at)
        case .latch:
            tapExpiry?.cancel()
            tapExpiry = nil
            guard engine != nil else {
                // The microphone never came up for this capture: say so, and do not claim to listen.
                let message = captureError ?? "the microphone was not ready"
                gesture.reset()
                discardCapture()
                push(["event": "error", "message": message])
                show("error", message)
                return
            }
            Platform.log("live key pressed twice: listening until the next press")
            showListening(Self.handsFreeText)
        case .tap(let until):
            Platform.log("live key tapped")
            // A tap is the person saying stop: words from before it that are still being
            // recognized are not sent.
            tapped()
            push(["event": "tap"])
            // The microphone stays open until the double-press window closes, and the pill says so.
            if engine != nil { showListening("") }
            // Listening stays alive for a moment: a second press makes this a double press,
            // and what is said in between is already being heard.
            let expiry = DispatchWorkItem { [weak self] in
                guard let self else { return }
                self.apply(self.gesture.expire(), Date())
            }
            tapExpiry = expiry
            captureQueue.asyncAfter(deadline: .now() + max(0, until.timeIntervalSinceNow), execute: expiry)
        case .send(let since, let handsFree):
            finishCapture(at, since: since, handsFree: handsFree)
        case .discard:
            // No second press came: the microphone closes, and the pill goes back to what the
            // loop last asked for.
            lock.lock(); let listening = listeningShown; lock.unlock()
            let held = listeningOver()
            discardCapture()
            // With no microphone the pill never said "listening", and what it says stays.
            if listening { show(held?.state ?? "idle", held?.text ?? "") }
        case .ignore:
            break
        }
    }

    /// The microphone opens for the agent the person sees now.
    func captureBegan() { lock.lock(); spokenTo = (selected, stopCount); lock.unlock() }

    /// A tap stops what was said before it. The capture that the tap itself opened goes on (a
    /// second press makes it hands-free), so the tap does not count against that one.
    func tapped() { lock.lock(); stopCount += 1; stoppedAt = Self.clock(); spokenTo?.stops += 1; lock.unlock() }

    /// The microphone closed. Nil when the agent was changed since it opened, also when the
    /// person came back to the first one: those words are for nobody.
    func captureEnded() -> (agent: String, stops: Int)? {
        lock.lock(); defer { spokenTo = nil; lock.unlock() }
        guard let began = spokenTo, began.stops == stopCount else { return nil }
        return began
    }

    private func beginCapture(_ at: Date) {
        guard pressedAt == nil else { return }
        // A press that was already on its way when live stopped must not open the microphone.
        lock.lock(); let on = active, words = vocabulary, microphone = device, keep = keepAudio; lock.unlock()
        guard on else { return }
        captureBegan()
        pressedAt = at
        captureError = nil
        // With Whisper chosen the Mac's recognizer runs only when it can do so on the Mac itself.
        guard let recognizer = LiveRecognition(vocabulary: words, onDeviceOnly: keep) else { captureError = "the speech recognizer is not available"; return }
        // A new engine for every press. Reusing one across presses after a device switch made
        // `installTap` raise an Objective-C exception (the engine's cached format no longer
        // matched the microphone), and Swift cannot catch that: the helper app died.
        let audio = AVAudioEngine()
        let input = audio.inputNode
        do { if let microphone { try AudioDomain.selectInputDevice(input, requested: microphone) } } catch {
            captureError = "could not select microphone \(microphone ?? ""): \(error.localizedDescription)"; return
        }
        // The microphone's own format. After a device switch `outputFormat` still reports the
        // previous device's sample rate; `inputFormat` reports the hardware's.
        let format = input.inputFormat(forBus: 0)
        guard format.sampleRate.isFinite, format.sampleRate > 0, format.channelCount > 0 else { captureError = "no microphone input"; return }
        let recorder = keep ? LiveAudioKeeper(from: format) : nil
        keeper = recorder
        input.installTap(onBus: 0, bufferSize: 1024, format: format) { buffer, _ in
            recognizer.append(buffer)
            recorder?.write(buffer)
        }
        recognizer.start()
        do {
            audio.prepare()
            try audio.start()
        } catch {
            input.removeTap(onBus: 0)
            recognizer.cancel()
            captureError = "the microphone did not start: \(error.localizedDescription)"
            return
        }
        engine = audio
        recognition = recognizer
        micReadyMs = Int(Date().timeIntervalSince(at) * 1000)

        // Only now is anything being heard. The microphone took 0.24 to 0.84 s to come up after
        // the press in testing; a red dot before that invites words that are never recorded.
        // A quick tap is over by now, and says nothing: "Listening" is for a key still held.
        lock.lock(); let down = keyIsDown; lock.unlock()
        if down { showListening("") }
        let limit = DispatchWorkItem { [weak self] in
            guard let self, let since = self.pressedAt else { return }
            let handsFree = self.gesture.handsFree
            self.gesture.reset()
            self.finishCapture(Date(), since: since, handsFree: handsFree)
        }
        holdLimit = limit
        captureQueue.asyncAfter(deadline: .now() + Self.maxHold, execute: limit)
    }

    /// `captureQueue`. Stop listening and keep nothing.
    private func discardCapture() {
        listeningOver()
        keeper?.abandon()
        tapExpiry?.cancel()
        tapExpiry = nil
        holdLimit?.cancel()
        holdLimit = nil
        engine?.stop()
        engine?.inputNode.removeTap(onBus: 0)
        engine = nil
        recognition?.cancel()
        recognition = nil
        keeper = nil
        pressedAt = nil
    }

    /// `captureQueue`. Stop listening and hand over what was heard.
    private func finishCapture(_ at: Date, since: Date, handsFree: Bool) {
        let shown = listeningOver()
        // The microphone is closing now, so the pill stops saying "listening" now, not when
        // the last words come back.
        show("thinking", "")
        tapExpiry?.cancel()
        tapExpiry = nil
        holdLimit?.cancel()
        holdLimit = nil
        pressedAt = nil
        let held = (at.timeIntervalSince(since) * 100).rounded() / 100
        if let engine, !engine.isRunning { Platform.log("live microphone had stopped before listening ended") }
        engine?.stop()
        engine?.inputNode.removeTap(onBus: 0)
        engine = nil
        let recognizer = recognition
        recognition = nil
        Platform.log(handsFree ? "live hands-free listening ended after \(held) s" : "live key released after \(held) s")
        guard let recognizer else {
            let message = captureError ?? "the microphone was not ready"
            push(["event": "error", "message": message])
            show("error", message)
            return
        }
        let ready = micReadyMs
        let recording = keeper?.finish()
        keeper = nil
        let released = Date()
        // Requests are sent in the order they were spoken: if the one before this is still
        // waiting for its last words, it goes out now with what it has. (Done here and not
        // when this capture began, so the press of a tap does not send what the tap takes back.)
        settling?.flush()
        guard let began = captureEnded() else {
            Platform.log("live dropped a request: the agent was changed while it was being said")
            recognizer.cancel()
            if let recording { try? FileManager.default.removeItem(atPath: recording) }
            // What the loop has to say about the new agent (it is starting, it did not start) comes first.
            if let shown, shown.state != "idle" { show(shown.state, shown.text, shown.need) } else { show("idle", "Agent changed. Say that again.") }
            return
        }
        settling = recognizer
        recognizer.finish(wait: Self.finalWait) { [weak self] sentence in
            guard let self else { return }
            let text = String(sentence.prefix(Self.maxTextCharacters))
            let heardMs = Int(Date().timeIntervalSince(released) * 1000)
            let silent = text.isEmpty && recording == nil
            var event: [String: Any] = silent
                ? ["event": "silence", "seconds": held]
                : ["event": "utterance", "text": text, "seconds": held, "onDevice": recognizer.onDevice, "micReadyMs": ready, "heardMs": heardMs, "handsFree": handsFree, "agent": began.agent, "at": Self.clock()]
            if let recording { event["audio"] = recording }
            // A tap of the key, a change of agent, or live stopping, since these words were
            // spoken means the person took them back: the request is not sent.
            guard self.push(event, unlessStoppedSince: began.stops) else {
                Platform.log("live dropped a request that was stopped before its last words arrived")
                if let recording { try? FileManager.default.removeItem(atPath: recording) }
                return
            }
            Platform.log("live heard \(text.count) characters \(heardMs) ms after release (microphone ready \(ready) ms after press)")
            self.showQuietly(silent ? "idle" : "thinking", silent ? "Didn't catch that" : text)
        }
    }

    // MARK: a recorded file

    private func feed(_ action: [String: Any], completion: @escaping @Sendable ([String: Any]) -> Void) {
        guard let path = action["path"] as? String, path.hasPrefix("/"), FileManager.default.isReadableFile(atPath: path) else {
            completion(WireFormat.error("live feed needs the absolute path of a readable audio file")); return
        }
        let enqueue = action["queue"] as? Bool ?? false
        let macOnly = action["onDeviceOnly"] as? Bool ?? false
        lock.lock(); let words = vocabulary; lock.unlock()
        SFSpeechRecognizer.requestAuthorization { status in
            guard status == .authorized else {
                completion(WireFormat.failure("permission_denied", "Speech Recognition is off for Interceptor. Turn it on in System Settings > Privacy & Security > Speech Recognition.")); return
            }
            DispatchQueue.global().async { [self] in
                guard let recognizer = LiveRecognition(vocabulary: words, onDeviceOnly: macOnly) else {
                    completion(WireFormat.failure("provider_failed", "the speech recognizer is not available")); return
                }
                if recognizer.silent {
                    completion(WireFormat.failure("unsupported", "this Mac cannot transcribe its language on the Mac itself, and with Whisper chosen a recording is not sent to Apple. Pass --stt apple to use Apple's recognizer for this request.")); return
                }
                do {
                    let file = try AVAudioFile(forReading: URL(fileURLWithPath: path))
                    let format = file.processingFormat
                    let seconds = (Double(file.length) / format.sampleRate * 100).rounded() / 100
                    guard seconds > 0, seconds <= 60 else {
                        completion(WireFormat.failure("resource_limit", "live feed takes audio up to 60 seconds; this file is \(seconds) s")); return
                    }
                    recognizer.start()
                    while file.framePosition < file.length {
                        guard let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 8192) else { break }
                        try file.read(into: buffer)
                        if buffer.frameLength == 0 { break }
                        recognizer.request.append(buffer)
                    }
                    recognizer.finish(wait: seconds + 15) { [self] sentence in
                        let text = String(sentence.prefix(Self.maxTextCharacters))
                        if text.isEmpty {
                            if enqueue { push(["event": "silence", "seconds": seconds]) }
                            completion(WireFormat.success(["event": "silence", "seconds": seconds]))
                        } else {
                            if enqueue { push(["event": "utterance", "text": text, "seconds": seconds, "onDevice": recognizer.onDevice, "source": "file"]) }
                            completion(WireFormat.success(["event": "utterance", "text": text, "seconds": seconds, "onDevice": recognizer.onDevice, "source": "file"]))
                        }
                    }
                } catch {
                    completion(WireFormat.error("could not read \(path) as audio: \(error.localizedDescription)"))
                }
            }
        }
    }
}
