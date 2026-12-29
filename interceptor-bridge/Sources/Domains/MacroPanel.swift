import AppKit
import SwiftUI

/// What the person did in the tray or on the pill's row.
enum MacroAction: Equatable, Sendable {
    case macros, setup, close, resized
    case record, run(String), steps(String), keep(String)
    case save(andRun: Bool), discardDraft
    /// The question it answers goes along: another one can be in front by the time the button comes up.
    case answer(String, to: String), stop
    case proof(String), export, reveal
}

/// The pill's row for each face: the words of the approved design.
enum MacroHeads {
    private static let close = PillHead.Tool.icon("x", label: "Close", action: "close")
    private static let back = PillHead.Tool.icon("back", label: "Back to macros", action: "macros")

    static func recording(_ it: MacroActivity, now: Double, sure: Bool) -> PillHead {
        let paused = it.phase == "paused", what = it.what.map { $0.isEmpty ? "" : ": " + $0 } ?? ""
        var tools: [PillHead.Tool] = [.sign(it.source ?? "screen", label: "Recording \((MacroWords.sources[it.source ?? ""] ?? "").lowercased())\(what)", tone: .quiet)]
        if it.mic == true { tools.append(.microphone) }
        if it.network == true { tools.append(.sign("network", label: "Network is on", tone: .good)) }
        tools += (it.also ?? []).map { .sign($0, label: "\(MacroWords.extras[$0] ?? $0) is on", tone: .good) }
        var head = PillHead(eyebrow: paused ? "Paused" : "Recording", time: MacroWords.clock(it.elapsedMs(now: now)), after: (it.steps ?? 0) > 0 ? MacroWords.steps(it.steps!) : "",
                            line: it.line.isEmpty ? "Do the task. I'm following along." : it.line, warning: it.warning ?? "", tone: paused ? .ask : .rec, pulse: !paused, steady: true)
        switch it.phase {
        case "starting": head.eyebrow = "Starting"; head.time = ""; head.line = "Getting ready to record"; tools = []
        case "finishing": head.eyebrow = "Finishing"; head.line = "Writing down the steps"; head.warning = ""
            // A recorder that hangs says nothing more, and this ends it.
            head.tools = [.text("Stop", icon: "stop", action: "stop", style: .plain)]
            return head
        case "paused": head.line = "Paused. Nothing is being recorded."
        default: break
        }
        if !tools.isEmpty {
            tools += [.icon(paused ? "play" : "pause", label: paused ? "Resume" : "Pause", action: paused ? "resume" : "pause"),
                      sure ? .text("Discard it?", action: "discard", style: .sure) : .icon("discard", label: "Discard this recording", action: "discard"),
                      .text("Stop", icon: "stop", action: "stop", style: .stop)]
        }
        head.tools = tools
        return head
    }

    static func run(_ it: MacroActivity) -> PillHead {
        let step = it.step ?? 0, total = it.total ?? 0
        var head = PillHead(eyebrow: "Running", time: step > 0 ? "\(min(step, total)) of \(total)" : "", line: it.line, tone: .info, pulse: true,
                            progress: .init(step: step, total: total, waiting: false), steady: true)
        let stop = PillHead.Tool.text("Stop", icon: "stop", action: "stop", style: .plain)
        switch it.phase {
        case "starting": head.eyebrow = "Starting"; head.line = it.title ?? it.line; head.tools = [stop]
        case "paused": head.eyebrow = "Paused"; head.line = "Paused. Nothing will happen until you resume."; head.tone = .ask; head.pulse = false
            head.tools = [.icon("play", label: "Resume", action: "resume"), stop]
        case "fixing": head.eyebrow = "Fixing"; head.tone = .ask; head.tools = [stop]
        case "stopping": head.eyebrow = "Stopping"; head.pulse = false
        default: head.tools = [.icon("pause", label: "Pause", action: "pause"), stop]
        }
        if it.phase == "running", let title = it.title { head.after = title }
        guard let ask = it.ask else { return head }
        head.eyebrow = ask.kind == "inputs" ? "Before it runs" : "Your call"
        if ask.kind == "inputs" || ask.kind == "start" { head.time = "" }
        head.after = ""
        head.line = ask.line
        head.tone = .ask
        head.pulse = false
        head.progress?.waiting = true
        head.tools = []
        if inRow(ask) {
            head.tools = ask.kind == "judge"
                ? [.text("No, it didn't", action: "wrong#\(ask.id)", style: .plain), .text(ask.yes, action: "right#\(ask.id)", style: .main)]
                : [.text("Stop", action: "stop", style: .plain), .text(ask.yes, action: "yes#\(ask.id)", style: .main)]
        }
        return head
    }

    /// A question with nothing to fill in or to look at is asked and answered in the row itself.
    static func inRow(_ ask: MacroActivity.Ask) -> Bool { ["step", "judge"].contains(ask.kind) && (ask.detail ?? "").isEmpty }

    static func ended(_ it: MacroActivity) -> PillHead {
        let look: (String, PillHead.Tone) = switch it.phase {
        case "done": ("Done", .good)
        case "finished": ("Finished", .ask)
        case "stopped": ("Stopped", .ask)
        default: (it.recording ? "Not recorded" : "Did not finish", .rec)
        }
        return PillHead(eyebrow: look.0, time: it.tookMs.map(MacroWords.clock) ?? "", line: it.line, tone: look.1,
                        tools: (it.record == nil ? [] : [.text("See proof", action: "proof", style: .plain)]) + [close])
    }

    static func macros() -> PillHead { PillHead(eyebrow: "Macros", line: "Pick one to run, or say its name", tools: [.agents, close]) }
    static func setup() -> PillHead { PillHead(eyebrow: "New macro", line: "Choose what to share, then do the task once", tools: [.agents, close]) }

    static func review(_ review: MacroReview) -> PillHead {
        let n = review.rows.count, by = review.draft.by ?? "rules"
        let steps = n == 1 ? "this step" : "these \(n) steps"
        let line = by == "rules" ? "\(MacroWords.steps(n)) from what you did, named by rule" : "\(by) named \(steps) from what you did"
        return PillHead(eyebrow: "New macro", line: line, tone: .good, tools: [.agents, close])
    }

