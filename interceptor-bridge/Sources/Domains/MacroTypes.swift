import Foundation

// Macros in the helper app: what the CLI sends, and the rules that need no window, so tests can
// reach them. The shapes are the CLI's (`interceptor macro … --json` and the `macos_macro` messages).

// MARK: a recording or a run, as its process reports it

/// The whole state of one recording or run. The process sends it again on every change and every
/// two seconds, so a lost message is repaired by the next one.
struct MacroActivity: Codable, Equatable, Sendable {
    struct Bounds: Codable, Equatable, Sendable { var x, y, w, h: Double }
    struct Field: Codable, Equatable, Sendable { var id, label, value: String }
    struct Picture: Codable, Equatable, Sendable { var picture: String?; var caption: String?; var shot: MacroSpot? }
    struct Ask: Codable, Equatable, Sendable {
        var id: String
        var kind: String
        var line: String
        var detail: String?
        var yes: String
        var fields: [Field]?
        var was: Picture?
        var now: Picture?
    }

    var id: String
    var kind: String
    var pid: Int32
    var control: String
    var phase: String
    var line: String
    // A recording.
    var source: String?
    var what: String?
    var bounds: Bounds?
    var mic: Bool?
    var network: Bool?
    var also: [String]?
    var keep: String?
    var startedAt: Double?
    var heldMs: Double?
    var pausedAt: Double?
    var steps: Int?
    var warning: String?
    // A run.
    var macro: String?
    var title: String?
    var step: Int?
    var total: Int?
    var agent: String?
    var ask: Ask?
    var tookMs: Double?
    var record: String?

    var recording: Bool { kind == "recording" }
    var ended: Bool { ["done", "finished", "stopped", "failed"].contains(phase) }
    /// On its way out already: a second stop has nothing to add.
    var stopping: Bool { ended || phase == "stopping" || phase == "finishing" }

    /// What a message says, or why it cannot be shown.
    static func read(_ action: [String: Any]) -> Result<MacroActivity, MacroFailure> {
        guard let data = try? JSONSerialization.data(withJSONObject: action.filter { $0.key != "type" && $0.key != "sub" }),
              let it = try? JSONDecoder().decode(MacroActivity.self, from: data) else {
            return .failure(MacroFailure("macro show needs id, kind, pid, control, phase and line, each of its own type"))
        }
        let phases = it.recording ? ["starting", "recording", "paused", "finishing", "failed"]
            : ["starting", "running", "paused", "fixing", "stopping", "done", "finished", "stopped", "failed"]
        guard !it.id.isEmpty, it.pid > 1, ["recording", "run"].contains(it.kind), phases.contains(it.phase) else {
            return .failure(MacroFailure("macro show does not know \(it.kind) \(it.phase)"))
        }
        return .success(it)
    }

    /// How long a recording has run, without its pauses. `now` in milliseconds since 1970.
    func elapsedMs(now: Double) -> Double { max(0, (pausedAt ?? now) - (startedAt ?? now) - (heldMs ?? 0)) }
}

struct MacroFailure: Error, Equatable, Sendable {
    let text: String
    init(_ text: String) { self.text = text }
}

/// Everything that is going on, and which of it the pill shows.
struct MacroBoard {
    private(set) var rows: [MacroActivity] = []
    /// Ended ones the person has put away. Their process may say it once more.
    private var away: Set<String> = []

    mutating func take(_ next: MacroActivity) {
        guard !away.contains(next.id) else { return }
        // One result at a time: the newest.
        if next.ended { rows.removeAll { $0.ended && $0.id != next.id } }
        if let index = rows.firstIndex(where: { $0.id == next.id }) { rows[index] = next } else { rows.append(next) }
    }

    mutating func drop(_ id: String) { rows.removeAll { $0.id == id } }

    mutating func putAwayEnded() {
        away.formUnion(rows.filter(\.ended).map(\.id))
        rows.removeAll(where: \.ended)
    }

