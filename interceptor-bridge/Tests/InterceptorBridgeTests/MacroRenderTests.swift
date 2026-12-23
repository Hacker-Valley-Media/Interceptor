// Every face of the macros tray, drawn off screen. Without MACRO_RENDER_DIR it checks that each face
// draws and has a height; with it the pictures are written there to be looked at beside the design.

import AppKit
import XCTest
@testable import interceptor_bridge

@MainActor
final class MacroRenderTests: XCTestCase {
    private let out = ProcessInfo.processInfo.environment["MACRO_RENDER_DIR"]

    private static let repo = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()

    private func picture(_ name: String) -> String? { out.map { $0 + "/pictures/" + name } }

    private func draw(_ name: String, _ head: PillHead, _ face: MacroFace, tray: Bool = true, live: String? = nil, _ fill: (MacroTrayModel) -> Void = { _ in }) throws {
        let model = MacroTrayModel()
        model.face = face
        fill(model)
        // One list at a time: Swift 6.2 gives up on the sum.
        var paths: [String?] = model.rows.map(\.picture)
        paths += model.review?.rows.map(\.step.picture) ?? []
        paths += model.detail?.steps.map(\.picture) ?? []
        paths += model.record?.steps.map { $0.picture?.path } ?? []
        paths += [model.ask?.was?.picture, model.ask?.now?.picture]
        for path in paths.compactMap({ $0 }) { for size: CGFloat in [178, 132, 414, 474, 220] { MacroPictures.keep(MacroPictures.read(path, size), path, size) } }
        let pill = LivePill(onPick: { _ in }, onClose: {}, onVoice: { _ in })
        pill.set(harnesses: [("claude", "Claude Code"), ("codex", "Codex")], selected: "claude")
        let host = MacroTrayHost(model)
        let height = tray ? host.height(for: model.width) : 0
        if tray { XCTAssertGreaterThan(height, 40, name) }
        pill.carry(head, tray: tray ? host : nil, width: tray ? model.width : 580, height: height)
        pill.set(microphone: 0.7)
        if let live { pill.live = true; pill.set(state: live, text: "") }
        let view = try XCTUnwrap(pill.content)
        XCTAssertEqual(view.bounds.height, 50 + height, accuracy: 1, name)
        try save(view, name)
    }