    static func steps(_ detail: MacroDetail) -> PillHead { PillHead(eyebrow: detail.app ?? "Macro", line: detail.title, tools: [back, close]) }

    static func proof(_ record: MacroRecord, savedTo: String?) -> PillHead {
        if let savedTo {
            let path = (savedTo as NSString).abbreviatingWithTildeInPath as NSString
            return PillHead(eyebrow: "Proof saved", line: "\(path.lastPathComponent) is in \(path.deletingLastPathComponent)", tone: .good,
                            tools: [.text("Show in Finder", action: "reveal", style: .plain), close])
        }
        return PillHead(eyebrow: "Proof", line: "\(record.title), \(MacroWords.time(record.start, "MMM d 'at' h:mm a"))",
                        tone: record.confirmed == true || record.result == "recorded" ? .good : .ask, tools: [back, close])
    }

    /// The agent beside it has no tools or skills from Interceptor. The dropdown names it, so the line is short enough for the row.
    static func offer(_ app: SetupApp) -> PillHead {
        // In Claude only the Code tab loads them.
        let skills = "skills" + (app.skills?.onlyIn.map { " (\($0))" } ?? "")
        let lacks = [(app.mcp, "tools"), (app.skills, skills)].filter { $0.0?.state == "missing" }.map(\.1).joined(separator: " and ")
        return PillHead(eyebrow: app.label, line: "Interceptor's \(lacks) are missing", tone: .ask,
                        tools: [.agents, add, .icon("x", label: "Not now", action: "close")])
    }
    static let add = PillHead.Tool.text("Add", action: "add", style: .main)

    /// `now`: the app as it was found after the install. What is there counts, not what an answer said.
    static func added(_ app: SetupApp, now: SetupApp?, live: Bool) -> PillHead {
        func says(_ line: String, _ tone: PillHead.Tone, again: Bool = false) -> PillHead {
            PillHead(eyebrow: app.label, line: line, tone: tone, tools: again ? [.agents, add, close] : [.agents, close])
        }
        guard let now else { return says("It is not known whether that worked", .ask, again: true) }
        let tools = app.mcp?.state == "missing", skills = app.skills?.state == "missing"
        let noTools = tools && now.mcp?.isThere != true, noSkills = skills && now.skills?.isThere != true
        // Claude is not started by Live, so it is Claude that has to be opened again.
        let live = live && app.id != "claude-desktop"
        if !noTools, !noSkills {
            return says(live ? "Added. Close Live and open it again to use it." : "Added. Quit \(app.label) and open \(app.ids.count > 1 ? "them" : "it") again.", .good)
        }
        // A part of it is there: that is said too, for it takes opening the app again to use it.
        let some = (now.skills?.there ?? 0) > (app.skills?.there ?? 0)
        if let done = tools && !noTools ? "Tools" : skills && !noSkills ? "Skills" : some ? "Some skills" : nil {
            let part = noTools ? now.mcp : now.skills, name = noTools ? "tools" : "skills"
            let left = part?.state == "yours" ? "\(name) are yours" : noTools || (now.skills?.there ?? 0) == 0 ? "\(name) not" : "not all skills"
            let what = "\(done) added, \(left)."
            // Claude loads them only after it was quit, and that has to be said in the room there is.
            if app.id == "claude-desktop" { return says("\(done == "Some skills" ? "Only some skills added." : what) Quit and reopen Claude.", .ask, again: now.missing) }
            return says("\(what) Open \(live ? "Live" : app.ids.count > 1 ? "them" : "it") again.", .ask, again: now.missing)
        }
        if now.missing { return says("That did not work. Try once more.", .rec, again: true) }
        return now.mcp?.state == "unreadable" ? says("Its settings file could not be read", .rec) : says("What is there is your own, and it stays", .ask)
    }

    static func waiting(_ eyebrow: String, _ line: String) -> PillHead { PillHead(eyebrow: eyebrow, line: line, tone: .info, pulse: true, steady: true) }
    static func note(_ eyebrow: String, _ line: String, _ tone: PillHead.Tone) -> PillHead { PillHead(eyebrow: eyebrow, line: line, tone: tone, tools: [close]) }
}

/// One AI app of `interceptor setup`.
struct SetupApp: Decodable, Equatable, Sendable {
    struct Part: Decodable, Equatable, Sendable {
        var state: String, there: Int?, onlyIn: String?
        /// One skill of the person's own does not make the others theirs.
        var isThere: Bool { state == "there" || state == "yours" && (there ?? 0) > 0 }
    }
    var id: String, ids: [String], label: String, missing: Bool
    var skills: Part?, mcp: Part?
}

/// Keeps the pill, the tray and what is going on in step. Main thread only.
@MainActor
final class MacroPanel {
    let model = MacroTrayModel()
    private(set) var board = MacroBoard()
    private let live: LiveDomain
    private let cli: MacroCLI.Run
    private let frame = MacroFrame()
    private var pill: LivePill?
    private var host: MacroTrayHost?
    /// The person pressed the key or clicked, for the face that is up now.
    private var byPerson = false
    private var opened = MacroFace.closed
    /// Asked of the CLI and not heard of yet.
    private var waiting: PillHead?
    /// How often Record was pressed: two starts say the same words.
    private var records = 0
    private var note: PillHead?
    private var sure = false
    /// A save or an export is on its way: a second press does not start another.
    private var busy = false
    /// When each process started: a signal goes only to that one, never to a later one with its number.
    private var born: [String: UInt64] = [:]
    /// When each last said something.
    private var heard: [String: Date] = [:]
    /// Recordings and runs the person has stopped here, and recordings whose steps belong in the tray.
    private var stopped: Set<String> = [], expected: Set<String> = []
    private var answered: Set<String> = []
    private var agents: [(id: String, label: String)] = [], agent = ""
    /// What the agent shown is missing, and the words for it: the offer, "Adding…", or what came of it. It is about that app and
    /// goes when another agent is picked. An offer waits until the person answers it or talks to the agent.
    private var offer: (app: SetupApp, head: PillHead)?
    /// Each agent is looked at once while this app runs, and never again after "Not now".
    private var lookedAt: Set<String> = []
    static var store = UserDefaults.standard
    private var saved = MacroSettings()
    private var timer: Timer?
    private var ticks = 0
    private var said = ""