    /// Nothing replaces a recording. Then a run that waits for the person, then the run that began
    /// first (two agents can each run one), then the last result.
    var front: MacroActivity? {
        rows.first { $0.recording && !$0.ended } ?? rows.first { $0.ask != nil && !$0.ended } ?? rows.first { !$0.ended } ?? rows.last
    }
}

// MARK: which face, and who has the keyboard

enum MacroFace: String, Sendable {
    case closed, macros, setup, review, steps, proof
    case starting, recording, running, ask, ended, note

    /// The faces a person types into. Never a recording, a run, or anything that only reports.
    var takesKeys: Bool { [.macros, .setup, .review, .steps, .proof, .ask].contains(self) }
    /// Live's own status does not replace these. Only "Listening…" does, while the talk key is held.
    var steady: Bool { [.starting, .recording, .running, .ask].contains(self) }
    var width: CGFloat {
        switch self {
        case .macros, .setup: return 620
        case .review: return 660
        case .steps: return 700
        case .proof: return 760
        default: return 580
        }
    }
}

enum MacroRules {
    /// The panel may have the keyboard only on a face with something to type into, and only once
    /// the person pressed the key or clicked. A message never gives it.
    static func mayBeKey(_ face: MacroFace, byPerson: Bool) -> Bool { byPerson && face.takesKeys }

    enum Press: Equatable { case open, close, stop, takeKeyboard }
    /// The macros key. While recording or running it stops. A question first gets the keyboard, so
    /// that Return typed in another app never answers it. There is no face the key does nothing on.
    static func press(_ face: MacroFace, keyboard: Bool) -> Press {
        switch face {
        case .recording, .running: return .stop
        case .starting: return .close
        case .ask: return keyboard ? .stop : .takeKeyboard
        case .macros, .setup, .review, .steps, .proof: return keyboard ? .close : .takeKeyboard
        case .closed, .ended, .note: return .open
        }
    }

    enum Typed: Equatable { case close, run(Int), record, yes, pass }
    /// A key typed while the panel has the keyboard. `editing`: a text field has it.
    static func typed(_ face: MacroFace, keyCode: UInt16, characters: String, modified: Bool, editing: Bool, macros: Int, plainQuestion: Bool) -> Typed {
        if keyCode == 53 { return .close }
        if modified || editing { return .pass }
        if face == .macros {
            if let n = Int(characters), (1...9).contains(n), n <= macros { return .run(n - 1) }
            if characters.lowercased() == "r" { return .record }
        }
        // A question whose buttons are in the pill's own row has no field and no default button of its own.
        if face == .ask, plainQuestion, keyCode == 36 || keyCode == 76 { return .yes }
        return .pass
    }
}

// MARK: files

enum MacroFiles {
    static var folder: String {
        let set = ProcessInfo.processInfo.environment["INTERCEPTOR_DATA_DIR"] ?? ""
        return set.isEmpty ? NSHomeDirectory() + "/.interceptor" : set
    }

    /// Whether `path` is a control file this app may write to: `<folder>/active/<id>.control`, with
    /// no link on the way that leads out of the folder.
    static func allows(_ path: String, folder: String = MacroFiles.folder) -> Bool {
        guard path.hasPrefix("/"), path.hasSuffix(".control") else { return false }
        func real(_ p: String) -> String? { realpath(p, nil).map { found in defer { free(found) }; return String(cString: found) } }
        guard let home = real(folder), let parent = real((path as NSString).deletingLastPathComponent) else { return false }
        return parent == home + "/active"
    }

