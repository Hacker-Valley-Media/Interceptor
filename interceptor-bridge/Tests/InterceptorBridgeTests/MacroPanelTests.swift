// The pill and the tray working together, with a stand-in for the CLI, a folder of its own, and
// nothing on the screen.

import XCTest
@testable import interceptor_bridge

@MainActor
final class MacroPanelTests: XCTestCase {
    private final class Commands: @unchecked Sendable {
        private let lock = NSLock()
        private var said: [[String]] = []
        var answers: [String: String] = [:]
        func take(_ arguments: [String]) -> Result<Data, MacroFailure> {
            lock.withLock { said.append(arguments) }
            let answer = answers.filter { arguments.joined(separator: " ").hasPrefix($0.key) }.max { $0.key.count < $1.key.count }?.value
            return answer.map { $0.hasPrefix("!") ? .failure(MacroFailure(String($0.dropFirst()))) : .success(Data($0.utf8)) } ?? .failure(MacroFailure("no answer for \(arguments)"))
        }
        func count(_ start: String) -> Int { lock.withLock { said.filter { $0.joined(separator: " ").hasPrefix(start) }.count } }
    }

    private var folder = ""
    private var commands = Commands()
    private var live = LiveDomain(speak: SpeakDomain())
    private var panel: MacroPanel!