    init(live: LiveDomain, cli: @escaping MacroCLI.Run = MacroCLI.run) {
        self.live = live
        self.cli = cli
        model.act = { [weak self] in self?.act($0) }
        LivePill.onMake = { [weak self] in self?.wire($0) }
    }

    var hasKeyboard: Bool { pill?.hasKeyboard ?? false }
    /// The key that opens the tray, for the button beside Live's dropdown to say.
    var key = "" { didSet { LivePill.current?.set(macrosKey: key) } }

    /// What the pill shows. A recording or a run goes before anything the person has open.
    var face: MacroFace {
        if let it = board.front, !it.ended { return it.recording ? .recording : it.ask != nil ? .ask : .running }
        if waiting != nil { return .starting }
        // With no macros yet the tray opens on recording one.
        if opened == .macros, model.rows.isEmpty { return .setup }
        if opened != .closed { return opened }
        if note != nil { return .note }
        if board.front != nil { return .ended }
        return shownOffer == nil ? .closed : .note
    }

    private var head: PillHead? {
        switch face {
        case .closed: return nil
        case .recording: return board.front.map { MacroHeads.recording($0, now: Date().timeIntervalSince1970 * 1000, sure: sure) }
        case .running, .ask: return board.front.map(MacroHeads.run)
        case .ended: return board.front.map(MacroHeads.ended)
        case .starting: return waiting
        case .note: return note ?? shownOffer
        case .macros: return withOffer(MacroHeads.macros())
        case .setup: return withOffer(MacroHeads.setup())
        case .review: return model.review.map(MacroHeads.review).map(withOffer)
        case .steps: return model.detail.map(MacroHeads.steps)
        case .proof: return model.record.map { MacroHeads.proof($0, savedTo: model.savedTo) }
        }
    }

    /// It never covers words of Live's own, such as who was signed out: it comes when Live's line is empty. And with a Codex whose
    /// settings folder setup does not see from here, nothing is offered or called added.
    private var shownOffer: PillHead? {
        guard let offer else { return nil }
        guard let up = LivePill.current, up.live else { return offer.head }
        return up.quiet && !(up.ownCodexHome && offer.app.ids.contains("codex")) ? offer.head : nil
    }

    /// Beside the tray's dropdown the offer takes the row's words, and its button goes next to the dropdown.
    private func withOffer(_ head: PillHead) -> PillHead {
        guard let offer = shownOffer else { return head }
        var head = head
        (head.eyebrow, head.line, head.tone) = (offer.eyebrow, offer.line, offer.tone)
        if offer.tools.contains(MacroHeads.add) { head.tools.insert(MacroHeads.add, at: 1) }
        return head
    }

    // MARK: drawing

    private func wire(_ pill: LivePill) {
        pill.set(macrosKey: key)
        pill.onTool = { [weak self] in self?.tool($0) }
        pill.onAgent = { [weak self] in self?.choose(agent: $0) }
        // Afterwards: the dropdown can change in the middle of drawing.
        pill.onShown = { [weak self] agent in DispatchQueue.main.async { self?.shows(agent) } }
        pill.onLine = { [weak self] in self?.liveSaid() }
        // Talking to the agent puts the last result away: from here on the pill is Live's.
        pill.onListening = { [weak self] in
            guard let self, self.face == .ended || self.face == .note else { return }
            if self.note == nil, self.face == .note { self.offer = nil }
            self.putAway()
        }
        pill.listen(click: { [weak self] in self?.clicked() }, key: { [weak self] in self?.typed($0) ?? false }, keyboard: { [weak self] in self?.model.keyboard = $0 })
    }

    private func clicked() {
        guard face.takesKeys else { return }
        byPerson = true
        refresh()
        pill?.takeKeyboard()
    }

    func refresh() {
        let now = face, turned = model.face != now
        if turned { model.face = now; model.problem = now == .setup || now == .macros || now == .review ? model.problem : ""; sure = false }
        let ask = board.front?.ask
        if model.ask != ask {
            // A question never takes the keyboard: the person clicks into it, or presses the key.
            if model.ask?.id != ask?.id { byPerson = false; model.values = Dictionary((ask?.fields ?? []).map { ($0.id, $0.value) }) { $1 } }
            model.ask = ask
        }
        guard let head else {
            pill?.carry(nil)
            pill = nil
            byPerson = false
            tickIfNeeded()
            return
        }
        let up = pill ?? live.makePill()
        if pill == nil { wire(up) }
        pill = up
        let hasTray = [.macros, .setup, .review, .steps].contains(now) || now == .proof && model.savedTo == nil || now == .ask && ask.map(MacroHeads.inRow) == false
        let width = min(model.width, (NSScreen.screens.first?.visibleFrame.width ?? 2000) - 24)
        var height: CGFloat = 0
        if hasTray {
            let tray = host ?? MacroTrayHost(model)
            host = tray
            height = tray.height(for: width)
        }
        up.carry(head, tray: hasTray ? host : nil, width: width, height: height, mayBeKey: MacroRules.mayBeKey(now, byPerson: byPerson))
        up.present()
        if turned, up.hasKeyboard { up.startOver() }
        if !live.isOn { offerAgents(up) }
        say(head, now)
        tickIfNeeded()
    }