    private func save(_ view: NSView, _ name: String) throws {
        guard let out else { return }
        for _ in 0..<4 { RunLoop.main.run(until: Date().addingTimeInterval(0.15)) }
        view.layoutSubtreeIfNeeded()
        let scale = 2.0
        let rep = try XCTUnwrap(NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: Int(view.bounds.width * scale), pixelsHigh: Int(view.bounds.height * scale), bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0))
        rep.size = view.bounds.size
        view.cacheDisplay(in: view.bounds, to: rep)
        try rep.representation(using: .png, properties: [:])?.write(to: URL(fileURLWithPath: "\(out)/\(name).png"))
    }

    private func read<T: Decodable>(_ type: T.Type, _ json: String) throws -> T { try JSONDecoder().decode(type, from: Data(json.utf8)) }

    func testEveryFaceDraws() throws {
        LiveTheme.brandFolder = Self.repo.appendingPathComponent("assets/brand")
        let done = picture("done.png") ?? "", settings = picture("settings.png") ?? ""
        let rows = try read([MacroRow].self, """
        [{"name":"file-weekly-expenses","title":"File weekly expenses","app":"Harbor","steps":5,"ran":"Ran Friday","picture":"\(done)"},
         {"name":"lock-down-sign-in","title":"Lock down sign-in","app":"Team Settings","steps":2,"ran":"Ran today","picture":"\(settings)"},
         {"name":"get-the-last-invoice","title":"Get the last invoice","app":"Harbor","steps":2,"ran":"Not tried yet","picture":"\(done)"},
         {"name":"notes","title":"Copy the meeting notes","app":"Notes","steps":5,"ran":"Needs a look","bundleId":"com.apple.Notes"}]
        """)
        let steps = ["Type Blue Bottle in Merchant", "Type 18.40 in Amount", "Choose Meals", "Attach the receipt", "Submit the expense"]
        func stepsJSON(_ extra: [Int: String]) -> String { steps.enumerated().map { "{\"n\":\($0 + 1),\"label\":\"\($1)\",\"command\":\"click \\\"button:Submit expense\\\"\",\"ask\":\($0 == 4),\"picture\":\"\(done)\"\(extra[$0 + 1] ?? "")}" }.joined(separator: ",") }
        let inputs = [1: ",\"input\":{\"id\":\"merchant\",\"label\":\"Merchant\",\"value\":\"Blue Bottle\"}", 2: ",\"inputOn\":true,\"input\":{\"id\":\"amount\",\"label\":\"Amount\",\"value\":\"18.40\"}", 3: ",\"said\":\"It's always Meals\""]
        let draft = "{\"id\":\"r1\",\"title\":\"File an expense\",\"name\":\"file-an-expense\",\"by\":\"Claude Code\",\"doneWhen\":\"Sent for approval. Report 2291\",\"steps\":[\(stepsJSON(inputs))"
        let window = MacroWindow(app: "Google Chrome", bundleId: "com.google.Chrome", pid: 9, windowId: 1, title: "New expense - Harbor", bounds: .init(x: 1, y: 1, w: 800, h: 600))
        let other = MacroWindow(app: "Notes", bundleId: "com.apple.Notes", pid: 10, windowId: 2, title: "Meeting", bounds: .init(x: 1, y: 1, w: 800, h: 600))

        // The pill at rest, as Live has it.
        let rest = LivePill(onPick: { _ in }, onClose: {}, onVoice: { _ in })
        rest.set(harnesses: [("claude", "Claude Code"), ("codex", "Codex")], selected: "claude")
        try save(try XCTUnwrap(rest.content), "0-rest")

        try draw("1-macros", MacroHeads.macros(), .macros) { $0.rows = rows; $0.keyboard = true; $0.bytes = 48_211_004; $0.setup.network = true }
        try draw("2-setup", MacroHeads.setup(), .setup) { $0.setup.network = true; $0.more = true; $0.windows = [window, other] }
        try draw("2b-setup-window-video", MacroHeads.setup(), .setup) { $0.setup.source = "window"; $0.setup.keep = "video"; $0.setup.mic = true; $0.windows = [window, other] }
        try draw("2c-setup-wrong-app", MacroHeads.setup(), .setup) { $0.windows = [other, window]; $0.problem = "Google Chrome is not connected to Interceptor. Open it, then record again." }

        func recording(_ phase: String, _ more: String = "") throws -> MacroActivity { try read(MacroActivity.self, "{\"id\":\"r1\",\"kind\":\"recording\",\"pid\":2,\"control\":\"\",\"phase\":\"\(phase)\",\"source\":\"tab\",\"what\":\"Harbor\",\"mic\":true,\"network\":true,\"also\":[],\"startedAt\":1000,\"heldMs\":0,\"steps\":4,\"line\":\"Attach the receipt\"\(more)}") }
        try draw("3-recording", MacroHeads.recording(recording("recording"), now: 42_000, sure: false), .recording, tray: false)
        try draw("3b-recording-paused-discard", MacroHeads.recording(recording("paused", ",\"pausedAt\":42000"), now: 99_000, sure: true), .recording, tray: false)
        try draw("3c-recording-warning", MacroHeads.recording(recording("recording", ",\"warning\":\"Video ends in 1 minute\""), now: 42_000, sure: false), .recording, tray: false)
        try draw("4-review", MacroHeads.review(MacroReview(read(MacroDraft.self, draft + "]}"))), .review) { $0.review = (try? self.read(MacroDraft.self, draft + "]}")).map(MacroReview.init) }
        let slip = draft + ",{\"n\":6,\"label\":\"Type a password in Password\",\"command\":\"\",\"suggest\":[\"drop\"],\"problem\":\"The password was not recorded. Save this login in the vault, or type it yourself when the macro runs.\"}]}"
        try draw("4b-review-problem", MacroHeads.review(MacroReview(read(MacroDraft.self, slip))), .review) { $0.review = (try? self.read(MacroDraft.self, slip)).map(MacroReview.init); $0.problem = "A macro named file-an-expense is already saved. Choose another name." }
        let detail = try read(MacroDetail.self, "{\"name\":\"file-weekly-expenses\",\"title\":\"File weekly expenses\",\"app\":\"Harbor\",\"keep\":\"pictures\",\"lastRecord\":\"4f9c2a71\",\"steps\":[\(stepsJSON(inputs))]}")
        try draw("5-steps", MacroHeads.steps(detail), .steps) { $0.detail = detail; $0.at = 2 }

        func run(_ phase: String, _ more: String = "", step: Int = 5) throws -> MacroActivity { try read(MacroActivity.self, "{\"id\":\"u1\",\"kind\":\"run\",\"pid\":2,\"control\":\"\",\"phase\":\"\(phase)\",\"macro\":\"file-weekly-expenses\",\"title\":\"File weekly expenses\",\"step\":\(step),\"total\":5,\"line\":\"Choose Meals\"\(more)}") }
        func ask(_ kind: String, _ line: String, _ yes: String, _ more: String = "") -> String { ",\"ask\":{\"id\":\"q\",\"kind\":\"\(kind)\",\"line\":\"\(line)\",\"yes\":\"\(yes)\"\(more)}" }
        try draw("6-running", MacroHeads.run(run("running", step: 3)), .running, tray: false)
        try draw("6b-running-paused", MacroHeads.run(run("paused", step: 3)), .running, tray: false)
        let fields = ask("inputs", "File weekly expenses: what's different this time?", "Run", ",\"fields\":[{\"id\":\"amount\",\"label\":\"Amount\",\"value\":\"18.40\"}]")
        try draw("12-live-listening-in-a-run", MacroHeads.run(run("running", step: 3)), .running, tray: false, live: "listening")
        try draw("12b-live-on-macros", MacroHeads.macros(), .macros, live: "idle") { $0.rows = rows; $0.bytes = 48_211_004 }
        try draw("12c-live-listening-macros", MacroHeads.macros(), .macros, live: "listening") { $0.rows = rows; $0.bytes = 48_211_004 }
        try draw("7-ask-inputs", MacroHeads.run(run("starting", fields, step: 0)), .ask) { $0.ask = try? run("starting", fields, step: 0).ask; $0.values = ["amount": "18.40"] }
        let start = ask("start", "Run File weekly expenses?", "Run it", ",\"detail\":\"5 steps in Harbor. It asks before it submits.\"")
        try draw("7b-ask-start", MacroHeads.run(run("starting", start, step: 0)), .ask) { $0.ask = try? run("starting", start, step: 0).ask }
        try draw("7c-ask-step", MacroHeads.run(run("running", ask("step", "Ready to submit $18.40 to Harbor?", "Submit"))), .ask, tray: false)
        try draw("7d-ask-judge", MacroHeads.run(run("running", ask("judge", "Did that do what you wanted?", "Yes, it worked"))), .ask, tray: false)
        let repair = ask("repair", "The button now says \\\"Send for approval\\\"", "Use it and update the macro", ",\"was\":{\"picture\":\"\(picture("was.png") ?? "")\",\"caption\":\"When you recorded it\"},\"now\":{\"picture\":\"\(picture("now.png") ?? "")\",\"caption\":\"Now, same place on the same form\"}")
        try draw("8-changed", MacroHeads.run(run("fixing", repair)), .ask) { $0.ask = try? run("fixing", repair).ask }
        try draw("9-done", MacroHeads.ended(run("done", ",\"tookMs\":9400,\"record\":\"4f9c2a71\"")), .ended, tray: false)
        try draw("9b-stopped", MacroHeads.ended(run("stopped", ",\"tookMs\":5100,\"record\":\"4f9c2a71\"")), .ended, tray: false)

        let net = [4: ("PUT", "/api/receipts", 200), 5: ("POST", "/api/expenses", 201)]
        let kept = steps.enumerated().map { k, words in "{\"n\":\(k + 1),\"at\":\"2026-12-22T21:29:2\(k + 3)-06:00\",\"label\":\"\(words)\",\"where\":\"https://harbor.example/expenses/new\",\"code\":0,\"net\":[\(net[k + 1].map { "{\"method\":\"\($0.0)\",\"url\":\"\($0.1)\",\"status\":\($0.2)}" } ?? "")],\"picture\":{\"path\":\"\(done)\",\"kind\":\"\(k == 1 ? "page" : "window")\",\"w\":1610,\"h\":1080}}" }.joined(separator: ",")
        let record = try read(MacroRecord.self, "{\"id\":\"4f9c2a71\",\"title\":\"File weekly expenses\",\"user\":\"maya\",\"start\":\"2026-12-22T21:29:19-06:00\",\"level\":\"video\",\"result\":\"done\",\"confirmed\":true,\"claim\":\"Sent for approval. Report 2291\",\"sealedAt\":\"2026-12-22T21:29:28-06:00\",\"notSeen\":[\"The window was covered from 0:02 to 0:04, so the video does not show the page then.\"],\"steps\":[\(kept)],\"video\":{\"path\":\"/none.mp4\",\"seconds\":9,\"marks\":[600,2300,4100,5900,7700],\"covered\":[{\"from\":2000,\"to\":4000}]}}")
        try draw("10-proof-video", MacroHeads.proof(record, savedTo: nil), .proof) { $0.show(record) }
        try draw("10b-proof-pictures-changed", MacroHeads.proof(record, savedTo: nil), .proof) { $0.show(record); $0.view = "pictures"; $0.at = 1; $0.verdict = .init(ok: false, changed: [.init(file: "pictures/2.jpg", why: "different")]) }
        try draw("10c-proof-steps", MacroHeads.proof(record, savedTo: nil), .proof) { $0.show(record); $0.view = "steps" }
        try draw("11-saved", MacroHeads.proof(record, savedTo: NSHomeDirectory() + "/.interceptor/proof/file-weekly-expenses-2026-12-22.zip"), .proof, tray: false)
    }
}