    override func setUp() async throws {
        folder = FileManager.default.temporaryDirectory.appendingPathComponent("macro-\(UUID().uuidString)").path
        for name in ["active", "drafts"] { try FileManager.default.createDirectory(atPath: folder + "/" + name, withIntermediateDirectories: true) }
        try "{}".write(toFile: folder + "/drafts/r1.json", atomically: true, encoding: .utf8)
        setenv("INTERCEPTOR_DATA_DIR", folder, 1)
        LivePill.onScreen = false
        LivePill.pointer = { NSPoint(x: -90_000, y: -90_000) }
        commands = Commands()
        commands.answers = ["macro list": #"[{"name":"expenses","title":"File weekly expenses","steps":5}]"#, "macro records": #"{"bytes":0,"records":[]}"#, "macro use": "{}",
                            "live harnesses": "[]", "macro run": #"{"runId":"u1"}"#, "macro record start": #"{"id":"r1"}"#, "macro set": "{}", "macro record discard": "{}",
                            "macro record stop": #"{"id":"r1","title":"File an expense","name":"file-an-expense","by":"rules","steps":[{"n":1,"label":"Choose Meals"}]}"#]
        live = LiveDomain(speak: SpeakDomain())
        let run = commands
        panel = MacroPanel(live: live) { arguments, _, done in done(run.take(arguments)) }
    }

    override func tearDown() async throws {
        panel = nil
        LivePill.onMake = nil
        LivePill.onScreen = true
        LivePill.pointer = { NSEvent.mouseLocation }
        MacroPanel.resultStays = 60
        unsetenv("INTERCEPTOR_DATA_DIR")
        try? FileManager.default.removeItem(atPath: folder)
    }

    private func settle(_ seconds: Double = 0.1) { RunLoop.main.run(until: Date().addingTimeInterval(seconds)) }
    private var control: String { folder + "/active/x.control" }
    private var orders: [String] { ((try? String(contentsOfFile: control, encoding: .utf8)) ?? "").split(separator: "\n").map(String.init) }

    private func over(_ id: String) { try? FileManager.default.removeItem(atPath: folder + "/active/\(id).json") }

    /// As the real process does: its state file is there while it goes on, and gone after its last word.
    @discardableResult private func says(_ kind: String, _ phase: String, id: String = "u1", pid: Int32 = getpid(), _ more: [String: Any] = [:]) throws -> Bool {
        try "{\"pid\":\(pid)}".write(toFile: folder + "/active/\(id).json", atomically: true, encoding: .utf8)
        return panel.show(try MacroActivity.read(["id": id, "kind": kind, "pid": Int(pid), "control": control, "phase": phase, "line": "Choose Meals", "title": "File weekly expenses", "step": 3, "total": 5].merging(more) { $1 }).get())
    }

    func testACommandOpensTheTrayWithoutTheKeyboardAndARunTakesItAway() throws {
        XCTAssertNil(panel.open("macros", record: nil))
        settle()
        XCTAssertEqual(panel.face, .macros)
        XCTAssertEqual(LivePill.current?.mayHaveKeyboard, false)
        panel.keyPressed()
        XCTAssertEqual(LivePill.current?.mayHaveKeyboard, true, "the person pressed the key")
        for phase in ["running", "paused", "done"] {
            try says("run", phase)
            XCTAssertEqual(LivePill.current?.mayHaveKeyboard, false, phase)
        }
        XCTAssertEqual(panel.face, .ended)
        XCTAssertNil(panel.open("macros", record: nil), "a result makes way")
        try says("recording", "recording", id: "r1")
        XCTAssertNotNil(panel.open("macros", record: nil), "a recording does not")
        XCTAssertEqual(panel.face, .recording)
    }

    func testWithNoAgentInstalledTheTrayDoesNotLookForOneAtEveryChange() throws {
        panel.keyPressed()
        for step in 1...5 { settle(0.05); try says("run", "running", ["step": step]) }
        settle()
        XCTAssertEqual(commands.count("live harnesses"), 1)
    }

    func testAQuestionGetsTheKeyboardFromTheKeyAndTheNextOneHasToAskAgain() throws {
        func ask(_ id: String) -> [String: Any] { ["ask": ["id": id, "kind": "step", "line": "Ready to submit?", "yes": "Submit"]] }
        XCTAssertTrue(try says("run", "running", ask("q1")))
        XCTAssertEqual(panel.face, .ask)
        XCTAssertEqual(LivePill.current?.mayHaveKeyboard, false)
        panel.keyPressed()
        XCTAssertEqual(LivePill.current?.mayHaveKeyboard, true)
        XCTAssertEqual(orders, [], "the key answers nothing")
        panel.act(.answer("yes", to: "q0"))
        XCTAssertEqual(orders, [], "a button of the question before it")
        panel.act(.answer("yes", to: "q1"))
        XCTAssertEqual(orders, [#"{"answer":"yes","ask":"q1","do":"answer"}"#])
        XCTAssertEqual(LivePill.current?.mayHaveKeyboard, false)
        try says("run", "running", ask("q1"))
        XCTAssertEqual(panel.face, .running, "answered already; the message was on its way")
        try says("run", "running", ask("q2"))
        XCTAssertEqual(panel.face, .ask)
        XCTAssertEqual(LivePill.current?.mayHaveKeyboard, false)
    }

    func testAQuestionThatCannotBeShownGoesToTheTerminal() throws {
        try says("recording", "recording", id: "r1")
        XCTAssertFalse(try says("run", "running", ["ask": ["id": "q1", "kind": "step", "line": "Ready?", "yes": "Submit"]]), "nothing replaces a recording")
        XCTAssertTrue(try says("recording", "recording", id: "r1"))
    }

    func testThePillStaysForARunWhenLiveEndsAndForLiveWhenTheRunIsPutAway() throws {
        let pill = live.makePill()
        pill.live = true
        try says("run", "running")
        XCTAssertTrue(live.makePill() === pill, "one pill")
        pill.close()
        XCTAssertNotNil(pill.head)
        XCTAssertTrue(LivePill.current === pill)
        pill.live = true
        try says("run", "done")
        panel.close()
        XCTAssertNil(pill.head)
        XCTAssertEqual(panel.face, .closed)
        XCTAssertTrue(pill.live, "it is Live's again, at rest")
    }

    func testAResultNobodyClosesLeavesByItself() throws {
        XCTAssertEqual(MacroPanel.resultStays, 60)
        MacroPanel.resultStays = 0.4
        for phase in ["done", "finished", "stopped", "failed"] {
            let id = "end-\(phase)"
            try says("run", "running", id: id)
            try says("run", phase, id: id)
            settle(0.2)
            XCTAssertEqual(panel.face, .ended, phase)
            settle(0.4)
            XCTAssertEqual(panel.face, .closed, phase)
            XCTAssertNil(LivePill.current?.head, phase)
            // Its process may say it once more.
            try says("run", phase, id: id)
            XCTAssertEqual(panel.face, .closed, phase)
        }
    }

    func testAResultDoesNotLeaveFromUnderThePointer() throws {
        MacroPanel.resultStays = 0.3
        try says("run", "done")
        let frame = try XCTUnwrap(LivePill.current?.content?.window?.frame)
        LivePill.pointer = { NSPoint(x: frame.midX, y: frame.midY) }
        settle(0.8)
        XCTAssertEqual(panel.face, .ended)
        LivePill.pointer = { NSPoint(x: frame.maxX + 40, y: frame.midY) }
        settle(0.5)
        XCTAssertEqual(panel.face, .closed)
    }

    func testWithLiveOnAResultGivesTheRowBackToLive() throws {
        MacroPanel.resultStays = 0.3
        let pill = live.makePill()
        pill.live = true
        try says("run", "done")
        XCTAssertNotNil(pill.head)
        settle(0.5)
        XCTAssertNil(pill.head)
        XCTAssertTrue(pill.live)
        XCTAssertTrue(LivePill.current === pill)
        pill.live = false
    }

    func testWhatAResultLeavesBehindStays() throws {
        MacroPanel.resultStays = 0.3
        commands.answers["macro record show"] = #"{"id":"4f9c2a71","title":"File weekly expenses","start":"2026-12-22T21:29:19-06:00","level":"steps","result":"done","confirmed":true,"steps":[]}"#
        // The proof the person opened from it.
        try says("run", "done", ["record": "4f9c2a71"])
        LivePill.current?.onTool?("proof")
        settle(0.6)
        XCTAssertEqual(panel.face, .proof)
        panel.close()
        // A run that asks whether it worked is not over.
        try says("run", "running", id: "u2", ["ask": ["id": "q9", "kind": "judge", "line": "Did that do what you wanted?", "yes": "Yes, it worked"]])
        settle(0.6)
        XCTAssertEqual(panel.face, .ask)
        // A run that began after another ended, and a result newer than the one whose time is up.
        try says("run", "done", id: "u2")
        try says("run", "running", id: "u3")
        settle(0.5)
        XCTAssertEqual(panel.face, .running)
        try says("run", "done", id: "u3")
        settle(0.1)
        XCTAssertEqual(panel.face, .ended)
    }

    func testTalkingToTheAgentPutsAResultAwayAndNothingElse() throws {
        try says("run", "running")
        LivePill.current?.set(state: "listening", text: "")
        XCTAssertEqual(panel.face, .running)
        try says("run", "done")
        LivePill.current?.set(state: "listening", text: "")
        XCTAssertEqual(panel.face, .closed)
    }

    func testStopIsALineAndASignalOnlyForAProcessThatDoesNotHearIt() throws {
        func child() throws -> Process { let p = Process(); p.executableURL = URL(fileURLWithPath: "/bin/sleep"); p.arguments = ["30"]; try p.run(); return p }
        let deaf = try child(), hears = try child()
        defer { deaf.terminate(); hears.terminate() }
        try says("run", "running", id: "a", pid: hears.processIdentifier)
        panel.stop()
        try says("run", "stopping", id: "a", pid: hears.processIdentifier)
        settle(1.3)
        XCTAssertTrue(hears.isRunning, "it said it is stopping: the step in flight is not cut off")
        try says("run", "stopped", id: "a", pid: hears.processIdentifier)
        try says("run", "running", id: "b", pid: deaf.processIdentifier)
        panel.stop()
        XCTAssertEqual(orders, [#"{"do":"stop"}"#, #"{"do":"stop"}"#])
        settle(1.3)
        XCTAssertFalse(deaf.isRunning)
        XCTAssertEqual(deaf.terminationReason, .uncaughtSignal)
    }

    func testAProcessThatIsGoneIsSaidAndThenThePillGoes() throws {
        let gone = Process()
        gone.executableURL = URL(fileURLWithPath: "/bin/sleep"); gone.arguments = ["30"]
        try gone.run()
        try says("recording", "recording", id: "r9", pid: gone.processIdentifier)
        gone.terminate(); gone.waitUntilExit()
        settle(1.4)
        XCTAssertEqual(panel.face, .note)
        XCTAssertEqual(LivePill.current?.head?.line, "The recording ended by itself and is not complete")
        settle(6.2)
        XCTAssertEqual(panel.face, .closed)
    }

    func testAStoppedRecordingBecomesAReviewThatClosingDoesNotLose() throws {
        try says("recording", "recording", id: "r1")
        panel.keyPressed()
        XCTAssertEqual(orders, [#"{"do":"stop"}"#])
        settle()
        XCTAssertEqual(panel.face, .review)
        XCTAssertEqual(LivePill.current?.mayHaveKeyboard, true, "the person stopped it")
        panel.model.review?.title = "My expenses"
        panel.close()
        XCTAssertEqual(panel.face, .closed)
        panel.keyPressed()
        XCTAssertEqual(panel.face, .review)
        XCTAssertEqual(panel.model.review?.title, "My expenses")
        // The agent's words come in while it is open.
        panel.took(MacroDraft(id: "r1", title: "File it", name: "file-it", by: "Claude Code", doneWhen: "Sent", steps: [MacroStep(n: 1, label: "Choose the Meals category")]), id: "r1")
        XCTAssertEqual(panel.model.review?.title, "My expenses")
        XCTAssertEqual(panel.model.review?.doneWhen, "Sent")
        commands.answers["macro save"] = "!a macro named my-expenses is already saved"
        panel.act(.save(andRun: false))
        settle()
        XCTAssertEqual(panel.face, .review)
        XCTAssertEqual(panel.model.problem, "a macro named my-expenses is already saved")
        commands.answers["macro save"] = #"{"name":"my-expenses"}"#
        panel.act(.save(andRun: true))
        settle()
        XCTAssertNil(panel.model.review)
        XCTAssertEqual(commands.count("macro run my-expenses --detach"), 1)
    }

    private func child(_ script: String = "sleep 30") throws -> Process {
        let p = Process()
        p.executableURL = URL(fileURLWithPath: "/bin/sh"); p.arguments = ["-c", script]
        try p.run()
        return p
    }

    private func recordFromTheTray(pid: Int32 = getpid()) throws {
        _ = panel.open("record", record: nil)
        panel.act(.record)
        settle()
        try says("recording", "recording", id: "r1", pid: pid)
        XCTAssertEqual(panel.face, .recording)
    }

    func testARecordingStartedInTheTrayShowsItsStepsWhoeverEndsIt() throws {
        // A command stopped it, or it ended by itself. Its process can go on for a minute, asking the agent for better words.
        try recordFromTheTray()
        try says("recording", "finishing", id: "r1")
        over("r1")
        settle(1.4)
        XCTAssertEqual(panel.face, .review)
        XCTAssertEqual(LivePill.current?.mayHaveKeyboard, false, "the person pressed nothing just now")
        XCTAssertEqual(commands.count("macro record stop r1 --json"), 1, "its own steps, not the newest")
        // Its last word comes late: the steps stay.
        try says("recording", "finishing", id: "r1")
        XCTAssertEqual(panel.face, .review)
    }

    func testARecordingThatLeftNoStepsIsSaidAndThenTheKeyWorks() throws {
        commands.answers["macro record stop"] = "!there is no recording r1"
        for (phase, line) in [("finishing", "there is no recording r1"), ("recording", "The recording ended by itself and is not complete")] {
            let process = try child()
            try recordFromTheTray(pid: process.processIdentifier)
            try says("recording", phase, id: "r1", pid: process.processIdentifier)
            process.terminate(); process.waitUntilExit()
            settle(1.4)
            XCTAssertEqual(panel.face, .note)
            XCTAssertEqual(LivePill.current?.head?.line, line)
            panel.keyPressed()
            XCTAssertEqual(panel.face, .macros)
        }
    }

    func testARecordingFromTheTrayThatACommandThrowsAwayIsSaidAndThenTheKeyWorks() throws {
        try recordFromTheTray()
        try says("recording", "finishing", id: "r1")
        try says("recording", "failed", id: "r1", ["line": "The recording was thrown away"])
        over("r1")
        settle(1.4)
        XCTAssertEqual(panel.face, .ended)
        XCTAssertEqual(LivePill.current?.head?.line, "The recording was thrown away")
        XCTAssertEqual(commands.count("macro record stop"), 0)
        panel.keyPressed()
        XCTAssertEqual(panel.face, .macros)
    }

    func testWhatListensForAKilledRecordingOrRunIsEndedAtOnce() throws {
        for (kind, phase, command) in [("recording", "recording", "macro record stop k1 --json"), ("recording", "finishing", "macro record stop k1 --json"), ("run", "running", "macro status --json")] {
            let process = try child(), before = commands.count(command)
            try says(kind, phase, id: "k1", pid: process.processIdentifier)
            process.terminate(); process.waitUntilExit()
            settle(1.4)
            XCTAssertEqual(commands.count(command), before + 1, "\(kind) \(phase)")
            XCTAssertNotEqual(panel.face, .review, "nobody here asked for its steps")
        }
    }

    func testACommandThatEndsItsOwnRecordingOpensNothing() throws {
        try says("recording", "recording", id: "r1")
        try says("recording", "finishing", id: "r1")
        over("r1")
        settle(1.4)
        XCTAssertEqual(panel.face, .closed)
        XCTAssertEqual(commands.count("macro record stop"), 0)
    }

    func testStopInTheTrayStillGetsTheStepsWhenItsCommandFailsOrNeverAnswers() throws {
        for answered in [true, false] {
            let run = commands
            let asked = AtomicFlag()
            panel = MacroPanel(live: live) { arguments, _, done in
                if arguments.starts(with: ["macro", "record", "stop"]), asked.set() { if answered { done(.failure(MacroFailure("could not run interceptor"))) }; return }
                done(run.take(arguments))
            }
            try recordFromTheTray()
            panel.stop()
            settle()
            XCTAssertEqual(panel.face, .recording, "it is still ending")
            over("r1")
            settle(1.4)
            XCTAssertEqual(panel.face, .review)
        }
    }

    func testTheKeyLeavesStepsThatNeverComeAndTheyOpenIfTheyDo() throws {
        final class Late: @unchecked Sendable { var done: (@Sendable (Result<Data, MacroFailure>) -> Void)? }
        let run = commands, late = Late()
        panel = MacroPanel(live: live) { arguments, _, done in
            if arguments.starts(with: ["macro", "record", "stop"]) { late.done = done } else { done(run.take(arguments)) }
        }
        try recordFromTheTray()
        try says("recording", "finishing", id: "r1")
        over("r1")
        settle(1.4)
        XCTAssertEqual(panel.face, .starting)
        panel.keyPressed()
        XCTAssertEqual(panel.face, .closed)
        panel.keyPressed()
        XCTAssertEqual(panel.face, .macros)
        late.done?(run.take(["macro", "record", "stop", "r1"]))
        settle()
        XCTAssertEqual(panel.face, .review)
        XCTAssertEqual(LivePill.current?.mayHaveKeyboard, false)
    }

    func testAReviewWhoseStepsAreGoneGoesToo() throws {
        for open in [true, false] {
            try "{}".write(toFile: folder + "/drafts/r1.json", atomically: true, encoding: .utf8)
            try says("recording", "recording", id: "r1")
            panel = MacroPanel(live: live) { [commands] arguments, _, done in done(commands.take(arguments)) }
            try recordFromTheTray()
            panel.stop()
            settle()
            XCTAssertEqual(panel.face, .review)
            if !open { panel.close() }
            try FileManager.default.removeItem(atPath: folder + "/drafts/r1.json")
            if open {
                settle(1.4)
                XCTAssertEqual(panel.face, .note)
                XCTAssertEqual(LivePill.current?.head?.line, "These steps were saved or thrown away by a command")
            }
            panel.keyPressed()
            XCTAssertEqual(panel.face, .macros)
        }
    }

    func testARunFromTheTrayThatACommandStopsOrThatDiesLeavesThePill() throws {
        for ask in [[:], ["ask": ["id": "q1", "kind": "inputs", "line": "How much?", "yes": "Run", "fields": [["id": "amount", "label": "Amount", "value": "18.40"]]]]] as [[String: Any]] {
            for dies in [false, true] {
                let process = try child(), id = UUID().uuidString
                panel.act(.run("expenses"))
                settle()
                XCTAssertEqual(panel.face, .starting)
                try says("run", "running", id: id, pid: process.processIdentifier, ask)
                if !ask.isEmpty { panel.keyPressed(); XCTAssertEqual(LivePill.current?.mayHaveKeyboard, true) }
                process.terminate(); process.waitUntilExit()
                if dies { settle(1.4) } else { try says("run", "stopped", id: id); over(id) }
                XCTAssertEqual(panel.face, dies ? .note : .ended)
                // Its step is a process of its own, which goes on.
                if dies { XCTAssertEqual(LivePill.current?.head?.line, "File weekly expenses ended by itself at step 3, which may still finish") }
                XCTAssertEqual(LivePill.current?.mayHaveKeyboard, false)
                panel.keyPressed()
                settle()
                XCTAssertEqual(panel.face, .macros)
                panel.close()
            }
        }
    }

    func testTheKeySaysStopAgainAndEndsAProcessThatHangs() throws {
        let hangs = try child("trap '' TERM; while :; do sleep 1; done")
        defer { kill(hangs.processIdentifier, SIGKILL) }
        try says("run", "running", pid: hangs.processIdentifier)
        panel.keyPressed()
        try says("run", "stopping", pid: hangs.processIdentifier)
        panel.keyPressed()
        XCTAssertEqual(orders.count, 1, "two presses in a row are one")
        settle(1.1)
        panel.keyPressed()
        XCTAssertEqual(orders, [#"{"do":"stop"}"#, #"{"do":"stop"}"#], "the step in flight ends too")
        settle(1.2)
        XCTAssertTrue(hangs.isRunning, "it spoke a moment ago")
        MacroPanel.deaf = 0.5
        defer { MacroPanel.deaf = 10 }
        panel.keyPressed()
        settle(1.4)
        XCTAssertFalse(hangs.isRunning)
        XCTAssertEqual(panel.face, .note)
    }

    func testAnotherAgentsDraftDoesNotOpenAReview() {
        panel.took(MacroDraft(id: "zz", title: "T", name: "t", steps: [MacroStep(n: 1, label: "x")]), id: "zz")
        XCTAssertEqual(panel.face, .closed)
        XCTAssertNil(LivePill.current?.head)
    }

    func testAStartThatFailsComesBackWithTheReasonAndOnePressStartsOnlyOnce() {
        commands.answers["macro record start"] = "!the front window is Notes, which is not a connected browser"
        _ = panel.open("record", record: nil)
        panel.act(.record)
        panel.act(.record)
        XCTAssertEqual(panel.face, .starting)
        XCTAssertEqual(LivePill.current?.mayHaveKeyboard, false, "what is typed next is for the app in front")
        settle()
        XCTAssertEqual(commands.count("macro record start"), 1)
        XCTAssertEqual(panel.face, .setup)
        XCTAssertEqual(panel.model.problem, "the front window is Notes, which is not a connected browser")
    }

    func testNothingIsRecordedWithChoicesThatCouldNotBeSaved() {
        _ = panel.open("record", record: nil)
        settle()
        panel.model.setup.describe.toggle()
        commands.answers["macro use"] = "!the disk is full"
        panel.act(.record)
        settle()
        XCTAssertEqual(commands.count("macro record start"), 0)
        XCTAssertEqual(panel.face, .setup)
        XCTAssertEqual(panel.model.problem, "Your choices could not be saved, so nothing was recorded: the disk is full")
        commands.answers["macro use"] = "{}"
        panel.act(.record)
        XCTAssertEqual(panel.face, .starting)
        panel.close()
        settle()
        XCTAssertEqual(commands.count("macro record start"), 0, "closed before it began")
        _ = panel.open("record", record: nil)
        panel.model.setup.describe.toggle()
        panel.act(.record)
        settle()
        XCTAssertEqual(commands.count("macro record start"), 1)
    }

    func testChoicesAreRememberedOnlyWhenTheyChanged() {
        _ = panel.open("record", record: nil)
        panel.close()
        XCTAssertEqual(commands.count("macro use"), 0)
        _ = panel.open("record", record: nil)
        panel.model.setup.mic = true
        panel.close()
        XCTAssertEqual(commands.count("macro use --source tab --mic --no-network"), 1)
    }

    func testRecordRemembersAChangedSetupItself() {
        // The start of a recording saves nothing, so a setup changed and used at once is saved here.
        _ = panel.open("record", record: nil)
        panel.model.setup.source = "screen"
        panel.act(.record)
        settle()
        XCTAssertEqual(commands.count("macro use --source screen"), 1)
        XCTAssertEqual(commands.count("macro record start --screen --any-tab"), 1)
    }

    func testWithNoMacrosTheTrayOpensOnRecording() {
        commands.answers["macro list"] = "[]"
        panel.keyPressed()
        settle()
        XCTAssertEqual(panel.face, .setup)
    }

    func testTheTrayDrawsFromTheLastAnswerBeforeTheCLIReplies() {
        _ = panel.open("macros", record: nil)
        settle()
        let slow = MacroPanel(live: live) { _, _, _ in }
        XCTAssertNil(slow.open("macros", record: nil))
        XCTAssertEqual(slow.model.rows.map(\.name), ["expenses"])
        XCTAssertEqual(slow.face, .macros)
        XCTAssertEqual(try? FileManager.default.attributesOfItem(atPath: folder + "/tray.json")[.posixPermissions] as? Int, 0o600)
    }
}