    /// VoiceOver hears a question, a result and a change of state, not every step.
    private func say(_ head: PillHead, _ face: MacroFace) {
        let words = [.ask, .ended, .note].contains(face) ? head.spoken : [.recording, .running].contains(face) ? head.eyebrow : ""
        guard words != said else { return }
        said = words
        guard !words.isEmpty, NSWorkspace.shared.isVoiceOverEnabled else { return }
        NSAccessibility.post(element: NSApplication.shared, notification: .announcementRequested, userInfo: [.announcement: words, .priority: NSAccessibilityPriorityLevel.high.rawValue])
    }

    private func tickIfNeeded() {
        let needed = board.rows.contains { !$0.ended } || face == .setup || face == .review
        if !needed { timer?.invalidate(); timer = nil; frame.hide(); return }
        guard timer == nil else { return }
        let next = Timer(timeInterval: 0.1, repeats: true) { [weak self] _ in MainActor.assumeIsolated { self?.tick() } }
        RunLoop.main.add(next, forMode: .common)
        timer = next
        placeFrame()
    }

    private func tick() {
        ticks += 1
        if ticks % 10 == 0 {
            dropGone()
            if face == .review, reviewIsOver {
                model.review = nil
                opened = .closed
                tell("Interceptor Live", "These steps were saved or thrown away by a command", .quiet)
            }
        }
        if ticks % 5 == 0 { placeFrame() }
        guard face == .recording, let it = board.front else { return }
        if it.mic == true { pill?.set(microphone: CGFloat(MacroMic.shared.level)) }
        if head != pill?.head { refresh() }
    }

    /// Round what will be shared, and round what is being recorded while the person can see it.
    private func placeFrame() {
        if face == .setup {
            model.windows = Self.windows()
            switch model.setup.source {
            case "screen": frame.show(nil, recording: false)
            case "window": frame.show(model.windows.first { $0.windowId == model.window } ?? model.windows.first, recording: false)
            default: if let first = model.windows.first, first.isBrowser { frame.show(first, recording: false) } else { frame.hide() }
            }
            return
        }
        guard face == .recording, let it = board.front, ["recording", "paused"].contains(it.phase) else { frame.hide(); return }
        if it.source == "screen" { frame.show(nil, recording: true); return }
        // Another window is in front of it now: a frame there would be round the wrong thing.
        guard let first = Self.windows().first, let b = it.bounds, abs(first.bounds.x - b.x) < 4, abs(first.bounds.y - b.y) < 4, abs(first.bounds.w - b.w) < 4, abs(first.bounds.h - b.h) < 4 else { frame.hide(); return }
        frame.show(first, recording: true)
    }

    // MARK: what a recording or a run says

    func show(_ next: MacroActivity) -> Bool {
        // Its steps are in the tray already: this is its last word, come late.
        if next.recording, model.review?.draft.id == next.id { return true }
        heard[next.id] = Date()
        var next = next
        if let ask = next.ask, answered.contains(ask.id) { next.ask = nil }
        if born[next.id] == nil { born[next.id] = LiveDomain.processStart(next.pid) }
        waiting = nil
        note = nil
        if !next.ended { opened = .closed }
        board.take(next)
        refresh()
        if next.ended { leaveLater(next.id, after: Self.resultStays) }
        return !NSScreen.screens.isEmpty && (next.ask == nil || board.front?.id == next.id)
    }

    /// How long a result stays when nobody closes it. An agent or a schedule can have started the run, with nobody at the Mac.
    static var resultStays: TimeInterval = 60

    /// A result leaves by itself, but not from under the pointer. One the person opened, closed or replaced is off the board already.
    private func leaveLater(_ id: String, after wait: TimeInterval) {
        DispatchQueue.main.asyncAfter(deadline: .now() + wait) { [weak self] in
            guard let self, self.board.rows.contains(where: { $0.id == id && $0.ended }) else { return }
            if self.face == .ended, self.pill?.underPointer == true { self.leaveLater(id, after: min(5, wait)); return }
            self.board.putAwayEnded()
            self.refresh()
        }
    }

    /// A recording or a run is over when its state file or its process is gone, whoever ended it. One
    /// that ended or was stopped has said its last word; any other has not, and the pill says so for six seconds.
    private func dropGone() {
        let before = board.rows.count
        for it in board.rows where !it.ended && (MacroFiles.owner(of: it.id) == nil || born[it.id] == nil || LiveDomain.processStart(it.pid) != born[it.id]) {
            board.drop(it.id)
            // Killed, it could not end what listens or films for it. The CLI does, by the ids in the state file.
            if !expected.contains(it.id), MacroFiles.owner(of: it.id) != nil {
                cli(it.recording ? ["macro", "record", "stop", it.id, "--json"] : ["macro", "status", "--json"], 20) { _ in }
            }
            if it.recording, expected.contains(it.id) {
                if waiting == nil { waiting = MacroHeads.waiting("Finishing", "Writing down the steps") }
                askForSteps(it, limit: 10)
            } else if it.recording && (it.stopping || stopped.contains(it.id)) {
                continue
            } else if stopped.contains(it.id) {
                tell("Stopped", "\(it.title ?? "The macro") was stopped at step \(it.step ?? 0), which may still finish", .ask)
            } else { tell("Stopped", MacroWords.gone(it), .rec) }
        }
        if board.rows.count != before { refresh() }
    }

    private func tell(_ eyebrow: String, _ line: String, _ tone: PillHead.Tone) {
        let head = MacroHeads.note(eyebrow, line, tone)
        note = head
        refresh()
        DispatchQueue.main.asyncAfter(deadline: .now() + 6) { [weak self] in
            guard let self, self.note == head else { return }
            self.note = nil
            self.refresh()
        }
    }

    @discardableResult private func order(_ order: [String: Any], _ it: MacroActivity) -> Bool {
        if MacroFiles.append(order, to: it.control) { return true }
        Platform.log("macro control file could not be written: \(it.control)")
        return false
    }