    /// The process a recording or a run is, and its control file, from the file that process wrote itself.
    /// Any command can make up a message, so neither is taken from one: Stop writes to the one and can end the other.
    static func owner(of id: String, folder: String = MacroFiles.folder) -> (pid: Int32, control: String)? {
        guard !id.isEmpty, id.count <= 64, id.allSatisfy({ $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "-") }) else { return nil }
        let control = folder + "/active/\(id).control"
        guard allows(control, folder: folder), let data = FileManager.default.contents(atPath: folder + "/active/\(id).json"),
              let entry = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let pid = (entry["pid"] as? NSNumber)?.int32Value, pid > 1 else { return nil }
        return (pid, control)
    }

    /// One line at the end of the control file. The process that made the file reads it by itself,
    /// so a stop arrives with the daemon, the loop or the connection gone.
    static func append(_ order: [String: Any], to path: String, folder: String = MacroFiles.folder) -> Bool {
        guard allows(path, folder: folder), var data = try? JSONSerialization.data(withJSONObject: order, options: [.sortedKeys]) else { return false }
        data.append(0x0a)
        let fd = open(path, O_WRONLY | O_APPEND | O_CREAT | O_NOFOLLOW | O_CLOEXEC, 0o600)
        guard fd >= 0 else { return false }
        defer { Darwin.close(fd) }
        return data.withUnsafeBytes { write(fd, $0.baseAddress, $0.count) } == data.count
    }
}

// MARK: what the CLI answers

struct MacroRow: Codable, Equatable, Sendable, Identifiable {
    var name: String
    var title: String
    var app: String?
    var steps: Int
    var keep: String?
    var asks: Int?
    var inputs: [MacroActivity.Field]?
    var ran: String?
    var picture: String?
    var shot: MacroSpot?
    var bundleId: String?
    var id: String { name }
}

struct MacroStep: Codable, Equatable, Sendable, Identifiable {
    var n: Int
    var label: String
    var command: String?
    var said: String?
    var ask: Bool?
    var input: MacroActivity.Field?
    var inputOn: Bool?
    var suggest: [String]?
    var picture: String?
    /// Where the control is in the picture, as parts of it.
    var shot: MacroSpot?
    var problem: String?
    var id: Int { n }
}

struct MacroSpot: Codable, Equatable, Sendable {
    var x, y, w, h: Double
    /// How many points wide the whole picture is on a screen. Pictures are taken larger or smaller than that.
    var across: Double?

    /// A picture of `picture`'s shape at `zoom`, in a box: how large the whole of it is drawn, where it begins, and how
    /// much a point has become. As in the design, it starts at the picture's left edge and slides only as far as the
    /// control needs, so labels stay readable.
    func closeUp(of picture: CGSize, in box: CGSize, zoom: Double) -> (size: CGSize, origin: CGPoint, scale: Double) {
        guard picture.width > 0, picture.height > 0 else { return (box, .zero, zoom) }
        let wide = across ?? 1100, high = wide * picture.height / picture.width
        let scale = max(zoom, box.width / wide, box.height / high)
        let right = min(x * wide + min(w * wide, 130) + 26, wide)
        return (CGSize(width: wide * scale, height: high * scale),
                CGPoint(x: min(0, max(box.width - wide * scale, box.width - right * scale)), y: min(0, max(box.height - high * scale, box.height / 2 - (y + h / 2) * high * scale))), scale)
    }
}

struct MacroDetail: Codable, Equatable, Sendable {
    var name: String
    var title: String
    var app: String?
    var keep: String?
    var bundleId: String?
    var steps: [MacroStep]
    var lastRecord: String?
}

struct MacroDraft: Codable, Equatable, Sendable {
    var id: String
    var title: String
    var name: String
    var by: String?
    var doneWhen: String?
    var steps: [MacroStep]
}

struct MacroRecord: Codable, Equatable, Sendable {
    struct Request: Codable, Equatable, Sendable { var method: String; var url: String; var status: Int? }
    struct Picture: Codable, Equatable, Sendable { var path: String; var kind: String?; var w: Double?; var h: Double?; var spot: MacroSpot? }
    struct Step: Codable, Equatable, Sendable, Identifiable {
        var n: Int
        var at: String
        var label: String
        var command: String?
        var `where`: String?
        var code: Int?
        var net: [Request]?
        var picture: Picture?
        /// "done", "failed", "not done" or "unclear" for a step of a run. An older record, and a recording, say nothing.
        var outcome: String?
        /// The whole sentence to show when it is not "done".
        var status: String?
        var id: Int { n }
        var happened: Bool { outcome == nil || outcome == "done" }
    }
    struct Span: Codable, Equatable, Sendable { var from, to: Double }
    struct Video: Codable, Equatable, Sendable { var path: String; var seconds: Double; var marks: [Double]?; var covered: [Span]? }

