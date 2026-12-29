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

    private var folder = "", store = ""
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
        store = "macro-\(UUID().uuidString)"
        MacroPanel.store = UserDefaults(suiteName: store)!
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
        MacroPanel.store.removePersistentDomain(forName: store)
        MacroPanel.store = .standard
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

    func testAFinishingRecordingHasAStopThatEndsItOnlyWhenItHasGoneQuiet() throws {
        let hangs = try child("trap '' TERM; while :; do sleep 1; done")
        defer { kill(hangs.processIdentifier, SIGKILL) }
        // So long that a busy machine does not reach it between two lines.
        MacroPanel.deaf = 600
        defer { MacroPanel.deaf = 10 }
        try says("recording", "recording", id: "r1", pid: hangs.processIdentifier)
        commands.answers["macro record stop"] = "!no answer"
        panel.stop()
        let finishing = try MacroActivity.read(["id": "r1", "kind": "recording", "pid": 2, "control": "", "phase": "finishing", "line": ""]).get()
        XCTAssertEqual(MacroHeads.recording(finishing, now: 0, sure: false).tools, [.text("Stop", icon: "stop", action: "stop", style: .plain)])
        settle(1.1)
        panel.stop()
        settle(0.3)
        XCTAssertTrue(hangs.isRunning, "it spoke a moment ago")
        MacroPanel.deaf = 0.5
        settle(0.8)
        panel.stop()
        settle(1.4)
        XCTAssertFalse(hangs.isRunning)
    }

    func testAPillThatIsMovedWhileItGrowsEndsAtItsFullSizeWhereItWasPut() throws {
        try XCTSkipIf(NSWorkspace.shared.accessibilityDisplayShouldReduceMotion, "nothing grows then")
        let pill = LivePill(onPick: { _ in }, onClose: {}, onVoice: { _ in }), window = try XCTUnwrap(pill.content?.window)
        // It has to be up to grow. Nobody sees it, and it takes no clicks.
        window.alphaValue = 0
        window.ignoresMouseEvents = true
        window.orderFrontRegardless()
        defer { window.orderOut(nil) }
        pill.carry(MacroHeads.macros(), tray: NSView(), width: 580, height: 200)
        settle(0.08)
        let between = window.frame
        XCTAssertLessThan(between.height, 250)
        window.setFrameOrigin(NSPoint(x: between.minX + 30, y: between.minY - 40))
        for wait in [0.0, 0.5] {
            settle(wait)
            XCTAssertEqual(window.frame.size, NSSize(width: 580, height: 250))
            XCTAssertEqual(window.frame.maxY, between.maxY - 40, accuracy: 1)
            XCTAssertEqual(window.frame.midX, between.midX + 30, accuracy: 1)
        }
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

    func testRecordClosedAndPressedAgainWhileTheChoicesAreBeingSavedStartsOnce() {
        _ = panel.open("record", record: nil)
        settle()
        panel.model.setup.describe.toggle()
        panel.act(.record)
        panel.close()
        _ = panel.open("record", record: nil)
        panel.act(.record)
        XCTAssertEqual(panel.face, .starting)
        settle()
        XCTAssertEqual(commands.count("macro record start"), 1)
    }

    private func fields(_ view: NSView?) -> [NSTextField] {
        guard let view else { return [] }
        return ((view as? NSTextField).map { $0.isEditable ? [$0] : [] } ?? []) + view.subviews.flatMap { fields($0) }
    }

    func testAValueThatAnAccessibilityToolSetIsTheOneThatRuns() throws {
        for count in [1, 3, 120] {
            let id = "u\(count)", asked = (1...count).map { ["id": "f\($0)", "label": "Field \($0)", "value": "old \($0)"] }
            try says("run", "running", id: id, ["ask": ["id": "q\(count)", "kind": "inputs", "line": "How much?", "yes": "Run", "fields": asked]])
            // The first panel of a run takes its time.
            var shown: [NSTextField] = []
            for _ in 0..<50 where shown.count != count { settle(0.1); LivePill.current?.content?.layoutSubtreeIfNeeded(); shown = fields(LivePill.current?.content) }
            XCTAssertEqual(shown.count, count)
            let last = try XCTUnwrap(shown.first { $0.stringValue == "old \(count)" })
            last.cell?.setAccessibilityValue("set by a tool")
            XCTAssertEqual(last.stringValue, "set by a tool")
            XCTAssertEqual(panel.model.values["f\(count)"], "old \(count)", "SwiftUI has not heard of it")
            let before = orders.count
            panel.act(.answer("yes", to: "q\(count)"))
            let sent = try XCTUnwrap(orders.dropFirst(before).first)
            let values = try XCTUnwrap((JSONSerialization.jsonObject(with: Data(sent.utf8)) as? [String: Any])?["values"] as? [String: String])
            XCTAssertEqual(values["f\(count)"], "set by a tool")
            if count > 1 { XCTAssertEqual(values["f1"], "old 1", "the others stay as they are") }
            XCTAssertEqual(values.count, count)
            over(id)
            try says("run", "done", id: id)
            settle(0.2)
        }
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

    // MARK: what the agent shown is missing

    private func setup(_ id: String, _ ids: [String], _ label: String, mcp: String, skills: String) -> String {
        let missing = mcp == "missing" || skills == "missing"
        return #"{"apps":[{"id":"\#(id)","ids":["\#(ids.joined(separator: "\",\""))"],"label":"\#(label)","missing":\#(missing),"mcp":{"state":"\#(mcp)"},"skills":{"state":"\#(skills)","there":0,"total":5,"yours":[]}}]}"#
    }
    private var words: [String] { [LivePill.current?.head?.eyebrow ?? "", LivePill.current?.head?.line ?? ""] }
    private var offersAdd: Bool { LivePill.current?.head?.tools.contains(MacroHeads.add) == true }

    /// Live is on, with these agents in the dropdown.
    private func liveIsOn(_ selected: String) -> LivePill {
        // Only the pill knows here that Live is on, so the panel asks for the agents as with Live off. An empty list would clear the dropdown.
        commands.answers["live harnesses"] = "!not asked with Live on"
        let pill = LivePill(onPick: { _ in }, onClose: {}, onVoice: { _ in }) // not one that a test before this left behind
        pill.show()
        pill.set(harnesses: [("claude", "Claude Code"), ("codex", "Codex"), ("grok", "Grok")], selected: selected)
        pill.set(state: "idle", text: "")
        settle()
        return pill
    }

    /// Another agent in the dropdown, and it is up.
    private func pick(_ agent: String, _ pill: LivePill) {
        pill.select(agent)
        pill.set(state: "thinking", text: "Starting…")
        pill.set(state: "idle", text: "")
        settle()
    }

    /// The app was started again: a new panel, which knows only what was kept.
    private func startAgain(_ pill: LivePill, late: Late = Late()) {
        let run = commands
        panel = MacroPanel(live: live) { arguments, _, done in late.pass { done(run.take(arguments)) } }
        LivePill.onMake?(pill)
    }

    /// Answers that come only when they are let go, in the order they were asked for.
    private final class Late: @unchecked Sendable {
        private let lock = NSLock()
        private var waiting: [() -> Void] = [], holds = false
        func hold() { lock.withLock { holds = true } }
        func pass(_ answer: @escaping () -> Void) { if !lock.withLock({ if holds { waiting.append(answer) }; return holds }) { answer() } }
        func letGo() { lock.withLock { holds = false; defer { waiting = [] }; return waiting }.forEach { $0() } }
    }

    /// Two apps in one answer of `setup status`.
    private func both(_ one: String, _ two: String) -> String { String(one.dropLast(2)) + "," + String(two.dropFirst(9)) }

    func testInTheTrayTheAgentShownGetsAnOfferAndAddDoesItOnce() throws {
        commands.answers["live harnesses"] = #"[{"id":"claude","label":"Claude Code","installed":"/x/claude","selected":true}]"#
        commands.answers["setup status"] = setup("claude", ["claude"], "Claude Code", mcp: "missing", skills: "missing")
        commands.answers["setup install claude --json"] = "{}"
        XCTAssertNil(panel.open("macros", record: nil))
        settle(0.3)
        XCTAssertEqual(panel.face, .macros, "the tray stays")
        XCTAssertEqual(words, ["Claude Code", "Interceptor's tools and skills are missing"])
        XCTAssertTrue(offersAdd)
        XCTAssertEqual(LivePill.current?.mayHaveKeyboard, false, "an offer never gets the keyboard")
        XCTAssertEqual(commands.count("setup install"), 0, "nothing happens before the person says so")

        commands.answers["setup status"] = setup("claude", ["claude"], "Claude Code", mcp: "there", skills: "there")
        LivePill.current?.onTool?("add")
        LivePill.current?.onTool?("add")
        settle(0.3)
        XCTAssertEqual(commands.count("setup install claude --json"), 1)
        XCTAssertEqual(words, ["Claude Code", "Added. Quit Claude Code and open it again."])
        XCTAssertFalse(offersAdd)
        LivePill.current?.onTool?("close")
        settle()
        XCTAssertEqual(panel.face, .closed)
    }

    func testWithLiveOnTheOfferWaitsIsKeptOffWhenDeclinedAndNeverTakesTheKeyboard() throws {
        commands.answers["setup status"] = setup("claude", ["claude"], "Claude Code", mcp: "missing", skills: "there")
        let pill = liveIsOn("claude")
        XCTAssertEqual(words, ["Claude Code", "Interceptor's tools are missing"])
        XCTAssertEqual(pill.mayHaveKeyboard, false)
        settle(0.5)
        XCTAssertTrue(offersAdd, "it waits for an answer")
        // A run comes first, and the offer is still there after it.
        try says("run", "running")
        XCTAssertEqual(panel.face, .running)
        over("u1")
        try says("run", "done")
        XCTAssertEqual(panel.face, .ended)
        pill.onTool?("close")
        XCTAssertTrue(offersAdd)
        pill.onTool?("close")
        XCTAssertNil(pill.head, "Not now")
        for agent in ["codex", "claude"] { pick(agent, pill) }
        XCTAssertNil(pill.head)
        // Also after the app has started again.
        startAgain(pill)
        for agent in ["codex", "claude"] { pick(agent, pill) }
        XCTAssertNil(pill.head)
        XCTAssertGreaterThan(commands.count("setup status"), 1, "codex was looked at, claude was not asked about")
    }

    func testAnOfferIsAboutTheAgentShownAndTalkingPutsItAway() throws {
        commands.answers["setup status"] = setup("chatgpt", ["chatgpt", "codex"], "ChatGPT and Codex", mcp: "missing", skills: "missing")
        let pill = liveIsOn("grok")
        XCTAssertNil(pill.head, "an agent that setup does not know")
        // Not beside an agent that is not up: the reason is what counts there.
        pill.select("codex")
        pill.set(state: "error", text: "Codex is signed out. Sign in or pick another.")
        settle()
        XCTAssertNil(pill.head)
        pick("codex", pill)
        XCTAssertEqual(words, ["ChatGPT and Codex", "Interceptor's tools and skills are missing"])
        pick("grok", pill)
        XCTAssertNil(pill.head)
        pill.set(harnesses: [("codex", "Codex"), ("chatgpt", "ChatGPT")], selected: "chatgpt")
        pick("chatgpt", pill)
        XCTAssertNil(pill.head, "one row, one offer")
        startAgain(pill)
        pick("codex", pill)
        XCTAssertTrue(offersAdd)
        pill.set(state: "listening", text: "")
        settle()
        XCTAssertNil(pill.head)
    }

    func testAnAnswerAboutTheAgentBeforeIsNotShownAndAddIsForTheOneThatIs() throws {
        let codex = setup("chatgpt", ["chatgpt", "codex"], "ChatGPT and Codex", mcp: "missing", skills: "missing")
        commands.answers["setup status"] = both(setup("claude", ["claude"], "Claude Code", mcp: "missing", skills: "there"), codex)
        commands.answers["setup install"] = "!could not add MCP server"
        let pill = liveIsOn("grok"), late = Late()
        startAgain(pill, late: late)
        pick("claude", pill)
        XCTAssertTrue(offersAdd)
        late.hold()
        pill.onTool?("add")
        settle()
        XCTAssertEqual(words, ["Claude Code", "Adding…"])
        pick("codex", pill)
        XCTAssertNil(pill.head, "what is being added to Claude Code does not stand beside Codex")
        late.letGo()
        settle(0.3)
        XCTAssertEqual(words, ["ChatGPT and Codex", "Interceptor's tools and skills are missing"])
        pill.onTool?("add")
        settle(0.3)
        XCTAssertEqual([commands.count("setup install claude"), commands.count("setup install chatgpt")], [1, 1])
        // Still missing where it was not shown: it is said when that agent is back.
        pick("claude", pill)
        XCTAssertEqual(words, ["Claude Code", "Interceptor's tools are missing"])
    }

    func testAnOfferNeverCoversWordsOfLive() throws {
        commands.answers["setup status"] = setup("claude", ["claude"], "Claude Code", mcp: "missing", skills: "missing")
        let pill = liveIsOn("grok")
        // Up, but with something to say first.
        pill.select("claude")
        pill.set(state: "idle", text: "Codex is signed out, so this is Claude Code.")
        settle()
        XCTAssertNil(pill.head)
        XCTAssertNil(panel.open("macros", record: nil))
        settle()
        XCTAssertFalse(offersAdd, "not in the tray either")
        panel.close()
        pill.set(state: "idle", text: "")
        settle()
        XCTAssertTrue(offersAdd)
        for (state, text) in [("idle", "Say that again for Claude Code"), ("idle", "Apple transcribes what you say: this language is not on-device"), ("error", "Claude Code is signed out. Sign in or pick another."), ("thinking", "Starting…")] {
            pill.set(state: state, text: text)
            settle()
            XCTAssertNil(pill.head, text)
            pill.set(state: "idle", text: "")
            settle()
            XCTAssertTrue(offersAdd, "it waits: \(text)")
        }
        // The same for what came of a press.
        commands.answers["setup install claude"] = "{}"
        commands.answers["setup status"] = setup("claude", ["claude"], "Claude Code", mcp: "there", skills: "there")
        pill.onTool?("add")
        pill.set(state: "idle", text: "Here is your answer.")
        settle(0.3)
        XCTAssertNil(pill.head)
        pill.set(state: "idle", text: "")
        settle()
        XCTAssertEqual(words, ["Claude Code", "Added. Close Live and open it again to use it."])
    }

    /// What a person sees on the pill: the words and the buttons that are not hidden.
    private func seen(_ pill: LivePill) -> [String] {
        func labels(_ view: NSView) -> [String] {
            if view.isHidden { return [] }
            let own = (view as? NSTextField)?.stringValue ?? (view is NSControl ? view.accessibilityLabel() ?? "" : "")
            return (own.isEmpty ? [] : [own]) + view.subviews.flatMap(labels)
        }
        return pill.content.map(labels) ?? []
    }

    func testWithLiveOnTheAgentsAreAlwaysThereAndItsWordsNeverStandBesideAnOffersButtons() throws {
        // The pill as Live has it with nothing else on it.
        commands.answers["setup status"] = "!no answer"
        let rest = liveIsOn("claude")
        rest.set(state: "idle", text: "At rest")
        let resting = seen(rest)
        XCTAssertTrue(Set(["At rest", "Agent", "Macros"]).isSubset(of: resting), "\(resting)")
        let missing = setup("claude", ["claude"], "Claude Code", mcp: "missing", skills: "missing")
        commands.answers["setup status"] = missing
        commands.answers["setup install claude"] = "{}"
        let late = Late(), pill = liveIsOn("grok")
        startAgain(pill, late: late)
        pick("claude", pill)
        /// The offer's own words with the agents beside them, and then Live's words, in the same moment, with Live's own buttons.
        func check(_ line: String, add: Bool, after what: String) {
            settle(0.2)
            XCTAssertTrue(seen(pill).contains(line), "\(line): \(seen(pill))")
            XCTAssertTrue(seen(pill).contains("Agent"), "\(what): no agents to pick from")
            XCTAssertEqual(seen(pill).contains("Add"), add, what)
            for (state, text) in [("error", "Claude Code is signed out. Sign in or pick another."), ("idle", "Here is your answer."), ("working", "interceptor open")] {
                pill.set(state: state, text: text)
                XCTAssertEqual(seen(pill), resting.map { $0 == "At rest" ? text : $0 }, "\(what), \(state)")
            }
            pill.set(state: "idle", text: "")
            XCTAssertTrue(seen(pill).contains(line), "\(what): it comes back")
        }
        check("Interceptor's tools and skills are missing", add: true, after: "the offer")
        late.hold()
        pill.onTool?("add")
        check("Adding…", add: false, after: "a press")
        for (mcp, skills, line, add) in [("missing", "missing", "That did not work. Try once more.", true), ("there", "missing", "Tools added, skills not. Open Live again.", true),
                                         ("there", "there", "Added. Close Live and open it again to use it.", false)] {
            commands.answers["setup status"] = setup("claude", ["claude"], "Claude Code", mcp: mcp, skills: skills)
            late.letGo()
            check(line, add: add, after: line)
            // Pressed again: the next answer comes when it is let go.
            if add { late.hold(); pill.onTool?("add"); settle() }
        }
    }

    func testEveryWordAboutAnInstallHasTheAgentsBesideIt() throws {
        func app(_ mcp: String, _ skills: String, _ there: Int) throws -> SetupApp {
            try JSONDecoder().decode(SetupApp.self, from: Data(#"{"id":"claude","ids":["claude"],"label":"Claude Code","missing":\#(mcp == "missing" || skills == "missing"),"mcp":{"state":"\#(mcp)"},"skills":{"state":"\#(skills)","there":\#(there)}}"#.utf8))
        }
        for before in [try app("missing", "missing", 0), try app("missing", "there", 5), try app("there", "missing", 2)] {
            XCTAssertTrue(MacroHeads.offer(before).tools.contains(.agents))
            var after: [SetupApp?] = [nil]
            for mcp in ["there", "missing", "yours", "unreadable"] { for skills in ["there", "missing", "yours", "unavailable"] { for there in [0, 3, 5] { after.append(try app(mcp, skills, there)) } } }
            for now in after { for live in [true, false] {
                let head = MacroHeads.added(before, now: now, live: live)
                XCTAssertTrue(head.tools.contains(.agents), head.line)
                // "Added." alone is said only when every part that was missing is there.
                if head.line.hasPrefix("Added.") { for (was, part) in [(before.mcp, now?.mcp), (before.skills, now?.skills)] where was?.state == "missing" { XCTAssertEqual(part?.isThere, true, head.line) } }
            } }
        }
    }

    /// Live does not start Claude, so closing Live would not make Claude load anything. And only its Code tab loads skills.
    func testForClaudeItIsClaudeThatIsOpenedAgain() throws {
        func app(_ mcp: String, _ skills: String) throws -> SetupApp {
            try JSONDecoder().decode(SetupApp.self, from: Data(#"{"id":"claude-desktop","ids":["claude-desktop"],"label":"Claude","missing":true,"mcp":{"state":"\#(mcp)"},"skills":{"state":"\#(skills)","there":0,"onlyIn":"Code tab"}}"#.utf8))
        }
        let before = try app("missing", "missing")
        XCTAssertEqual(MacroHeads.offer(before).line, "Interceptor's tools and skills (Code tab) are missing")
        for live in [true, false] {
            XCTAssertEqual(MacroHeads.added(before, now: try app("there", "there"), live: live).line, "Added. Quit Claude and open it again.")
            XCTAssertEqual(MacroHeads.added(before, now: try app("there", "missing"), live: live).line, "Tools added, skills not. Quit and reopen Claude.")
            XCTAssertEqual(MacroHeads.added(before, now: try app("missing", "there"), live: live).line, "Skills added, tools not. Quit and reopen Claude.")
        }
    }

    func testALiveThatComesToAnOfferInTheTrayTakesTheLine() throws {
        commands.answers["setup status"] = setup("claude", ["claude"], "Claude Code", mcp: "missing", skills: "missing")
        let pill = liveIsOn("claude")
        pill.close()
        settle()
        XCTAssertTrue(offersAdd, "with Live off it stays")
        pill.set(state: "thinking", text: "Starting Interceptor Live…")
        pill.show()
        settle()
        XCTAssertNil(pill.head)
    }

    func testNothingIsOfferedForACodexWhoseFolderIsNotSeenFromHere() throws {
        commands.answers["setup status"] = both(setup("claude", ["claude"], "Claude Code", mcp: "missing", skills: "there"), setup("chatgpt", ["chatgpt", "codex"], "ChatGPT and Codex", mcp: "missing", skills: "missing"))
        let pill = liveIsOn("grok")
        pill.ownCodexHome = true
        for agent in ["codex", "chatgpt"] {
            pill.set(harnesses: [("codex", "Codex"), ("chatgpt", "ChatGPT"), ("claude", "Claude Code")], selected: agent)
            pick(agent, pill)
            XCTAssertNil(pill.head, agent)
            pill.onTool?("add")
        }
        settle()
        XCTAssertEqual(commands.count("setup install"), 0)
        pick("claude", pill)
        XCTAssertTrue(offersAdd)
    }

    func testAnAgentThatHasEverythingOrAnAnswerThatDoesNotComeMakesNoOffer() throws {
        commands.answers["setup status"] = setup("claude", ["claude"], "Claude Code", mcp: "yours", skills: "yours")
        let pill = liveIsOn("claude")
        XCTAssertNil(pill.head)
        for _ in 1...3 { pick("claude", pill) }
        XCTAssertEqual(commands.count("setup status"), 1, "not asked again after every reply")
        commands.answers["setup status"] = "!interceptor stopped with code 1"
        pick("codex", pill)
        XCTAssertNil(pill.head)
    }

    func testOnlyWhatIsThereAfterwardsIsCalledAdded() throws {
        func app(_ mcp: String, _ skills: String, _ there: Int = 0) throws -> SetupApp {
            let missing = mcp == "missing" || skills == "missing"
            return try JSONDecoder().decode(SetupApp.self, from: Data(#"{"id":"claude","ids":["claude"],"label":"Claude Code","missing":\#(missing),"mcp":{"state":"\#(mcp)"},"skills":{"state":"\#(skills)","there":\#(there)}}"#.utf8))
        }
        let before = try app("missing", "missing")
        for (now, line, again) in [(try app("there", "there", 5), "Added. Quit Claude Code and open it again.", false), (try app("there", "yours", 4), "Added. Quit Claude Code and open it again.", false),
                                   (try app("missing", "missing"), "That did not work. Try once more.", true), (try app("unreadable", "missing"), "That did not work. Try once more.", true),
                                   (try app("unreadable", "yours"), "Its settings file could not be read", false), (try app("yours", "yours"), "What is there is your own, and it stays", false),
                                   // A part of it is there: both are said, and that the app has to be opened again.
                                   (try app("there", "missing"), "Tools added, skills not. Open it again.", true), (try app("there", "missing", 4), "Tools added, not all skills. Open it again.", true),
                                   (try app("missing", "there", 5), "Skills added, tools not. Open it again.", true), (try app("unreadable", "there", 5), "Skills added, tools not. Open it again.", false),
                                   (try app("yours", "there", 5), "Skills added, tools are yours. Open it again.", false), (try app("there", "yours"), "Tools added, skills are yours. Open it again.", false),
                                   (try app("missing", "missing", 4), "Some skills added, tools not. Open it again.", true),
                                   (nil, "It is not known whether that worked", true)] as [(SetupApp?, String, Bool)] {
            let head = MacroHeads.added(before, now: now, live: false)
            XCTAssertEqual(head.line, line)
            XCTAssertEqual(head.tools.contains(MacroHeads.add), again, line)
            XCTAssertEqual(MacroHeads.added(before, now: now, live: true).line.contains("Open Live again") || head.line.hasPrefix("Added"), line.contains("Open it") || line.hasPrefix("Added"), line)
        }
        XCTAssertEqual(MacroHeads.added(try app("there", "missing", 3), now: try app("there", "missing", 4), live: true).line, "Some skills added, not all skills. Open Live again.")
        XCTAssertEqual(MacroHeads.added(try app("there", "missing", 4), now: try app("there", "missing", 4), live: true).line, "That did not work. Try once more.")
    }

    func testWhenOnlyTheLookAfterItFailsTheInstallsOwnAnswerCounts() throws {
        let missing = setup("claude", ["claude"], "Claude Code", mcp: "missing", skills: "there")
        let there = setup("claude", ["claude"], "Claude Code", mcp: "there", skills: "there").dropFirst(9).dropLast(2)
        for (answer, line, add) in [(#"{"app":\#(there),"added":["MCP server"],"failed":[],"reopen":true}"#, "Added. Close Live and open it again to use it.", false),
                                    ("!could not add MCP server", "It is not known whether that worked", true)] {
            commands.answers["setup status"] = missing
            commands.answers["setup install claude"] = answer
            let pill = liveIsOn("grok"), late = Late()
            startAgain(pill, late: late)
            pick("claude", pill)
            XCTAssertTrue(offersAdd)
            late.hold()
            pill.onTool?("add")
            settle()
            commands.answers["setup status"] = "!interceptor stopped with code 1"
            late.letGo()
            settle(0.3)
            XCTAssertEqual(words, ["Claude Code", line])
            XCTAssertEqual(offersAdd, add, line)
        }
    }

    func testAnInstallThatDidNotWorkSaysSoAndCanBeTriedAgain() throws {
        commands.answers["setup status"] = setup("claude", ["claude"], "Claude Code", mcp: "missing", skills: "there")
        commands.answers["setup install claude"] = "!could not add MCP server: /Users/x/.claude.json"
        let pill = liveIsOn("claude")
        pill.onTool?("add")
        settle(0.3)
        XCTAssertEqual(words, ["Claude Code", "That did not work. Try once more."])
        XCTAssertEqual(commands.count("setup install"), 1, "not sent a second time by itself")
        XCTAssertTrue(offersAdd)
        // No answer from the install, but it is there: that is what counts.
        commands.answers["setup status"] = setup("claude", ["claude"], "Claude Code", mcp: "there", skills: "there")
        pill.onTool?("add")
        settle(0.3)
        XCTAssertEqual(words, ["Claude Code", "Added. Close Live and open it again to use it."])
        pill.onTool?("close")
        XCTAssertNil(pill.head)
        XCTAssertNil(MacroPanel.store.stringArray(forKey: "setupDeclined"), "only the X on the offer itself is a no")
    }
}