    /// Stop what is on the pill. The process reads the line by itself within a tenth of a second.
    /// If it has not said that it is stopping a second later it gets SIGTERM.
    func stop() {
        guard let it = board.front, !it.ended else { return }
        if it.stopping || stopped.contains(it.id) {
            // Told again, a run does not wait for the step in flight. A process that has gone quiet hears nothing either.
            guard Date().timeIntervalSince(stoppedAt) > 1 else { return }
            order(["do": "stop"], it)
            if Date().timeIntervalSince(heard[it.id] ?? .distantPast) > Self.deaf { signal(it, SIGKILL) }
            return
        }
        stopped.insert(it.id)
        stoppedAt = Date()
        order(["do": "stop"], it)
        DispatchQueue.main.asyncAfter(deadline: .now() + 1) { [weak self] in
            guard let self, let now = self.board.rows.first(where: { $0.id == it.id }), !now.stopping else { return }
            self.signal(it, SIGTERM)
        }
        guard it.recording else { return }
        expected.insert(it.id)
        var finishing = it
        finishing.phase = "finishing"
        board.take(finishing)
        refresh()
        askForSteps(it, limit: 60)
    }

    private func signal(_ it: MacroActivity, _ number: Int32) {
        if let born = born[it.id], LiveDomain.processStart(it.pid) == born { kill(it.pid, number) }
    }

    /// The steps of a recording that is ending or over. While it is still on the pill a failure says
    /// nothing: the steps are asked for once more when it is over, and that answer is the last.
    private func askForSteps(_ it: MacroActivity, limit: TimeInterval) {
        let over = !board.rows.contains { $0.id == it.id }
        command(["macro", "record", "stop", it.id, "--json"], limit: limit, as: MacroDraft.self) { [weak self] result in
            guard let self, self.expected.contains(it.id) else { return }
            switch result {
            case .success(let draft): self.review(draft, byPerson: self.stopped.contains(it.id))
            case .failure(let failure):
                guard over else { return }
                self.expected.remove(it.id)
                self.waiting = nil
                if it.stopping || self.stopped.contains(it.id) { self.tell("Not recorded", failure.text, .rec) } else { self.tell("Stopped", MacroWords.gone(it), .rec) }
            }
        }
    }

    /// The steps of a recording, or the agent's words for them.
    func took(_ draft: MacroDraft, id: String) {
        if model.review?.draft.id == id { model.review?.take(draft); refresh() } else if expected.contains(id) { review(draft, byPerson: stopped.contains(id)) }
    }

    private func review(_ draft: MacroDraft, byPerson person: Bool) {
        expected.remove(draft.id)
        board.drop(draft.id)
        waiting = nil
        guard !draft.steps.isEmpty else { tell("Interceptor Live", "Nothing was recorded, so nothing was saved", .quiet); return }
        model.review = MacroReview(draft)
        opened = .review
        byPerson = person
        refresh()
        // The steps can take a moment to come, and by then the person may be typing somewhere else.
        if person, Date().timeIntervalSince(stoppedAt) < Self.keyboardWait { pill?.takeKeyboard() }
    }

    /// How long after Stop the review may still take the keyboard by itself. After that a click does it.
    static let keyboardWait: TimeInterval = 1.5
    /// A process speaks every two seconds. After this long without a word it is taken for hung.
    static var deaf: TimeInterval = 10
    private var stoppedAt = Date.distantPast

    // MARK: opening and closing

    /// The first tray of a launch takes SwiftUI longer to make than the ones after it. Someone who
    /// has used macros gets it made ahead of the key.
    func warm() {
        guard host == nil, model.rows.isEmpty, readKept() else { return }
        let tray = MacroTrayHost(model)
        host = tray
        model.face = .macros
        _ = tray.height(for: MacroFace.macros.width)
        model.face = face
    }

    private func readKept() -> Bool {
        guard let kept = FileManager.default.contents(atPath: Self.kept), let rows = try? JSONDecoder().decode([MacroRow].self, from: kept) else { return false }
        model.rows = rows
        return true
    }

    func keyPressed() {
        switch MacroRules.press(face, keyboard: hasKeyboard) {
        case .open: openTray()
        case .close: close()
        case .stop: stop()
        case .takeKeyboard: byPerson = true; refresh(); pill?.takeKeyboard()
        }
    }

    private func openTray() {
        open(.macros)
        byPerson = true
        refresh()
        pill?.takeKeyboard()
    }

    /// Opened by a command: the person has asked for nothing here, so it has no keyboard until they click.
    func open(_ name: String, record: String?) -> String? {
        if [.recording, .running, .ask, .starting].contains(face) { return "a recording or a run is on the pill" }
        switch name {
        case "macros": open(.macros)
        case "record": open(.setup)
        case "proof":
            guard let record, !record.isEmpty else { return "macro open proof needs a record" }
            showProof(record, byPerson: false)
        default: return "macro open takes macros, record or proof"
        }
        return nil
    }

    /// Another caller saved the steps in the tray, or threw them away: nothing in the review would work any more.
    private var reviewIsOver: Bool {
        guard let id = model.review?.draft.id, !busy else { return false }
        return !FileManager.default.fileExists(atPath: MacroFiles.folder + "/drafts/\(id).json")
    }

    private func open(_ face: MacroFace) {
        if reviewIsOver { model.review = nil }
        board.putAwayEnded()
        note = nil
        byPerson = false
        model.problem = ""
        saved = MacroSettings.read(FileManager.default.contents(atPath: MacroFiles.folder + "/config.json"))
        model.setup = saved
        model.window = nil
        if model.rows.isEmpty { _ = readKept() }
        // Steps that were not saved or discarded come first: closing the tray does not lose them.
        opened = face == .macros && model.review != nil ? .review : face
        refresh()
        reload()
    }

    /// The last answer of `macro list`, so the tray draws before the CLI has started.
    nonisolated private static var kept: String { MacroFiles.folder + "/tray.json" }

