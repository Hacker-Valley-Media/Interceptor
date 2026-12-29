// `interceptor macro` in the helper app: the rules that need no window, no hot key and no CLI.

import Carbon
import XCTest
@testable import interceptor_bridge

final class MacroDomainTests: XCTestCase {
    private func activity(_ id: String, _ kind: String, _ phase: String, _ more: [String: Any] = [:]) throws -> MacroActivity {
        try MacroActivity.read(["type": "macos_macro", "sub": "show", "id": id, "kind": kind, "pid": 4242, "control": "/x.control", "phase": phase, "line": "Choose Meals"].merging(more) { $1 }).get()
    }
    private let question: [String: Any] = ["ask": ["id": "q1", "kind": "step", "line": "Ready to submit?", "yes": "Submit"]]

    // MARK: what a process says about itself

    func testAStateIsReadWholeAndNonsenseIsRefused() throws {
        let it = try activity("r1", "recording", "paused", ["startedAt": 1_000, "heldMs": 500, "pausedAt": 42_000, "steps": 4, "bounds": ["x": 1, "y": 2, "w": 3, "h": 4]])
        XCTAssertEqual(it.bounds, .init(x: 1, y: 2, w: 3, h: 4))
        // Time stands still during a pause, and earlier pauses do not count.
        XCTAssertEqual(it.elapsedMs(now: 99_000), 40_500)
        XCTAssertEqual(try activity("r1", "recording", "recording", ["startedAt": 1_000]).elapsedMs(now: 500), 0)
        for (kind, phase) in [("recording", "running"), ("run", "recording"), ("dance", "running")] { XCTAssertThrowsError(try activity("x", kind, phase), "\(kind) \(phase)") }
        guard case .failure = MacroActivity.read(["id": "x", "kind": "run", "pid": 1, "control": "/x", "phase": "running", "line": ""]) else { return XCTFail("pid 1 is nobody's macro") }
        guard case .failure = MacroActivity.read(["id": "x"]) else { return XCTFail("a state with nothing in it") }
    }

    func testNothingReplacesARecordingAndAQuestionComesBeforeAnotherRun() throws {
        var board = MacroBoard()
        board.take(try activity("a", "run", "running"))
        board.take(try activity("b", "run", "running"))
        XCTAssertEqual(board.front?.id, "a", "the run that began first keeps its place")
        board.take(try activity("b", "run", "running", question))
        XCTAssertEqual(board.front?.id, "b")
        board.take(try activity("r", "recording", "recording"))
        XCTAssertEqual(board.front?.id, "r")
        board.drop("r")
        board.take(try activity("b", "run", "running"))
        XCTAssertEqual(board.front?.id, "a")
    }

    func testAResultWaitsBehindWhatIsGoingOnAndStaysAwayOncePutAway() throws {
        var board = MacroBoard()
        board.take(try activity("a", "run", "done"))
        board.take(try activity("b", "run", "running"))
        XCTAssertEqual(board.front?.id, "b")
        board.take(try activity("b", "run", "stopped"))
        XCTAssertEqual(board.rows.map(\.id), ["b"], "one result at a time")
        board.putAwayEnded()
        board.take(try activity("b", "run", "stopped"))
        XCTAssertNil(board.front, "its process says it once more")
    }

    // MARK: the keyboard

    func testTheKeyboardIsOnlyForFacesToTypeIntoAndOnlyAfterThePersonAsked() {
        for face in [MacroFace.macros, .setup, .review, .steps, .proof, .ask] {
            XCTAssertTrue(MacroRules.mayBeKey(face, byPerson: true), face.rawValue)
            XCTAssertFalse(MacroRules.mayBeKey(face, byPerson: false), "\(face.rawValue) opened by a message")
        }
        for face in [MacroFace.closed, .starting, .recording, .running, .ended, .note] { XCTAssertFalse(MacroRules.mayBeKey(face, byPerson: true), face.rawValue) }
    }