    var id: String
    var title: String
    var user: String?
    var start: String
    var level: String
    var result: String?
    /// "3 of 5 steps done, 1 not done, 1 step not run".
    var tally: String?
    var confirmed: Bool?
    var claim: String?
    var sealedAt: String?
    var notSeen: [String]?
    var steps: [Step]
    var video: Video?
}

struct MacroVerdict: Codable, Equatable, Sendable {
    struct Change: Codable, Equatable, Sendable { var file: String; var why: String? }
    var ok: Bool
    var changed: [Change]?
}

struct MacroWindow: Codable, Equatable, Sendable, Identifiable {
    var app: String
    var bundleId: String
    var pid: Int32
    var windowId: Int
    var title: String
    var bounds: MacroActivity.Bounds
    var id: Int { windowId }
    /// "Notes: Meeting", cut to fit beside others.
    var words: String {
        let all = title.isEmpty ? app : "\(app): \(title)"
        return all.count > 36 ? all.prefix(35).trimmingCharacters(in: .whitespaces) + "…" : all
    }

    /// The person's windows, front to back, without this app's own. `list` is what
    /// `CGWindowListCopyWindowInfo` gives.
    static func read(_ list: [[String: Any]], own: Int32, bundle: (Int32) -> String?) -> [MacroWindow] {
        list.compactMap { row in
            guard row["kCGWindowLayer"] as? Int == 0, let pid = (row["kCGWindowOwnerPID"] as? NSNumber)?.int32Value, pid != own,
                  let number = row["kCGWindowNumber"] as? Int, (row["kCGWindowAlpha"] as? Double ?? 1) > 0,
                  let box = row["kCGWindowBounds"] as? [String: Any], let w = box["Width"] as? Double, let h = box["Height"] as? Double,
                  let x = box["X"] as? Double, let y = box["Y"] as? Double, w >= 60, h >= 60 else { return nil }
            return MacroWindow(app: row["kCGWindowOwnerName"] as? String ?? "", bundleId: bundle(pid) ?? "", pid: pid, windowId: number,
                               title: row["kCGWindowName"] as? String ?? "", bounds: .init(x: x, y: y, w: w, h: h))
        }
    }

    /// Whether a browser tab can be recorded in it. The CLI has the last word: it knows which
    /// browsers are connected.
    var isBrowser: Bool { Self.isBrowser(bundleId) }

    static func isBrowser(_ bundleId: String) -> Bool {
        ["com.google.chrome", "com.brave.browser", "com.microsoft.edgemac", "com.apple.safari", "company.thebrowser", "com.vivaldi", "com.operasoftware", "org.chromium"]
            .contains { bundleId.lowercased().hasPrefix($0) }
    }
}

// MARK: the last setup

/// `config.json` → `macro`. Only the CLI writes it.
struct MacroSettings: Equatable, Sendable {
    static let defaultKey = "ctrl+option+5"
    static let levels = ["steps", "pictures", "video"]
    static let extras = ["clipboard", "files", "notifications", "console"]

    var key = MacroSettings.defaultKey
    var openKey = true
    var source = "tab"
    var mic = false
    var network = false
    var also: [String] = []
    var keep = "pictures"
    /// Whether the person's agent may read the steps to name them. Off, nothing of a recording leaves the Mac.
    var describe = true