    private func reload() {
        cli(["macro", "list", "--json"], 20) { [weak self] result in
            let rows = result.flatMap { data in (try? JSONDecoder().decode([MacroRow].self, from: data)).map { .success($0) } ?? .failure(MacroFailure("macro list answered with something else")) }
            if case .success(let data) = result, case .success = rows { FileManager.default.createFile(atPath: Self.kept, contents: data, attributes: [.posixPermissions: 0o600]) }
            DispatchQueue.main.async { MainActor.assumeIsolated {
                guard let self else { return }
                switch rows {
                case .success(let rows): self.model.rows = rows
                case .failure(let failure): self.model.problem = failure.text
                }
                self.refresh()
            } }
        }
        struct Space: Decodable, Sendable { var bytes: Double }
        command(["macro", "records", "--json"], as: Space.self) { [weak self] in if case .success(let space) = $0 { self?.model.bytes = space.bytes; self?.refresh() } }
    }

    func close() {
        if face == .setup { remember() }
        // On the offer itself the X means "Not now". In the tray it closes the tray, and an offer waits on.
        if face == .note, note == nil, let offer {
            if offer.head == MacroHeads.offer(offer.app) { Self.store.set((Self.store.stringArray(forKey: Self.declined) ?? []) + offer.app.ids, forKey: Self.declined) }
            self.offer = nil
        } else if let offer, !offer.head.tools.contains(MacroHeads.add), head?.line == offer.head.line { self.offer = nil }
        // Steps still being written come by themselves, and then without taking the keyboard.
        if waiting != nil { waiting = nil; stoppedAt = .distantPast }
        opened = .closed
        model.record = nil
        model.savedTo = nil
        putAway()
    }

    private func putAway() {
        board.putAwayEnded()
        note = nil
        refresh()
    }

    // MARK: what the person does

    private func typed(_ event: NSEvent) -> Bool {
        let modified = !event.modifierFlags.intersection([.command, .control, .option]).isEmpty
        switch MacroRules.typed(face, keyCode: event.keyCode, characters: event.characters ?? "", modified: modified, editing: pill?.editing ?? false,
                                macros: model.rows.count, plainQuestion: model.ask.map(MacroHeads.inRow) ?? false) {
        case .close:
            // A question is not answered by leaving it: the keyboard goes back and it goes on waiting.
            if face == .ask { byPerson = false; refresh() } else { close() }
        case .run(let index): act(.run(model.rows[index].name))
        case .record: act(.record)
        case .yes: if let ask = model.ask { act(.answer(ask.kind == "judge" ? "right" : "yes", to: ask.id)) }
        case .pass: return false
        }
        return true
    }

    private func tool(_ action: String) {
        switch action {
        case "macros": openTray()
        case "close": close()
        case "stop": stop()
        case "pause", "resume": if let it = board.front { order(["do": action], it) }
        case "discard":
            guard let it = board.front else { return }
            guard sure else {
                sure = true
                refresh()
                DispatchQueue.main.asyncAfter(deadline: .now() + 4) { [weak self] in self?.sure = false; self?.refresh() }
                return
            }
            stopped.insert(it.id)
            expected.remove(it.id)
            order(["do": "discard"], it)
        case "add": add()
        case "proof": if let id = board.front?.record { showProof(id, byPerson: true) }
        case "reveal": act(.reveal)
        default:
            let words = action.split(separator: "#", maxSplits: 1).map(String.init)
            if words.count == 2 { act(.answer(words[0], to: words[1])) }
        }
    }

    func act(_ action: MacroAction) {
        switch action {
        case .macros: openTray()
        case .setup: opened = .setup; refresh()
        case .close: close()
        case .resized: refresh()
        case .record: record()
        case .run(let name): run(name)
        case .steps(let name):
            command(["macro", "show", name, "--json"], as: MacroDetail.self) { [weak self] result in
                self?.took(result) { self?.model.detail = $0; self?.model.at = 0; self?.opened = .steps }
            }
        case .keep(let level):
            guard var detail = model.detail else { return }
            let before = detail
            detail.keep = level
            model.detail = detail
            command(["macro", "set", detail.name, "--keep", level, "--json"], as: Nothing.self) { [weak self] in
                if case .failure(let failure) = $0 { self?.model.detail = before; self?.model.problem = failure.text; self?.refresh() }
            }
        case .save(let andRun):
            pill?.readFields()
            guard let review = model.review, !busy else { return }
            struct Saved: Decodable, Sendable { var name: String }
            busy = true
            command(review.saveArguments, as: Saved.self) { [weak self] result in
                self?.busy = false
                self?.took(result) {
                    self?.model.review = nil
                    self?.opened = .macros
                    self?.reload()
                    if andRun { self?.run($0.name) }
                }
            }
        case .discardDraft:
            guard let review = model.review else { return }
            model.review = nil
            command(["macro", "record", "discard", review.draft.id, "--json"], as: Nothing.self) { [weak self] in
                if case .failure(let failure) = $0 { self?.tell("Not discarded", failure.text, .rec) }
            }
            close()
        case .answer(let answer, let question):
            guard let it = board.front, let ask = it.ask, ask.id == question else { return }
            var line: [String: Any] = ["do": "answer", "ask": ask.id, "answer": answer]
            if ask.kind == "inputs" { pill?.readFields(); line["values"] = model.values }
            guard order(line, it) else { return }
            // Answered: the next message can still carry the question.
            answered.insert(ask.id)
            var going = it
            going.ask = nil
            board.take(going)
            refresh()
        case .stop: stop()
        case .proof(let id): showProof(id, byPerson: true)
        case .export:
            guard let record = model.record, !busy else { return }
            struct Saved: Decodable, Sendable { var path: String }
            busy = true
            command(["macro", "export", record.id, "--json"], limit: 120, as: Saved.self) { [weak self] in
                self?.busy = false
                self?.took($0) { self?.model.savedTo = $0.path }
            }
        case .reveal: if let path = model.savedTo { NSWorkspace.shared.activateFileViewerSelecting([URL(fileURLWithPath: path)]) }
        }
    }

    /// Remember the choices for next time, then go on. Only the CLI writes the settings file.
    private func remember(failed: @escaping (String) -> Void = { _ in }, then: @escaping () -> Void = {}) {
        let wanted = model.setup
        guard wanted.useArguments != saved.useArguments else { return then() }
        command(wanted.useArguments, as: Nothing.self) { [weak self] in
            switch $0 {
            case .success: self?.saved = wanted; then()
            case .failure(let failure): Platform.log("macro setup not saved: \(failure.text)"); failed(failure.text)
            }
        }
    }