    func testTheKeyStopsWhatIsGoingOnAndFirstTakesTheKeyboardForAQuestion() {
        XCTAssertEqual(MacroRules.press(.recording, keyboard: false), .stop)
        XCTAssertEqual(MacroRules.press(.running, keyboard: false), .stop)
        XCTAssertEqual(MacroRules.press(.ask, keyboard: false), .takeKeyboard)
        XCTAssertEqual(MacroRules.press(.ask, keyboard: true), .stop)
        XCTAssertEqual(MacroRules.press(.closed, keyboard: false), .open)
        XCTAssertEqual(MacroRules.press(.ended, keyboard: false), .open)
        XCTAssertEqual(MacroRules.press(.macros, keyboard: true), .close)
        XCTAssertEqual(MacroRules.press(.macros, keyboard: false), .takeKeyboard, "opened by a command, or the person clicked elsewhere")
        XCTAssertEqual(MacroRules.press(.starting, keyboard: false), .close)
    }

    func testDigitsRunAndRRecordsOnlyOnTheListAndNeverInATextField() {
        func typed(_ face: MacroFace, _ keys: String, code: UInt16 = 0, modified: Bool = false, editing: Bool = false, plain: Bool = false) -> MacroRules.Typed {
            MacroRules.typed(face, keyCode: code, characters: keys, modified: modified, editing: editing, macros: 3, plainQuestion: plain)
        }
        XCTAssertEqual(typed(.macros, "2"), .run(1))
        XCTAssertEqual(typed(.macros, "4"), .pass, "there are three")
        XCTAssertEqual(typed(.macros, "0"), .pass)
        XCTAssertEqual(typed(.macros, "r"), .record)
        XCTAssertEqual(typed(.macros, "R"), .record)
        XCTAssertEqual(typed(.macros, "r", modified: true), .pass)
        XCTAssertEqual(typed(.macros, "1", editing: true), .pass)
        XCTAssertEqual(typed(.review, "1"), .pass)
        XCTAssertEqual(typed(.proof, "r"), .pass)
        XCTAssertEqual(typed(.review, "", code: 53, editing: true), .close)
        XCTAssertEqual(typed(.ask, "\r", code: 36, plain: true), .yes)
        XCTAssertEqual(typed(.ask, "\r", code: 36), .pass, "a question with its own buttons answers itself")
    }

    // MARK: the control file

    func testOnlyAControlFileOfThisPersonsMacrosIsWrittenTo() throws {
        let files = FileManager.default, root = files.temporaryDirectory.appendingPathComponent("macro-\(UUID().uuidString)").path
        defer { try? files.removeItem(atPath: root) }
        let home = root + "/data", active = home + "/active", other = root + "/other"
        for folder in [active, other] { try files.createDirectory(atPath: folder, withIntermediateDirectories: true) }
        XCTAssertTrue(MacroFiles.append(["do": "pause"], to: active + "/r1.control", folder: home))
        XCTAssertTrue(MacroFiles.append(["do": "stop"], to: active + "/r1.control", folder: home))
        XCTAssertEqual(try String(contentsOfFile: active + "/r1.control", encoding: .utf8), "{\"do\":\"pause\"}\n{\"do\":\"stop\"}\n")
        XCTAssertEqual(try files.attributesOfItem(atPath: active + "/r1.control")[.posixPermissions] as? Int, 0o600)

        try files.createSymbolicLink(atPath: active + "/link.control", withDestinationPath: other + "/victim")
        try files.createSymbolicLink(atPath: home + "/out", withDestinationPath: other)
        for path in [other + "/x.control", active + "/r1.json", active + "/../../other/x.control", home + "/out/x.control", active + "/link.control", "active/r1.control", active + "/none/x.control", ""] {
            XCTAssertFalse(MacroFiles.append(["do": "stop"], to: path, folder: home), path)
        }
        XCTAssertEqual(try files.contentsOfDirectory(atPath: other), [])
    }

    func testWhoStopEndsComesFromTheFileTheProcessWroteAndNotFromAMessage() throws {
        let files = FileManager.default, home = files.temporaryDirectory.appendingPathComponent("macro-\(UUID().uuidString)").path
        defer { try? files.removeItem(atPath: home) }
        try files.createDirectory(atPath: home + "/active", withIntermediateDirectories: true)
        try Data("{\"pid\":4242,\"control\":\"/tmp/elsewhere\"}".utf8).write(to: URL(fileURLWithPath: home + "/active/r1.json"))
        try Data("{\"pid\":1}".utf8).write(to: URL(fileURLWithPath: home + "/active/r2.json"))
        let owner = try XCTUnwrap(MacroFiles.owner(of: "r1", folder: home))
        XCTAssertEqual(owner.pid, 4242)
        XCTAssertEqual(owner.control, home + "/active/r1.control")
        for id in ["r2", "none", "", "../active/r1", "r1/", "r1\n", String(repeating: "a", count: 65)] { XCTAssertNil(MacroFiles.owner(of: id, folder: home), id) }
    }