    static func read(_ config: Data?) -> MacroSettings {
        var out = MacroSettings()
        guard let config, let root = try? JSONSerialization.jsonObject(with: config) as? [String: Any], let saved = root["macro"] as? [String: Any] else { return out }
        if let key = saved["key"] as? String, !key.isEmpty { out.key = key }
        out.openKey = saved["openKey"] as? Bool ?? true
        if let source = saved["source"] as? String, ["tab", "window", "screen"].contains(source) { out.source = source }
        out.mic = saved["mic"] as? Bool ?? false
        out.network = saved["network"] as? Bool ?? false
        out.also = (saved["also"] as? [String] ?? []).filter(extras.contains)
        // Video is chosen for one recording and never becomes the setting.
        if saved["keep"] as? String == "steps" { out.keep = "steps" }
        out.describe = saved["describe"] as? Bool ?? true
        return out
    }

    /// `interceptor macro record start …`. The person pressed Record, so the tab in front may be recorded although
    /// it is not in Interceptor's group. In a window or the whole screen too: only its page knows the names in it.
    func recordArguments(window: Int?) -> [String] {
        var out = ["macro", "record", "start"]
        switch source {
        case "window": out += ["--window", window.map(String.init) ?? "front"]
        case "screen": out += ["--screen"]
        default: out += ["--tab", "front"]
        }
        out.append("--any-tab")
        if mic { out.append("--mic") }
        if network { out.append("--network") }
        if !also.isEmpty { out += ["--also", also.joined(separator: ",")] }
        return out + ["--keep", keep, "--detach", "--json"]
    }

    /// `interceptor macro use …`: the same choices, remembered for next time.
    var useArguments: [String] {
        ["macro", "use", "--source", source, mic ? "--mic" : "--no-mic", network ? "--network" : "--no-network",
         "--also", also.joined(separator: ","), "--keep", keep == "video" ? "pictures" : keep, describe ? "--describe" : "--no-describe", "--json"]
    }

    /// "Browser tab, microphone, pictures".
    var words: String {
        ([MacroWords.sources[source] ?? "", mic ? "microphone" : "", network ? "network" : ""] + also.map { (MacroWords.extras[$0] ?? $0).lowercased() } + [keep])
            .filter { !$0.isEmpty }.joined(separator: ", ")
    }
}

// MARK: the review of a stopped recording

/// The steps as the recorder wrote them, with what the person changed. The agent's words can
/// arrive later: they fill in what the person has not touched.
struct MacroReview: Equatable, Sendable {
    struct Row: Equatable, Sendable, Identifiable {
        var step: MacroStep
        var ask: Bool
        var input: Bool
        var id: Int { step.n }
    }

    private(set) var draft: MacroDraft
    var title: String
    var doneWhen: String
    var rows: [Row]

    init(_ draft: MacroDraft) {
        self.draft = draft
        title = draft.title
        doneWhen = draft.doneWhen ?? ""
        rows = draft.steps.map { Row(step: $0, ask: $0.ask ?? false, input: $0.inputOn ?? false) }
    }

    mutating func take(_ next: MacroDraft) {
        guard next.id == draft.id else { return }
        if title == draft.title { title = next.title }
        if doneWhen == draft.doneWhen ?? "" { doneWhen = next.doneWhen ?? "" }
        rows = rows.compactMap { row in
            guard let step = next.steps.first(where: { $0.n == row.id }), let old = draft.steps.first(where: { $0.n == row.id }) else { return nil }
            return Row(step: step, ask: row.ask == (old.ask ?? false) ? step.ask ?? false : row.ask,
                       input: row.input == (old.inputOn ?? false) ? step.inputOn ?? false : row.input)
        }
        draft = next
    }

    private var cleanTitle: String {
        let typed = title.trimmingCharacters(in: .whitespacesAndNewlines)
        return typed.isEmpty ? draft.title : typed
    }