    /// One of the choices is whether an agent gets the page's text, and the recording reads it from the settings.
    /// So nothing is recorded with choices that could not be saved.
    private func record() {
        guard waiting == nil else { return }
        struct Started: Decodable, Sendable { var id: String }
        let head = MacroHeads.waiting("Starting", "Getting ready to record"), arguments = model.setup.recordArguments(window: model.window)
        waiting = head
        records += 1
        let mine = records
        refresh()
        remember(failed: { [weak self] in
            guard self?.waiting == head, self?.records == mine else { return }
            self?.waiting = nil
            self?.opened = .setup
            self?.model.problem = "Your choices could not be saved, so nothing was recorded: \($0)"
            self?.refresh()
        }) { [weak self] in
            // Closed meanwhile, or something else was started, also another recording: then this is not wanted any more.
            guard self?.waiting == head, self?.records == mine else { return }
            self?.start(arguments, head, back: .setup, as: Started.self) { [weak self] in self?.expected.insert($0.id) }
        }
    }

    private func run(_ name: String) {
        guard waiting == nil else { return }
        struct Started: Decodable, Sendable { var runId: String }
        let title = model.rows.first { $0.name == name }?.title ?? model.detail?.title ?? name
        start(["macro", "run", name, "--detach", "--json"], MacroHeads.waiting("Starting", title), back: .macros, as: Started.self) { _ in }
    }

    /// Start a process that will report itself. The keyboard goes back at once: what is typed next
    /// is for the app in front.
    private func start<T: Decodable & Sendable>(_ arguments: [String], _ head: PillHead, back: MacroFace, as type: T.Type, _ then: @escaping (T) -> Void) {
        opened = .closed
        byPerson = false
        waiting = head
        model.problem = ""
        refresh()
        command(arguments, limit: 30, as: type) { [weak self] result in
            guard let self else { return }
            switch result {
            case .success(let started):
                then(started)
                DispatchQueue.main.asyncAfter(deadline: .now() + 10) { if self.waiting == head { self.waiting = nil; self.tell("Not started", "Nothing was heard from it", .rec) } }
            case .failure(let failure):
                guard self.waiting == head else { return }
                self.waiting = nil
                self.opened = back
                self.model.problem = failure.text
                self.refresh()
            }
        }
    }

    private func showProof(_ id: String, byPerson person: Bool) {
        command(["macro", "record", "show", id, "--json"], as: MacroRecord.self) { [weak self] result in
            guard let self else { return }
            guard case .success(let record) = result else { if case .failure(let failure) = result { self.tell("No proof", failure.text, .rec) }; return }
            self.board.putAwayEnded()
            self.model.show(record)
            self.opened = .proof
            self.byPerson = person
            self.refresh()
            if person { self.pill?.takeKeyboard() }
            // The seal is checked, not only claimed.
            self.command(["macro", "verify", id, "--json"], limit: 60, as: MacroVerdict.self) { [weak self] in
                guard case .success(let verdict) = $0, self?.model.record?.id == record.id else { return }
                self?.model.verdict = verdict
                self?.refresh()
            }
        }
    }

    private struct Nothing: Decodable, Sendable { init(from decoder: Decoder) throws {} }

    private func took<T>(_ result: Result<T, MacroFailure>, _ then: (T) -> Void) {
        switch result {
        case .success(let value): model.problem = ""; then(value)
        case .failure(let failure): model.problem = failure.text
        }
        refresh()
    }

    private func command<T: Decodable & Sendable>(_ arguments: [String], limit: TimeInterval = 20, as type: T.Type, _ done: @escaping @MainActor (Result<T, MacroFailure>) -> Void) {
        cli(arguments, limit) { result in
            let value = result.flatMap { data in Result { try JSONDecoder().decode(type, from: data) }.mapError { _ in MacroFailure("interceptor \(arguments.prefix(3).joined(separator: " ")) answered with something else") } }
            DispatchQueue.main.async { MainActor.assumeIsolated { done(value) } }
        }
    }

    // MARK: the agent, with Live off

    private var lookedForAgents = Date.distantPast
    private func offerAgents(_ pill: LivePill) {
        if !agents.isEmpty { pill.set(harnesses: agents, selected: agent); return }
        // Every change of the pill comes through here. With no agent installed, one look a minute is enough.
        guard agent.isEmpty, Date().timeIntervalSince(lookedForAgents) > 60 else { return }
        lookedForAgents = Date()
        agent = "?"
        struct Row: Decodable, Sendable { var id, label: String; var installed: String?; var selected: Bool }
        command(["live", "harnesses", "--json"], as: [Row].self) { [weak self] in
            guard let self, case .success(let rows) = $0 else { self?.agent = ""; return }
            self.agents = rows.filter { $0.installed != nil }.map { ($0.id, $0.label) }
            self.agent = rows.first(where: \.selected)?.id ?? self.agents.first?.id ?? ""
            self.model.namer = ["claude", "codex"].contains(self.agent) ? self.agents.first { $0.id == self.agent }?.label : nil
            if !self.live.isOn, let pill = self.pill { pill.set(harnesses: self.agents, selected: self.agent) }
        }
    }

    private func choose(agent id: String) {
        let before = agent
        agent = id
        command(["live", "use", id, "--json"], as: Nothing.self) { [weak self] in
            if case .failure(let failure) = $0 { self?.agent = before; self?.model.problem = failure.text; self?.refresh() }
        }
    }

    // MARK: what the agent shown is missing

    private static let declined = "setupDeclined"
    private struct SetupApps: Decodable, Sendable { var apps: [SetupApp] }
    private struct Installed: Decodable, Sendable { var app: SetupApp }