    func testAShowWhoseStopCouldNotReachItIsRefused() {
        let domain = MacroDomain(live: LiveDomain(speak: SpeakDomain())), box = LockedData()
        domain.handle("macro", action: ["sub": "show", "id": "r1", "kind": "recording", "pid": 4242, "control": "/tmp/r1.control", "phase": "recording", "line": ""]) { box.append(Data(($0["error"] as? String ?? "").utf8)) }
        XCTAssertTrue(String(decoding: box.snapshot(), as: UTF8.self).contains("no recording or run has the id r1"))
    }

    // MARK: the key

    func testTheMacrosKeyIsNotTheTalkKeyAndNotOneOfMacOSsOwn() throws {
        let five = try XCTUnwrap(LiveKeyCombo.parse("ctrl+option+5")), shot = try XCTUnwrap(LiveKeyCombo.parse("cmd+shift+5"))
        XCTAssertNil(MacroDomain.conflict(five, talkKeys: ["ctrl+option+space"], system: [(23, UInt32(cmdKey | shiftKey))]))
        XCTAssertTrue(MacroDomain.conflict(five, talkKeys: ["ctrl+option+space", "ctrl+option+5"], system: [])?.contains("the key you talk with") == true)
        XCTAssertTrue(MacroDomain.conflict(shot, talkKeys: [], system: [(23, UInt32(cmdKey | shiftKey))])?.contains("macOS uses shift+cmd+5 itself") == true)
        // macOS reports a function-key bit with some of its shortcuts; it is not one of ours.
        XCTAssertNotNil(MacroDomain.conflict(shot, talkKeys: [], system: [(23, UInt32(cmdKey | shiftKey) | 0x20000)]))
        XCTAssertNil(MacroDomain.conflict(shot, talkKeys: [], system: [(23, UInt32(cmdKey))]))
    }

    // MARK: the setup