    /// `interceptor macro save …`: only what differs from the draft is said. The CLI makes the file's name from the
    /// title, one that no macro has yet.
    var saveArguments: [String] {
        var out = ["macro", "save", draft.id, "--title", cleanTitle]
        for old in draft.steps {
            guard let row = rows.first(where: { $0.id == old.n }) else { out += ["--drop", String(old.n)]; continue }
            if row.ask != (old.ask ?? false) { out += [row.ask ? "--ask" : "--no-ask", String(old.n)] }
            if row.input != (old.inputOn ?? false) { out += [row.input ? "--input" : "--no-input", String(old.n)] }
        }
        let done = doneWhen.trimmingCharacters(in: .whitespacesAndNewlines)
        if done != draft.doneWhen ?? "" { out += done.isEmpty ? ["--no-done-when"] : ["--done-when", done] }
        return out + ["--json"]
    }
}

// MARK: words

enum MacroWords {
    static let sources = ["tab": "Browser tab", "window": "Window", "screen": "Full screen"]
    static let extras = ["clipboard": "Clipboard", "files": "Files saved", "notifications": "Notifications", "console": "Console"]
    static let levels = ["steps": "A written list of every action, with the time and the page.",
                         "pictures": "The steps, plus a picture of each one.",
                         "video": "The pictures, plus a screen recording from start to finish."]

    static func clock(_ ms: Double) -> String {
        let seconds = Int(max(0, ms) / 1000)
        return "\(seconds / 60):" + String(format: "%02d", seconds % 60)
    }

    static func steps(_ n: Int) -> String { "\(n) step\(n == 1 ? "" : "s")" }

    /// "Harbor · Ran Friday", or only "Harbor · ".
    static func tile(_ row: MacroRow, ran: Bool = true) -> String {
        let app = row.app ?? "", last = row.ran ?? ""
        return (app.isEmpty || last.isEmpty ? app : app + " · ") + (ran ? last : "")
    }

    /// "9:29:28 PM" and "Dec 22, 2026" from the record's own ISO time: the clock on the wall where
    /// it was made, also when it is looked at from another time zone.
    static func time(_ iso: String?, _ style: String) -> String {
        guard let iso, let date = parse(iso) else { return "" }
        let format = DateFormatter()
        format.locale = Locale(identifier: "en_US")
        let zone = iso.suffix(6)
        if let sign = zone.first, sign == "+" || sign == "-", let hours = Int(zone.dropFirst().prefix(2)), let minutes = Int(zone.suffix(2)) {
            format.timeZone = TimeZone(secondsFromGMT: (hours * 60 + minutes) * (sign == "-" ? -60 : 60))
        }
        format.dateFormat = style
        return format.string(from: date)
    }

    static func parse(_ iso: String) -> Date? {
        let format = ISO8601DateFormatter()
        format.formatOptions = [.withInternetDateTime]
        if let date = format.date(from: iso) { return date }
        format.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return format.date(from: iso)
    }

    /// "harbor.example/expenses/new"
    static func place(_ address: String?) -> String {
        guard let address else { return "" }
        guard let url = URL(string: address), let host = url.host() else { return address }
        return host + (url.path() == "/" ? "" : url.path())
    }

    static func request(_ it: MacroRecord.Request) -> String {
        let known = [200: "OK", 201: "Created", 204: "No Content", 400: "Bad Request", 401: "Unauthorized", 403: "Forbidden", 404: "Not Found", 500: "Server Error"]
        guard let status = it.status else { return "\(it.method) \(it.url)" }
        return "\(it.method) \(it.url), \(status)" + (known[status].map { " " + $0 } ?? "")
    }

    static func size(_ bytes: Double) -> String { bytes >= 1e9 ? String(format: "%.1f GB", bytes / 1e9) : "\(max(1, Int((bytes / 1e6).rounded()))) MB" }

    /// What the pill says when the process of a recording or a run is gone without a last word.
    static func gone(_ it: MacroActivity) -> String {
        it.recording ? "The recording ended by itself and is not complete" : (it.step ?? 0) > 0 ? "\(it.title ?? "The macro") ended by itself at step \(it.step!), which may still finish" : "\(it.title ?? "The macro") ended by itself before its first step"
    }
}