    /// The dropdown shows this agent now.
    private func shows(_ agent: String) {
        if let offer, !offer.app.ids.contains(agent) { self.offer = nil; refresh() }
        if LivePill.current?.live == false { look(at: agent) }
    }

    /// Live's line has changed: an offer goes when there are words in it, and comes when there are none.
    private func liveSaid() {
        guard let up = LivePill.current, up.live else { return }
        if head != pill?.head { refresh() }
        if up.quiet { look(at: up.selected) }
    }

    private func look(at agent: String) {
        guard !agent.isEmpty, agent != "?", Self.store.stringArray(forKey: Self.declined)?.contains(agent) != true, lookedAt.insert(agent).inserted else { return }
        command(["setup", "status", "--json"], as: SetupApps.self) { [weak self] in
            guard let self, case .success(let all) = $0, let app = all.apps.first(where: { $0.ids.contains(agent) }), app.missing else { return }
            guard let shown = LivePill.current, shown.selected == agent, shown.live || self.pill != nil else { self.lookedAt.remove(agent); return }
            self.lookedAt.formUnion(app.ids)
            self.offer = (app, MacroHeads.offer(app))
            self.refresh()
        }
    }

    private func add() {
        guard let app = offer?.app, shownOffer?.tools.contains(MacroHeads.add) == true else { return }
        offer = (app, PillHead(eyebrow: app.label, line: "Adding…", tone: .info, pulse: true, tools: [.agents]))
        refresh()
        // Sent once. What is there afterwards says how it went, also when no answer came. When that cannot be read, an install
        // that went well has said itself what it found after it.
        command(["setup", "install", app.id, "--json"], limit: 30, as: Installed.self) { [weak self] installed in
            self?.command(["setup", "status", "--json"], as: SetupApps.self) { [weak self] result in
                guard let self else { return }
                // Another agent was picked meanwhile, and this is not about it. The one before is looked at again when it is back.
                guard let up = LivePill.current, app.ids.contains(up.selected) else { self.lookedAt.subtract(app.ids); return }
                let now = (try? result.get())?.apps.first { $0.id == app.id } ?? (try? installed.get())?.app
                self.offer = (app, MacroHeads.added(app, now: now, live: up.live))
                self.refresh()
            }
        }
    }

    // MARK: windows

    static func windows() -> [MacroWindow] {
        let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
        return MacroWindow.read(list, own: getpid()) { NSRunningApplication(processIdentifier: $0)?.bundleIdentifier }
    }

    static func front() -> [String: Any] {
        let windows = Self.windows(), main = CGMainDisplayID(), size = CGDisplayBounds(main)
        let rows = (try? JSONSerialization.jsonObject(with: JSONEncoder().encode(windows))) as? [[String: Any]] ?? []
        var reply: [String: Any] = ["windows": rows, "display": ["id": Int(main), "w": size.width, "h": size.height]]
        if let first = rows.first { reply["window"] = first }
        return reply
    }
}

/// The line round what will be shared or is being recorded. It is a window that no click ever
/// reaches, just under the pill.
@MainActor
final class MacroFrame {
    private final class Ring: NSView {
        var hole = NSRect.zero, recording = false, screen = false
        override func draw(_ dirtyRect: NSRect) {
            let edge = NSBezierPath(roundedRect: hole.insetBy(dx: 1, dy: 1), xRadius: 15, yRadius: 15)
            edge.lineWidth = 2
            if !recording {
                let rest = NSBezierPath(rect: bounds)
                rest.append(NSBezierPath(roundedRect: hole, xRadius: 15, yRadius: 15))
                rest.windingRule = .evenOdd
                NSColor.black.withAlphaComponent(0.4).setFill()
                rest.fill()
                // The glow inside the edge.
                NSGraphicsContext.saveGraphicsState()
                NSBezierPath(roundedRect: hole, xRadius: 15, yRadius: 15).addClip()
                let glow = NSShadow()
                glow.shadowColor = LiveTheme.blue.withAlphaComponent(0.6)
                glow.shadowBlurRadius = 34
                glow.set()
                LiveTheme.blue.withAlphaComponent(0.6).setStroke()
                edge.stroke()
                NSGraphicsContext.restoreGraphicsState()
            }
            (recording ? LiveTheme.color(0xff3b30) : LiveTheme.info).setStroke()
            edge.stroke()
        }
    }

    private var window: NSWindow?
    private var shown: (NSRect, Bool)?

    func hide() { window?.orderOut(nil); shown = nil }

    /// Nil: the whole main screen.
    func show(_ target: MacroWindow?, recording: Bool) {
        guard LivePill.onScreen, let main = NSScreen.screens.first else { return }
        var box = main.visibleFrame.insetBy(dx: 5, dy: 5)
        if let b = target?.bounds { box = NSRect(x: b.x - 4, y: main.frame.maxY - b.y - b.h - 4, width: b.w + 8, height: b.h + 8) }
        // While choosing, the rest of that screen is dimmed. While recording there is only the line.
        let screen = recording ? box : (NSScreen.screens.first { $0.frame.contains(NSPoint(x: box.midX, y: box.midY)) } ?? main).frame
        if let shown, shown == (box, recording) { return }
        shown = (box, recording)
        let up = window ?? make()
        window = up
        let ring = up.contentView as? Ring
        ring?.hole = NSRect(x: box.minX - screen.minX, y: box.minY - screen.minY, width: box.width, height: box.height)
        ring?.recording = recording
        up.setFrame(screen, display: false)
        ring?.needsDisplay = true
        up.orderFrontRegardless()
    }

    private func make() -> NSWindow {
        let it = NSWindow(contentRect: .zero, styleMask: [.borderless], backing: .buffered, defer: false)
        it.isOpaque = false
        it.backgroundColor = .clear
        it.hasShadow = false
        it.ignoresMouseEvents = true
        it.isReleasedWhenClosed = false
        it.level = NSWindow.Level(rawValue: NSWindow.Level.statusBar.rawValue - 1)
        it.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .ignoresCycle]
        it.setAccessibilityElement(false)
        it.contentView = Ring()
        return it
    }
}