    func testTheLastSetupComesBackAndVideoNever() {
        let saved = MacroSettings.read(Data(#"{"live":{},"macro":{"key":"f6","openKey":false,"source":"window","mic":true,"also":["console","nonsense"],"keep":"video"}}"#.utf8))
        XCTAssertEqual(saved, MacroSettings(key: "f6", openKey: false, source: "window", mic: true, network: false, also: ["console"], keep: "pictures"))
        XCTAssertEqual(MacroSettings.read(nil), MacroSettings())
        XCTAssertEqual(MacroSettings.read(Data(#"{"macro":{"source":"everything","keep":"steps"}}"#.utf8)), MacroSettings(keep: "steps"))
        XCTAssertEqual(MacroSettings(source: "tab", network: true).words, "Browser tab, network, pictures")
        XCTAssertFalse(MacroSettings(keep: "video").useArguments.contains("video"))
    }

    func testRecordStartsWithWhatWasChosen() {
        XCTAssertEqual(MacroSettings().recordArguments(window: nil), ["macro", "record", "start", "--tab", "front", "--any-tab", "--keep", "pictures", "--detach", "--json"])
        XCTAssertEqual(MacroSettings(source: "window", mic: true, network: true, also: ["clipboard", "files"], keep: "video").recordArguments(window: 4411),
                       ["macro", "record", "start", "--window", "4411", "--any-tab", "--mic", "--network", "--also", "clipboard,files", "--keep", "video", "--detach", "--json"])
        XCTAssertEqual(MacroSettings(source: "window").recordArguments(window: nil), ["macro", "record", "start", "--window", "front", "--any-tab", "--keep", "pictures", "--detach", "--json"])
        XCTAssertEqual(MacroSettings(source: "screen").recordArguments(window: 7), ["macro", "record", "start", "--screen", "--any-tab", "--keep", "pictures", "--detach", "--json"])
    }

    // MARK: the review

    private func draft(_ change: (inout MacroDraft) -> Void = { _ in }) -> MacroDraft {
        func step(_ n: Int, _ label: String, ask: Bool = false, input: Bool? = nil) -> MacroStep {
            MacroStep(n: n, label: label, command: "click", ask: ask, input: input == nil ? nil : .init(id: "i\(n)", label: "Amount", value: "18.40"), inputOn: input)
        }
        var it = MacroDraft(id: "r1", title: "New macro", name: "new-macro", by: "rules", doneWhen: nil, steps: [step(1, "Type 18.40 in Amount", input: false), step(2, "Click"), step(3, "Submit", ask: true)])
        change(&it)
        return it
    }

    /// The file is the message that `macro record` sends after a stop: test/macro-record.test.ts holds what is sent to its fields and types.
    func testTheStepNamesTheCommandSendsAreReadWhole() throws {
        let file = URL(fileURLWithPath: #filePath).deletingLastPathComponent().appendingPathComponent("../../../test/fixtures/macro-draft.json")
        let it = try XCTUnwrap(MacroDomain.decode(MacroDraft.self, JSONSerialization.jsonObject(with: Data(contentsOf: file))))
        XCTAssertEqual([it.id, it.title, it.name, it.by, it.doneWhen], ["r00000001", "File a meal", "file-a-meal", "Claude Code", "New expense"])
        XCTAssertEqual(it.steps.map(\.label), ["Type the shop", "Choose Meals"])
        XCTAssertEqual(it.steps[0].input?.value, "Harbor Cafe")
        XCTAssertEqual(it.steps.map(\.suggest), [["input"], ["ask", "drop"]])
        XCTAssertEqual(it.steps.map { $0.shot?.across }, [1000, 1000])
        XCTAssertTrue(it.steps.allSatisfy { $0.ask == false && $0.command != nil && $0.picture != nil })
    }

    func testTheAgentsWordsFillInOnlyWhatThePersonHasNotTouched() {
        var review = MacroReview(draft())
        review.title = "My expenses"
        review.rows[2].ask = false
        review.rows.remove(at: 1)
        review.take(draft { $0.title = "File an expense"; $0.name = "file-an-expense"; $0.by = "Claude Code"; $0.doneWhen = "Sent"; $0.steps[0].inputOn = true; $0.steps[1].label = "Choose Meals"; $0.steps[2].label = "Submit the expense" })
        XCTAssertEqual(review.title, "My expenses")
        XCTAssertEqual(review.doneWhen, "Sent")
        XCTAssertEqual(review.rows.map(\.id), [1, 3], "a removed step does not come back")
        XCTAssertEqual(review.rows.map(\.step.label), ["Type 18.40 in Amount", "Submit the expense"])
        XCTAssertTrue(review.rows[0].input)
        XCTAssertFalse(review.rows[1].ask, "the person turned it off")
        var other = MacroReview(draft())
        other.take(draft { $0.id = "r2"; $0.title = "Another recording" })
        XCTAssertEqual(other.title, "New macro")
    }

    func testSaveSaysOnlyWhatDiffersFromTheDraft() {
        var review = MacroReview(draft { $0.title = "File an expense"; $0.name = "file-an-expense"; $0.doneWhen = "Sent" })
        XCTAssertEqual(review.saveArguments, ["macro", "save", "r1", "--title", "File an expense", "--json"])
        review.title = "  Café & Müller's weekly expenses!  "
        review.rows[0].input = true
        review.rows[2].ask = false
        review.rows.remove(at: 1)
        review.doneWhen = " "
        XCTAssertEqual(review.saveArguments, ["macro", "save", "r1", "--title", "Café & Müller's weekly expenses!", "--input", "1", "--drop", "2", "--no-ask", "3", "--no-done-when", "--json"])
        review.title = " "
        XCTAssertEqual(review.saveArguments[4], "File an expense")
    }

    func testACloseUpShowsTheControlAndStaysInsideThePicture() {
        let picture = CGSize(width: 1568, height: 1169), box = CGSize(width: 132, height: 84)
        for spot in [MacroSpot(x: 0.03, y: 0.35, w: 0.29, h: 0.04, across: 1100), MacroSpot(x: 0.9, y: 0.95, w: 0.08, h: 0.04, across: 1100), MacroSpot(x: 0, y: 0, w: 0.05, h: 0.03, across: 1920)] {
            let (size, origin, scale) = spot.closeUp(of: picture, in: box, zoom: 0.5)
            XCTAssertEqual(scale, 0.5, "as large as the design draws it, however large the picture was taken")
            XCTAssertEqual(size.width, spot.across! / 2, accuracy: 0.01)
            XCTAssertLessThanOrEqual(origin.x, 0); XCTAssertLessThanOrEqual(origin.y, 0)
            XCTAssertGreaterThanOrEqual(origin.x + size.width, box.width - 0.01); XCTAssertGreaterThanOrEqual(origin.y + size.height, box.height - 0.01)
            let left = spot.x * size.width + origin.x, middle = (spot.y + spot.h / 2) * size.height + origin.y
            XCTAssertTrue((0...box.width).contains(left) && (0...box.height).contains(middle), "the control is in the box")
        }
        XCTAssertEqual(MacroSpot(x: 0.03, y: 0.35, w: 0.29, h: 0.04, across: 1100).closeUp(of: picture, in: CGSize(width: 178, height: 108), zoom: 0.44).origin.x, 0, accuracy: 0.01, "labels on the left stay in view")
        XCTAssertGreaterThanOrEqual(MacroSpot(x: 0, y: 0, w: 1, h: 1, across: 100).closeUp(of: picture, in: box, zoom: 0.5).size.width, box.width, "a small picture still fills the box")
    }

    @MainActor func testAProofOpensOnTheLastStepThatHappened() throws {
        func record(_ outcomes: [String?]) throws -> MacroRecord {
            let steps = outcomes.enumerated().map { "{\"n\":\($0 + 1),\"at\":\"2026-12-22T21:29:20-06:00\",\"label\":\"x\"" + ($1.map { ",\"outcome\":\"\($0)\"" } ?? "") + "}" }.joined(separator: ",")
            return try JSONDecoder().decode(MacroRecord.self, from: Data("{\"id\":\"a\",\"title\":\"t\",\"start\":\"\",\"level\":\"pictures\",\"steps\":[\(steps)]}".utf8))
        }
        let model = MacroTrayModel()
        for (outcomes, at) in [(["done", "done", "not done"], 1), (["done", "failed"], 0), (["not done"], 0), ([nil, nil], 1)] as [([String?], Int)] {
            model.show(try record(outcomes))
            XCTAssertEqual(model.at, at, "\(outcomes)")
        }
        // Green only for a recording and for a run whose finish was seen.
        for (result, confirmed, tone) in [("done", true, PillHead.Tone.good), ("recorded", false, .good), ("stopped", false, .ask), ("failed", false, .ask), ("finished", false, .ask)] {
            var kept = try record(["done"])
            kept.result = result; kept.confirmed = confirmed
            XCTAssertEqual(MacroHeads.proof(kept, savedTo: nil).tone, tone, result)
        }
    }

    func testTheEditKeysWorkWithoutAMenuBar() {
        XCTAssertEqual(LivePill.edit("v", .command), #selector(NSText.paste(_:)))
        XCTAssertEqual(LivePill.edit("a", [.command, .capsLock]), #selector(NSText.selectAll(_:)))
        XCTAssertNil(LivePill.edit("v", [.command, .option])); XCTAssertNil(LivePill.edit("q", .command)); XCTAssertNil(LivePill.edit("v", []))
    }

    // MARK: the CLI's answers

    func testAnAnswerIsItsDataOrTheReason() throws {
        XCTAssertEqual(try MacroCLI.read(Data(#"{"success":true,"data":[1,2]}"#.utf8), errors: "", code: 0).get(), Data("[1,2]".utf8))
        XCTAssertEqual(MacroCLI.read(Data(#"{"success":false,"error":"no such macro"}"#.utf8), errors: "", code: 1), .failure(MacroFailure("no such macro")))
        XCTAssertEqual(try MacroCLI.read(Data(#"[{"id":"claude"}]"#.utf8), errors: "", code: 0).get(), Data(#"[{"id":"claude"}]"#.utf8), "live harnesses has no envelope")
        XCTAssertEqual(MacroCLI.read(Data(), errors: "note\nerror: unknown command: macro\n", code: 1), .failure(MacroFailure("unknown command: macro")))
        XCTAssertEqual(MacroCLI.read(Data("half a rep".utf8), errors: "", code: 9), .failure(MacroFailure("interceptor stopped with code 9")))
    }

    // MARK: windows, words

    func testThisAppsOwnWindowsAreNeverTheOneInFront() {
        func row(_ pid: Int, _ number: Int, layer: Int = 0, w: Double = 800, alpha: Double = 1) -> [String: Any] {
            ["kCGWindowLayer": layer, "kCGWindowOwnerPID": pid, "kCGWindowNumber": number, "kCGWindowAlpha": alpha, "kCGWindowOwnerName": "App \(pid)", "kCGWindowBounds": ["X": 1.0, "Y": 2.0, "Width": w, "Height": 500.0]]
        }
        let windows = MacroWindow.read([row(9, 1), row(20, 2, layer: 25), row(30, 3, w: 20), row(31, 4, alpha: 0), row(812, 5), row(900, 6)], own: 9) { $0 == 812 ? "com.google.Chrome.for.testing" : nil }
        XCTAssertEqual(windows.map(\.windowId), [5, 6])
        XCTAssertEqual(windows[0].bounds, .init(x: 1, y: 2, w: 800, h: 500))
        XCTAssertEqual(windows.map(\.isBrowser), [true, false])
    }

    func testWhatTilesAndProofsSay() {
        let row = MacroRow(name: "a", title: "A", app: "Harbor", steps: 2, ran: "Not tried yet")
        XCTAssertEqual(MacroWords.tile(row), "Harbor · Not tried yet")
        XCTAssertEqual(MacroWords.clock(754_000), "12:34")
        XCTAssertEqual(MacroWords.time("2026-12-22T21:29:28-06:00", "MMM d, h:mm:ss a"), "Dec 22, 9:29:28 PM", "as recorded, wherever it is read")
        XCTAssertEqual(MacroWords.time("2026-12-22T21:29:28.120+05:30", "h:mm a"), "9:29 PM")
        XCTAssertEqual(MacroWords.time("yesterday", "h:mm a"), "")
        XCTAssertEqual(MacroWords.place("https://harbor.example/expenses/new?token=1"), "harbor.example/expenses/new")
        XCTAssertEqual(MacroWords.place("Team Settings"), "Team Settings")
        XCTAssertEqual(MacroWords.request(.init(method: "POST", url: "/api/expenses", status: 201)), "POST /api/expenses, 201 Created")
        XCTAssertEqual(MacroWords.request(.init(method: "GET", url: "/x", status: 418)), "GET /x, 418")
    }

    func testTheRowSaysTheStateInWordsAndOffersStop() throws {
        let recording = try activity("r", "recording", "recording", ["source": "tab", "what": "Harbor", "mic": true, "network": true, "also": ["console"], "startedAt": 1_000, "steps": 1])
        let head = MacroHeads.recording(recording, now: 42_000, sure: false)
        XCTAssertEqual([head.eyebrow, head.time, head.after, head.line], ["Recording", "0:41", "1 step", "Choose Meals"])
        XCTAssertTrue(head.steady)
        XCTAssertTrue(head.tools.contains(.sign("tab", label: "Recording browser tab: Harbor", tone: .quiet)))
        XCTAssertTrue(head.tools.contains(.microphone))
        XCTAssertTrue(head.tools.contains(.sign("console", label: "Console is on", tone: .good)))
        XCTAssertEqual(head.tools.last, .text("Stop", icon: "stop", action: "stop", style: .stop))
        // Neither a recording nor a run can be closed out of sight.
        let close = PillHead.Tool.icon("x", label: "Close", action: "close")
        XCTAssertFalse(head.tools.contains(close))
        XCTAssertFalse(MacroHeads.run(try activity("u", "run", "running", ["step": 3, "total": 5])).tools.contains(close))
        XCTAssertTrue(MacroHeads.recording(recording, now: 0, sure: true).tools.contains(.text("Discard it?", action: "discard", style: .sure)))
        let ask = MacroHeads.run(try activity("u", "run", "running", question.merging(["step": 5, "total": 5]) { $1 }))
        XCTAssertEqual([ask.eyebrow, ask.time, ask.line], ["Your call", "5 of 5", "Ready to submit?"])
        XCTAssertEqual(ask.tools, [.text("Stop", action: "stop", style: .plain), .text("Submit", action: "yes#q1", style: .main)])
        XCTAssertEqual(MacroHeads.ended(try activity("u", "run", "finished", ["record": "4f"])).eyebrow, "Finished")
        XCTAssertFalse(MacroHeads.ended(try activity("u", "run", "failed")).tools.contains(.text("See proof", action: "proof", style: .plain)))
    }

    @MainActor func testEveryIconIsDrawn() {
        for name in PillIcon.names { XCTAssertFalse(PillIcon.image(name, size: 13).representations.isEmpty, name) }
    }

    // MARK: the pill

    @MainActor func testTheTopEdgeStaysAndThePillStaysOnTheScreen() {
        let screen = NSRect(x: 0, y: 0, width: 1600, height: 900)
        XCTAssertEqual(LivePill.frame(NSSize(width: 580, height: 50), hungFrom: NSPoint(x: 800, y: 892), in: screen), NSRect(x: 510, y: 842, width: 580, height: 50))
        let open = LivePill.frame(NSSize(width: 760, height: 560), hungFrom: NSPoint(x: 800, y: 892), in: screen)
        XCTAssertEqual(open.maxY, 892)
        XCTAssertEqual(open.midX, 800)
        // Moved to the bottom left: it goes up and right only as far as it takes.
        XCTAssertEqual(LivePill.frame(NSSize(width: 760, height: 560), hungFrom: NSPoint(x: 100, y: 60), in: screen), NSRect(x: 0, y: 0, width: 760, height: 560))
        // Taller than the screen: the top, with the buttons, is the end that shows.
        XCTAssertEqual(LivePill.frame(NSSize(width: 760, height: 1000), hungFrom: NSPoint(x: 800, y: 892), in: screen).maxY, 900)
    }

    @MainActor func testOnlyListeningReplacesARecordingOnThePill() throws {
        let pill = LivePill(onPick: { _ in }, onClose: {}, onVoice: { _ in })
        func words() throws -> String { try XCTUnwrap(pill.content?.window?.accessibilityValue() as? String) }
        pill.set(state: "idle", text: "")
        XCTAssertTrue(try words().hasPrefix("idle: Hold Control"))
        let recording = PillHead(eyebrow: "Recording", line: "Choose Meals", steady: true)
        pill.live = true
        pill.carry(recording)
        XCTAssertEqual(try words(), "Recording: Choose Meals")
        for state in ["thinking", "working", "speaking", "error", "idle"] { pill.set(state: state, text: "x"); XCTAssertEqual(try words(), "Recording: Choose Meals", state) }
        pill.set(state: "listening", text: "")
        XCTAssertEqual(try words(), "listening: Listening…")
        pill.set(state: "thinking", text: "")
        XCTAssertEqual(try words(), "Recording: Choose Meals")
        // The tray's own words make way for anything the agent is doing.
        pill.carry(PillHead(eyebrow: "Macros", line: "Pick one"))
        XCTAssertEqual(try words(), "thinking: Thinking…")
        pill.set(state: "idle", text: "Done")
        XCTAssertEqual(try words(), "Macros: Pick one")
    }

    @MainActor func testLiveEndingLeavesThePillToMacrosAndAnAgentPickThenIsAMacrosOne() throws {
        final class Heard { var live: [String] = [], macros: [String] = [] }
        let heard = Heard(), box = UncheckedSendableBox(heard)
        let pill = LivePill(onPick: { box.value.live.append($0) }, onClose: {}, onVoice: { _ in })
        pill.onAgent = { heard.macros.append($0) }
        pill.set(harnesses: [("claude", "Claude Code"), ("codex", "Codex")], selected: "claude")
        pill.live = true
        pill.carry(PillHead(eyebrow: "Macros", line: "Pick one", tools: [.agents]))
        let popup = try XCTUnwrap(Mirror(reflecting: pill).children.first { $0.label == "popup" }?.value as? NSPopUpButton)
        popup.menu?.performActionForItem(at: 1)
        pill.close()
        XCTAssertEqual(pill.content?.window?.accessibilityValue() as? String, "Macros: Pick one")
        popup.menu?.performActionForItem(at: 0)
        XCTAssertEqual(heard.live, ["codex"])
        XCTAssertEqual(heard.macros, ["claude"])
        XCTAssertTrue(popup.itemArray.suffix(2).allSatisfy(\.isHidden), "the voice switch belongs to Live")
    }

    // MARK: Live

    func testLiveSaysWhetherASpokenRequestIsBeingWorkedOn() {
        let live = LiveDomain(speak: SpeakDomain())
        _ = live.register(loop: getpid(), selected: "claude", speak: false)
        func state(_ name: String) { live.handle("live", action: ["sub": "state", "state": name]) { _ in } }
        XCTAssertFalse(live.liveAnswering)
        live.push(["event": "tap"])
        XCTAssertFalse(live.liveAnswering)
        live.push(["event": "utterance", "text": "run my expenses"])
        XCTAssertTrue(live.liveAnswering)
        state("working")
        XCTAssertTrue(live.liveAnswering)
        state("idle")
        XCTAssertFalse(live.liveAnswering)
        live.push(["event": "utterance", "text": "again"])
        state("error")
        XCTAssertFalse(live.liveAnswering)
    }

    // MARK: capture

    func testARecordingAsksForItsSizeAndToLeaveOutThePillOnTheMacRouteOnly() {
        let start: [String: Any] = ["type": "macos_stream", "op": "start", "display": 0, "excludeSelf": true]
        // The recording says the display's own id. `macos stream --display 1` is still the second in the list.
        XCTAssertEqual(StreamDomain.place(of: 7, among: [1, 7], start), 1)
        XCTAssertEqual(StreamDomain.place(of: 1, among: [1, 7], start), 0)
        XCTAssertNil(StreamDomain.place(of: 2, among: [1, 7], start))
        XCTAssertEqual(StreamDomain.place(of: 1, among: [1, 7], ["type": "macos_stream"]), 1)
        XCTAssertNil(StreamDomain.place(of: 7, among: [1, 7], ["type": "macos_stream"]))
        XCTAssertEqual(StreamDomain.place(of: 7, among: [1, 7], ["type": "desktop_stream"]), 1)
        let record: [String: Any] = ["type": "macos_stream", "op": "record", "recordOp": "start", "media": true, "maxLongEdge": 1280, "fps": 5]
        XCTAssertNil(StreamDomain.validationError(start))
        XCTAssertNil(StreamDomain.validationError(record))
        XCTAssertNotNil(StreamDomain.validationError(start.merging(["type": "desktop_stream", "display": 1]) { $1 }), "the neutral route has its own contract")
        XCTAssertNotNil(StreamDomain.validationError(start.merging(["window": 5]) { $1 }.filter { $0.key != "display" }), "a window never shows the pill")
        XCTAssertNotNil(StreamDomain.validationError(record.merging(["excludeSelf": true]) { $1 }))
        XCTAssertNotNil(StreamDomain.validationError(record.merging(["fps": 0]) { $1 }))
        XCTAssertNotNil(StreamDomain.validationError(record.merging(["maxLongEdge": 20_000]) { $1 }))
        XCTAssertNotNil(StreamDomain.validationError(["type": "macos_stream", "op": "start", "fps": 5]))
        XCTAssertTrue(StreamDomain.movieSize(2732, 1774, maxLongEdge: 1366) == (1366, 888))
        XCTAssertTrue(StreamDomain.movieSize(801, 601, maxLongEdge: nil) == (801, 601))
        XCTAssertTrue(StreamDomain.movieSize(800, 600, maxLongEdge: 1366) == (800, 600))
    }

    func testWhatTheTalkKeyHearsIsNotANoteOfAMacrosRecording() {
        let session = MonitorSession(id: "s", instruction: nil, startTime: Date(), scope: .frontmost(), includes: [], excludes: [], tcc: .init(accessibility: false))
        let runtime = MonitorRuntime(session: session, domain: MonitorDomain()), before = MacroMic.shared.talking
        defer { MacroMic.shared.talking = before }
        MacroMic.shared.talking = { true }
        XCTAssertTrue(runtime.hearsNotes, "any other recording hears what it always did")
        runtime.skipTalking = true
        XCTAssertFalse(runtime.hearsNotes)
        MacroMic.shared.talking = { false }
        XCTAssertTrue(runtime.hearsNotes)
    }

    func testTheMicrophoneLevelGoesFromAQuietRoomToALoudVoice() {
        XCTAssertEqual(MacroMic.level(rms: 0), 0)
        XCTAssertEqual(MacroMic.level(rms: 0.001), 0)
        XCTAssertEqual(MacroMic.level(rms: 0.5), 1)
        XCTAssertGreaterThan(MacroMic.level(rms: 0.05), 0.5)
        XCTAssertLessThan(MacroMic.level(rms: 0.01), 0.5)
    }
}
