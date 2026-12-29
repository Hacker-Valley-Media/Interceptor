// `interceptor live` and `interceptor macos speak`: the parts that need no microphone, no
// hot key and no speaker. The live checks for those run against the installed build.

import XCTest
import Carbon
import AVFoundation
@testable import interceptor_bridge

final class LiveDomainTests: XCTestCase {
    // MARK: talk key

    func testControlSpaceParses() {
        let combo = LiveKeyCombo.parse("ctrl+space")
        XCTAssertEqual(combo?.keyCode, 49)
        XCTAssertEqual(combo?.carbonModifiers, UInt32(controlKey))
        XCTAssertEqual(combo?.label, "ctrl+space")
    }

    func testAliasesAndOrderNormalize() {
        let combo = LiveKeyCombo.parse("Shift + Control + Space")
        XCTAssertEqual(combo?.carbonModifiers, UInt32(controlKey | shiftKey))
        XCTAssertEqual(combo?.label, "ctrl+shift+space")
        XCTAssertEqual(LiveKeyCombo.parse("alt+cmd+k")?.label, "option+cmd+k")
    }

    func testFunctionKeyNeedsNoModifier() {
        XCTAssertEqual(LiveKeyCombo.parse("f5")?.keyCode, 96)
        XCTAssertEqual(LiveKeyCombo.parse("f5")?.carbonModifiers, 0)
    }

    func testBareKeysAndNonsenseAreRefused() {
        // A bare Space as the talk key would take the space bar away from every app.
        XCTAssertNil(LiveKeyCombo.parse("space"))
        XCTAssertNil(LiveKeyCombo.parse("a"))
        XCTAssertNil(LiveKeyCombo.parse("ctrl+"))
        XCTAssertNil(LiveKeyCombo.parse("ctrl+ctrl+space"))
        XCTAssertNil(LiveKeyCombo.parse("hyper+space"))
        XCTAssertNil(LiveKeyCombo.parse(""))
    }

    func testSystemOwnsACombinationOnlyWithItsShortcutOnAndTwoLayouts() {
        // 61 is macOS's "Select next source in Input menu": Control+Option+Space. 60 is Control+Space.
        let both: [String: Any] = ["60": ["enabled": true], "61": ["enabled": true]]
        let onlyPrevious: [String: Any] = ["60": ["enabled": true], "61": ["enabled": false]]
        XCTAssertTrue(LiveKeyCombo.systemOwns("ctrl+option+space", symbolicHotKeys: both, inputSources: 2))
        XCTAssertFalse(LiveKeyCombo.systemOwns("ctrl+option+space", symbolicHotKeys: both, inputSources: 1))
        XCTAssertFalse(LiveKeyCombo.systemOwns("ctrl+option+space", symbolicHotKeys: onlyPrevious, inputSources: 3))
        XCTAssertTrue(LiveKeyCombo.systemOwns("ctrl+space", symbolicHotKeys: onlyPrevious, inputSources: 3))
        // No entry is the system default, which is on.
        XCTAssertTrue(LiveKeyCombo.systemOwns("ctrl+option+space", symbolicHotKeys: [:], inputSources: 2))
        XCTAssertTrue(LiveKeyCombo.systemOwns("ctrl+option+space", symbolicHotKeys: nil, inputSources: 2))
        // A plist read gives the flag back as a number.
        XCTAssertFalse(LiveKeyCombo.systemOwns("ctrl+option+space", symbolicHotKeys: ["61": ["enabled": NSNumber(value: 0)]], inputSources: 2))
        // macOS has no claim on any other combination.
        XCTAssertFalse(LiveKeyCombo.systemOwns("ctrl+shift+space", symbolicHotKeys: both, inputSources: 2))
        XCTAssertEqual(LiveKeyCombo.controlOptionSpace, "ctrl+option+space")
    }

    // MARK: what a press and a release mean

    private let t0 = Date(timeIntervalSince1970: 1_000)
    private func at(_ seconds: TimeInterval) -> Date { t0.addingTimeInterval(seconds) }

    func testAHoldBeginsAndSendsOnRelease() {
        var gesture = LiveKeyGesture(window: 0.5)
        XCTAssertEqual(gesture.press(at(0)), .begin)
        XCTAssertEqual(gesture.release(at(2.4)), .send(since: at(0), handsFree: false))
        // Nothing is left over: the next press is a new start.
        XCTAssertEqual(gesture.press(at(5)), .begin)
    }

    func testAQuickTapStopsTheAgentAndKeepsListeningOnlyForTheWindow() {
        var gesture = LiveKeyGesture(window: 0.5)
        XCTAssertEqual(gesture.press(at(0)), .begin)
        XCTAssertEqual(gesture.release(at(0.1)), .tap(until: at(0.6)))
        // No second press: what was heard is thrown away.
        XCTAssertEqual(gesture.expire(), .discard)
        XCTAssertEqual(gesture.expire(), .ignore)
        XCTAssertFalse(gesture.handsFree)
        XCTAssertEqual(gesture.press(at(3)), .begin)
    }

    func testPressingTwiceListensWithTheKeyLetGoUntilTheNextPress() {
        var gesture = LiveKeyGesture(window: 0.5)
        XCTAssertEqual(gesture.press(at(0)), .begin)
        XCTAssertEqual(gesture.release(at(0.1)), .tap(until: at(0.6)))
        XCTAssertEqual(gesture.press(at(0.3)), .latch)
        XCTAssertTrue(gesture.handsFree)
        // Letting go of the second press changes nothing, and neither does the timer.
        XCTAssertEqual(gesture.release(at(0.4)), .ignore)
        XCTAssertEqual(gesture.expire(), .ignore)
        XCTAssertTrue(gesture.handsFree)
        // The next press sends everything since the first press. Its own release means nothing.
        XCTAssertEqual(gesture.press(at(9)), .send(since: at(0), handsFree: true))
        XCTAssertEqual(gesture.release(at(9.1)), .ignore)
        XCTAssertFalse(gesture.handsFree)
        XCTAssertEqual(gesture.press(at(12)), .begin)
    }

    func testPressingTwiceAndKeepingTheSecondPressDownIsAHold() {
        var gesture = LiveKeyGesture(window: 0.5)
        _ = gesture.press(at(0))
        _ = gesture.release(at(0.1))
        XCTAssertEqual(gesture.press(at(0.3)), .latch)
        // Held well past a tap, then let go: it sends, as any hold does.
        XCTAssertEqual(gesture.release(at(4)), .send(since: at(0), handsFree: false))
        XCTAssertFalse(gesture.handsFree)
    }

    func testASecondPressAfterTheWindowIsJustANewPress() {
        var gesture = LiveKeyGesture(window: 0.5)
        _ = gesture.press(at(0))
        XCTAssertEqual(gesture.release(at(0.1)), .tap(until: at(0.6)))
        // The timer is late, the press is later still: not a double press.
        XCTAssertEqual(gesture.press(at(0.9)), .begin)
        XCTAssertEqual(gesture.expire(), .ignore)
        XCTAssertEqual(gesture.release(at(3)), .send(since: at(0.9), handsFree: false))
    }

    func testAReleaseWithNothingStartedAndAResetMeanNothing() {
        var gesture = LiveKeyGesture(window: 0.5)
        // The release of the press that opened Interceptor Live while it was off.
        XCTAssertEqual(gesture.release(at(0.2)), .ignore)
        _ = gesture.press(at(1))
        // Listening hit its time limit while the key was still down.
        gesture.reset()
        XCTAssertEqual(gesture.release(at(60)), .ignore)
        XCTAssertEqual(gesture.expire(), .ignore)
    }

    func testTheDoublePressWindowIsBounded() {
        XCTAssertGreaterThanOrEqual(LiveDomain.doublePressSeconds, 0.25)
        XCTAssertLessThanOrEqual(LiveDomain.doublePressSeconds, 0.6)
    }

    // MARK: what was heard, and the event queue

    func testTranscriptKeepsWhatWasSaidBeforeAPause() {
        // On-device recognition restarts its text after each phrase. Without the joining, a
        // long request with two pauses comes back as only its last few words.
        var transcript = LiveTranscript()
        transcript.take("Open the", endsUtterance: false)
        transcript.take("Open the weather page for Lisbon in a new tab", endsUtterance: true)
        transcript.take("Then", endsUtterance: false)
        transcript.take("Then read me tomorrow\u{2019}s forecast", endsUtterance: true)
        transcript.take("And", endsUtterance: false)
        transcript.take("And close it", endsUtterance: false)
        XCTAssertEqual(transcript.committed.count, 2)
        XCTAssertEqual(transcript.sentence, "Open the weather page for Lisbon in a new tab Then read me tomorrow\u{2019}s forecast And close it")
    }

    func testTranscriptTreatsATailRevisionAsTheSamePhrase() {
        var transcript = LiveTranscript()
        transcript.take("The lighthouse schedul", endsUtterance: true)
        transcript.take("The lighthouse schedule.", endsUtterance: false)
        XCTAssertTrue(transcript.committed.isEmpty)
        XCTAssertEqual(transcript.sentence, "The lighthouse schedule.")
    }

    func testTranscriptWithoutABoundaryJustFollowsTheRecognizer() {
        // A server-side request keeps rewriting one growing text; nothing is committed early.
        var transcript = LiveTranscript()
        transcript.take("turn on", endsUtterance: false)
        transcript.take("turn in the dark", endsUtterance: false)
        transcript.take("Turn on dark mode in Settings.", endsUtterance: false)
        XCTAssertEqual(transcript.sentence, "Turn on dark mode in Settings.")
    }

    func testTranscriptIgnoresAnEmptyFinal() {
        var transcript = LiveTranscript()
        transcript.take(" open my calendar ", endsUtterance: true)
        transcript.take("", endsUtterance: true)
        XCTAssertEqual(transcript.sentence, "open my calendar")
        XCTAssertEqual(LiveTranscript().sentence, "")
    }

    func testKeyCapsReadLikeTheKeyboard() async {
        let caps = await MainActor.run { (LivePill.keyCaps("ctrl+space"), LivePill.keyCaps("ctrl+shift+space"), LivePill.keyCaps("f5"), LivePill.defaultText("idle", key: "ctrl+space")) }
        XCTAssertEqual(caps.0, "Control+Space")
        XCTAssertEqual(caps.1, "Control+Shift+Space")
        XCTAssertEqual(caps.2, "F5")
        XCTAssertEqual(caps.3, "Hold Control+Space or press twice")
    }

    func testQueueKeepsOrderAndDropsTheOldestPastTheLimit() {
        var queue = LiveEventQueue()
        XCTAssertNil(queue.pop())
        for index in 0..<(LiveEventQueue.limit + 3) { queue.push(["n": index]) }
        XCTAssertEqual(queue.events.count, LiveEventQueue.limit)
        XCTAssertEqual(queue.pop()?["n"] as? Int, 3)
        XCTAssertEqual(queue.pop()?["n"] as? Int, 4)
    }

    func testATapTakesBackWhatWasSaidAndNotYetPickedUp() {
        var queue = LiveEventQueue()
        queue.push(["event": "harness", "id": "codex"])
        queue.push(["event": "utterance", "text": "open the page"])
        queue.push(["event": "tap"])
        queue.push(["event": "tap"])
        // The request is gone, one stop is left, and the agent the person picked is still there.
        XCTAssertEqual(queue.events.map { $0["event"] as? String }, ["harness", "tap"])
        queue.push(["event": "utterance", "text": "a new request"])
        XCTAssertEqual(queue.events.map { $0["event"] as? String }, ["harness", "tap", "utterance"])
    }

    func testAChangeOfAgentTakesBackWhatWasSaidToTheOldOne() {
        var queue = LiveEventQueue()
        queue.push(["event": "utterance", "text": "said to the first agent", "agent": "claude"])
        queue.push(["event": "voice", "enabled": false])
        queue.push(["event": "harness", "id": "codex"])
        XCTAssertEqual(queue.events.map { $0["event"] as? String }, ["voice", "harness"])
        queue.push(["event": "utterance", "text": "said to the new one", "agent": "codex"])
        XCTAssertEqual(queue.events.map { $0["event"] as? String }, ["voice", "harness", "utterance"])
    }

    func testTheSameAgentChosenAgainTakesNothingBack() {
        var queue = LiveEventQueue()
        queue.push(["event": "utterance", "text": "said while it was starting", "agent": "claude"])
        queue.push(["event": "harness", "id": "claude"])
        XCTAssertEqual(queue.events.map { $0["event"] as? String }, ["utterance", "harness"])
        // Away and back: what was said before the first change is still taken back.
        queue.push(["event": "harness", "id": "codex"])
        queue.push(["event": "harness", "id": "claude"])
        XCTAssertEqual(queue.events.map { $0["event"] as? String }, ["harness", "harness", "harness"])
    }

    func testAChoiceThePersonMadeIsNeverTheEventDropped() {
        var queue = LiveEventQueue()
        queue.push(["event": "harness", "id": "codex"])
        queue.push(["event": "voice", "enabled": false])
        for index in 0..<(LiveEventQueue.limit + 4) { queue.push(["event": "utterance", "text": "request \(index)"]) }
        XCTAssertEqual(queue.events.count, LiveEventQueue.limit)
        XCTAssertEqual(queue.pop()?["id"] as? String, "codex")
        XCTAssertEqual(queue.pop()?["enabled"] as? Bool, false)
        // What was dropped is the oldest requests, and the newest is still last.
        XCTAssertEqual(queue.events.last?["text"] as? String, "request \(LiveEventQueue.limit + 3)")
    }

    func testHarnessListShape() {
        XCTAssertEqual(LiveDomain.harnessList(nil)?.count, 0)
        XCTAssertEqual(LiveDomain.harnessList([["id": "claude", "label": "Claude Code"]])?.first?.id, "claude")
        XCTAssertNil(LiveDomain.harnessList([["id": "claude"]]))
        XCTAssertNil(LiveDomain.harnessList("claude"))
        XCTAssertNil(LiveDomain.harnessList([["id": "", "label": "x"]]))
    }

    // MARK: the domain without a microphone

    private func call(_ domain: DomainHandler, _ command: String, _ action: [String: Any]) -> [String: Any] {
        let holder = TestResultHolder()
        let done = expectation(description: command)
        domain.handle(command, action: action) { response in holder.set(response); done.fulfill() }
        wait(for: [done], timeout: 10)
        return holder.value
    }

    func testNextBeforeStartSaysLiveIsNotStarted() {
        let live = LiveDomain(speak: SpeakDomain())
        let reply = call(live, "live", ["sub": "next", "timeoutMs": 100])
        XCTAssertEqual(reply["success"] as? Bool, false)
        XCTAssertEqual(reply["code"] as? String, "not_started")
    }

    func testStatusBeforeStartIsInactive() {
        let reply = call(LiveDomain(speak: SpeakDomain()), "live", [:])
        XCTAssertEqual((reply["data"] as? [String: Any])?["active"] as? Bool, false)
    }

    func testStatusSaysWhetherRepliesAreSpokenAndFollowsThePillsSwitch() {
        let live = LiveDomain(speak: SpeakDomain())
        let speaks = { (self.call(live, "live", [:])["data"] as? [String: Any])?["speak"] as? Bool }
        XCTAssertEqual(speaks(), true)
        live.voiceSwitched(false)
        XCTAssertEqual(speaks(), false)
        live.voiceSwitched(true)
        XCTAssertEqual(speaks(), true)
    }

    func testChoosingTheSameAgentAgainStopsNothing() {
        let live = LiveDomain(speak: SpeakDomain())
        let stops = { Mirror(reflecting: live).children.first { $0.label == "stopCount" }?.value as? Int ?? -1 }
        live.picked("claude")
        let before = stops()
        live.picked("claude")
        XCTAssertEqual(stops(), before)
        XCTAssertEqual((call(live, "live", [:])["data"] as? [String: Any])?["selected"] as? String, "claude")
        live.picked("codex")
        XCTAssertEqual(stops(), before + 1)
        live.picked("claude")
        XCTAssertEqual(stops(), before + 2)
    }

    func testStatusSaysWhenThePersonLastStoppedSomething() {
        let live = LiveDomain(speak: SpeakDomain())
        let stoppedAt = { (self.call(live, "live", [:])["data"] as? [String: Any])?["stoppedAt"] as? UInt64 ?? .max }
        XCTAssertEqual(stoppedAt(), 0)
        _ = live.register(loop: getpid(), selected: "claude", speak: true)
        live.picked("claude")
        XCTAssertEqual(stoppedAt(), 0, "a new loop and the same agent chosen again stop nothing")
        let asked = LiveDomain.clock()
        live.tapped()
        let tapped = stoppedAt()
        XCTAssertGreaterThanOrEqual(tapped, asked)
        live.picked("codex")
        XCTAssertGreaterThanOrEqual(stoppedAt(), tapped)
    }

    func testWordsBelongToTheAgentTheMicrophoneOpenedFor() {
        let live = LiveDomain(speak: SpeakDomain())
        live.picked("claude")
        live.captureBegan()
        XCTAssertEqual(live.captureEnded()?.agent, "claude")

        // Changed while it was being said: nobody gets it, also not after coming back.
        live.captureBegan()
        live.picked("codex")
        XCTAssertNil(live.captureEnded())
        live.captureBegan()
        live.picked("claude")
        live.picked("codex")
        XCTAssertNil(live.captureEnded())

        // Pressing twice is a tap and then hands-free listening in the same capture: it is sent.
        live.captureBegan()
        live.tapped()
        XCTAssertEqual(live.captureEnded()?.agent, "codex")
        // But not when the agent was changed during it, before the tap or after.
        live.captureBegan()
        live.tapped()
        live.picked("claude")
        XCTAssertNil(live.captureEnded())
        live.captureBegan()
        live.picked("codex")
        live.tapped()
        XCTAssertNil(live.captureEnded())
        // The same agent chosen again changes nothing.
        live.captureBegan()
        live.picked("codex")
        XCTAssertEqual(live.captureEnded()?.agent, "codex")
    }

    func testALoopThatRegistersAgainKeepsWhatThePersonChoseMeanwhile() {
        let live = LiveDomain(speak: SpeakDomain())
        let first = live.register(loop: getpid(), selected: "codex", speak: true)
        XCTAssertEqual(first.selected, "codex")
        XCTAssertTrue(first.speak)
        live.picked("gemini")
        live.voiceSwitched(false)
        // The answer was lost, so the loop asks again with what it knew.
        let again = live.register(loop: getpid(), selected: "codex", speak: true)
        XCTAssertEqual(again.selected, "gemini")
        XCTAssertFalse(again.speak)
        let status = call(live, "live", [:])["data"] as? [String: Any]
        XCTAssertEqual(status?["selected"] as? String, "gemini")
        XCTAssertEqual(status?["speak"] as? Bool, false)
        // A loop from 2.1.33 does not read the answer, so the pill shows what that loop does.
        let older = live.register(loop: getpid(), selected: "codex", speak: true, readsAnswer: false)
        XCTAssertEqual(older.selected, "codex")
        XCTAssertTrue(older.speak)
        // Another loop brings its own, and gets nothing that was said to this one.
        live.push(["event": "utterance", "text": "hello", "agent": "codex"])
        let stops = { Mirror(reflecting: live).children.first { $0.label == "stopCount" }?.value as? Int ?? -1 }
        let before = stops()
        let other = live.register(loop: getppid(), selected: "claude", speak: true)
        // Words the microphone heard before that, recognized only now, are not for the new loop either.
        XCTAssertGreaterThan(stops(), before)
        XCTAssertFalse(live.push(["event": "utterance", "text": "late", "agent": "claude"], unlessStoppedSince: before))
        XCTAssertEqual(other.selected, "claude")
        XCTAssertTrue(other.speak)
        XCTAssertEqual((call(live, "live", [:])["data"] as? [String: Any])?["queued"] as? Int, 0)
    }

    func testRegisteringAgainDropsNothingAndSaysWhichChoicesStillWait() {
        let live = LiveDomain(speak: SpeakDomain())
        /// Everything the loop would read next.
        let waiting = { () -> [String] in
            var kinds: [String] = []
            while let kind = (self.call(live, "live", ["sub": "next", "timeoutMs": 100])["data"] as? [String: Any])?["event"] as? String, kind != "timeout" { kinds.append(kind) }
            return kinds
        }
        XCTAssertEqual(live.register(loop: getpid(), selected: "codex", speak: true).waiting, [])
        live.picked("gemini")
        live.voiceSwitched(false)
        live.push(["event": "tap"])
        live.push(["event": "utterance", "text": "hello", "agent": "gemini"])
        live.push(["event": "quit"])
        // The first of these answers can be lost too: the second says the same.
        for _ in 1...2 { XCTAssertEqual(live.register(loop: getpid(), selected: "codex", speak: true).waiting, ["harness", "voice"]) }
        XCTAssertEqual(waiting(), ["harness", "voice", "tap", "utterance", "quit"])

        // Read, or gone with a poll nobody was waiting for any more: the answer is all there is.
        let after = live.register(loop: getpid(), selected: "codex", speak: true)
        XCTAssertEqual(after.waiting, [])
        XCTAssertEqual(after.selected, "gemini")
        XCTAssertFalse(after.speak)
    }

    /// Never shown. The row is chosen the way AppKit does it, through the menu item's action.
    func testThePillPassesOnEveryAgentPickAlsoTheOneItShows() async {
        await MainActor.run {
            final class Heard: @unchecked Sendable { var picks: [String] = []; var voice: [Bool] = [] }
            let heard = Heard()
            let pill = LivePill(onPick: { heard.picks.append($0) }, onClose: {}, onVoice: { heard.voice.append($0) })
            pill.set(harnesses: [("claude", "Claude Code"), ("codex", "Codex")], selected: "claude")
            guard let popup = Mirror(reflecting: pill).children.first(where: { $0.label == "popup" })?.value as? NSPopUpButton else { return XCTFail("the pill has no dropdown") }
            for id in ["claude", "codex", "codex", LivePill.voiceID, "claude"] {
                guard let row = popup.itemArray.firstIndex(where: { $0.representedObject as? String == id }) else { return XCTFail("no row for (id)") }
                popup.menu?.performActionForItem(at: row)
            }
            XCTAssertEqual(heard.picks, ["claude", "codex", "codex", "claude"])
            XCTAssertEqual(heard.voice, [false])
        }
    }

    /// Live says why an agent cannot be used, and beside it is the one button that helps. Nothing is opened here.
    @MainActor func testTheButtonForWhatOnlyThePersonCanDoOpensItAndTellsTheLoopOnceItIsDone() throws {
        let live = LiveDomain(speak: SpeakDomain()), real = (LiveDomain.open, LiveDomain.met)
        defer { (LiveDomain.open, LiveDomain.met) = real }
        var opened: [LiveNeed] = [], done = false
        LiveDomain.open = { opened.append($0) }
        LiveDomain.met = { _ in done }
        _ = live.register(loop: getpid(), selected: "claude-desktop", speak: true)
        let pill = LivePill(onPick: { _ in }, onClose: {}, onVoice: { _ in })
        pill.set(harnesses: [("claude-desktop", "Claude")], selected: "claude-desktop")
        pill.live = true
        pill.onNeed = { live.needed($0) }
        func button(_ label: String) -> PillChip? {
            func find(_ view: NSView) -> PillChip? {
                if let chip = view as? PillChip, chip.accessibilityLabel() == label, !chip.isHidden { return chip }
                return view.subviews.lazy.compactMap(find).first
            }
            return pill.content.flatMap(find)
        }
        let queued = { (self.call(live, "live", [:])["data"] as? [String: Any])?["queued"] as? Int }
        for (need, label, text) in [(LiveNeed.claude, "Open Claude", "Claude isn't open"), (.accessibility, "Open Settings", "To use Claude, turn on interceptor-bridge")] {
            pill.set(state: "error", text: text, need: need)
            try XCTUnwrap(button(label)).performClick(nil)
        }
        XCTAssertNil(button("Open Claude"), "one at a time")
        XCTAssertEqual(opened, [.claude, .accessibility])
        // Anything else Live says takes the button away.
        pill.set(state: "thinking", text: "Starting Claude…")
        XCTAssertNil(button("Open Settings"))
        RunLoop.main.run(until: Date().addingTimeInterval(0.2))
        XCTAssertEqual(queued(), 0, "not done yet")
        done = true
        RunLoop.main.run(until: Date().addingTimeInterval(1.5))
        XCTAssertEqual(queued(), 1, "once, for the last one pressed")
        XCTAssertEqual((call(live, "live", ["sub": "next", "timeoutMs": 100])["data"] as? [String: Any])?["event"] as? String, "button")
    }

    func testBadKeyStateAndFeedAreRefusedWithTheFix() {
        let live = LiveDomain(speak: SpeakDomain())
        XCTAssertEqual(call(live, "live", ["sub": "start", "key": "space"])["error"] as? String, "space is not a key combination; use one such as ctrl+option+space, ctrl+shift+space or f6")
        XCTAssertTrue((call(live, "live", ["sub": "state", "state": "dancing"])["error"] as? String ?? "").contains("idle"))
        XCTAssertTrue((call(live, "live", ["sub": "feed", "path": "relative.wav"])["error"] as? String ?? "").contains("absolute path"))
        XCTAssertTrue((call(live, "live", ["sub": "sing"])["error"] as? String ?? "").contains("not a live command"))
    }

    // MARK: the shortcut that opens Interceptor Live

    func testTheSavedKeyAndWhetherItOpensLiveAreReadFromTheSettingsFile() {
        let read = { (json: String?) in LiveDomain.savedKey(in: json?.data(using: .utf8)) }
        // Nothing saved: the default key, and it opens Interceptor Live.
        for nothing in [nil, "{}", "not json", #"{"live":{}}"#, #"{"live":{"key":""}}"#] {
            XCTAssertNil(read(nothing).key)
            XCTAssertTrue(read(nothing).opens)
        }
        XCTAssertEqual(read(#"{"defaultContext":"work","live":{"key":"f6","speak":false}}"#).key, "f6")
        XCTAssertTrue(read(#"{"live":{"key":"f6"}}"#).opens)
        XCTAssertFalse(read(#"{"live":{"openKey":false}}"#).opens)
        XCTAssertNil(read(#"{"live":{"openKey":false}}"#).key)
        // An earlier build saved a combination here. It no longer means anything: the key opens it.
        XCTAssertTrue(read(#"{"live":{"openKey":"ctrl+option+f9"}}"#).opens)
    }

    func testTheKeyOpensLiveThroughTheLoginShellInteractive() {
        XCTAssertEqual(LiveDomain.openCommand(shell: "/bin/zsh", cliInstalled: true, errorFile: "/tmp/e.err"),
                       ["/bin/zsh", "-ilc", "exec /usr/local/bin/interceptor live start 2>'/tmp/e.err'"])
        // No login shell on record: zsh, the Mac's default. No pkg install: whatever is on PATH.
        XCTAssertEqual(LiveDomain.openCommand(shell: "", cliInstalled: false, errorFile: "/tmp/e.err"),
                       ["/bin/zsh", "-ilc", "exec interceptor live start 2>'/tmp/e.err'"])
        XCTAssertEqual(LiveDomain.openCommand(shell: "/opt/homebrew/bin/fish", cliInstalled: true, errorFile: "/tmp/e.err").first, "/opt/homebrew/bin/fish")
    }

    func testTheReasonShownIsTheLastErrorLine() {
        XCTAssertEqual(LiveDomain.lastError(in: "note: something\nerror: no supported agent is installed; install one of: Claude Code\n"), "no supported agent is installed; install one of: Claude Code")
        XCTAssertEqual(LiveDomain.lastError(in: "error: first\nerror: second\n"), "second")
        XCTAssertEqual(LiveDomain.lastError(in: "zsh: no job control in this shell\n"), "")
        XCTAssertEqual(LiveDomain.lastError(in: ""), "")
        XCTAssertEqual(LiveDomain.lastError(in: "error: " + String(repeating: "x", count: 500)).count, 200)
    }

    func testKeyChecksAnswerWithTheSavedSpellingOrTheFix() {
        let live = LiveDomain(speak: SpeakDomain())
        XCTAssertEqual((call(live, "live", ["sub": "checkkey", "key": "Control + Option + Space"])["data"] as? [String: Any])?["key"] as? String, "ctrl+option+space")
        XCTAssertEqual(call(live, "live", ["sub": "checkkey", "key": "banana"])["error"] as? String, "banana is not a key combination; use one such as ctrl+option+space, ctrl+shift+space or f6")
        XCTAssertTrue((call(live, "live", ["sub": "checkkey", "key": ""])["error"] as? String ?? "").hasPrefix("that is not a key combination"))
        XCTAssertEqual((call(live, "live", [:])["data"] as? [String: Any])?["openKey"] as? String, "")
    }

    // MARK: speak

    func testSpeakValidation() {
        XCTAssertNil(SpeakDomain.validationError(text: "Done.", rate: nil))
        XCTAssertNil(SpeakDomain.validationError(text: "Done.", rate: 0.5))
        XCTAssertNotNil(SpeakDomain.validationError(text: nil, rate: nil))
        XCTAssertNotNil(SpeakDomain.validationError(text: "   ", rate: nil))
        XCTAssertNotNil(SpeakDomain.validationError(text: String(repeating: "a", count: SpeakDomain.maxCharacters + 1), rate: nil))
        XCTAssertNotNil(SpeakDomain.validationError(text: "Done.", rate: 1.5))
        XCTAssertNotNil(SpeakDomain.validationError(text: "Done.", rate: 0))
    }

    func testSpeakRefusesEmptyTextAndUnknownVerbsWithoutSpeaking() {
        let speak = SpeakDomain()
        XCTAssertEqual(call(speak, "speak", ["sub": "say", "text": ""])["error"] as? String, "speak needs text")
        XCTAssertTrue((call(speak, "speak", ["sub": "say", "text": "Done.", "voice": "No Such Voice 9000"])["error"] as? String ?? "").contains("no voice named"))
        XCTAssertTrue((call(speak, "speak", ["sub": "shout"])["error"] as? String ?? "").contains("not a speak command"))
    }

    func testVoicesListsTheSystemVoices() {
        let reply = call(SpeakDomain(), "speak", ["sub": "voices", "all": true])
        let voices = (reply["data"] as? [String: Any])?["voices"] as? [[String: Any]] ?? []
        XCTAssertFalse(voices.isEmpty)
        XCTAssertNotNil(voices.first?["name"] as? String)
    }

    // MARK: found in review

    func testAShortcutThePersonMovedToOtherKeysNoLongerTakesOurs() {
        // Saved parameters are the character, the key code (49 is Space) and the modifier mask.
        let asShipped: [String: Any] = ["61": ["enabled": NSNumber(value: 1), "value": ["parameters": [NSNumber(value: 32), NSNumber(value: 49), NSNumber(value: 786_432)]]]]
        let moved: [String: Any] = ["61": ["enabled": NSNumber(value: 1), "value": ["parameters": [NSNumber(value: 105), NSNumber(value: 34), NSNumber(value: 1_572_864)]]]]
        XCTAssertTrue(LiveKeyCombo.systemOwns("ctrl+option+space", symbolicHotKeys: asShipped, inputSources: 2))
        XCTAssertFalse(LiveKeyCombo.systemOwns("ctrl+option+space", symbolicHotKeys: moved, inputSources: 2))
    }

    func testAProcessIsKnownByWhenItStartedNotOnlyByItsNumber() {
        let mine = LiveDomain.processStart(getpid())
        XCTAssertNotNil(mine)
        XCTAssertEqual(mine, LiveDomain.processStart(getpid()))
        XCTAssertNotEqual(mine, LiveDomain.processStart(1))
        XCTAssertNil(LiveDomain.processStart(0))
        XCTAssertNil(LiveDomain.processStart(-5))
        // No process has this number: the largest pid macOS gives out is 99998.
        XCTAssertNil(LiveDomain.processStart(4_000_000))
    }

    func testEachCaptureKeepsItsOwnRecordingAndAThrownAwayOneIsDeleted() throws {
        let microphone = try XCTUnwrap(AVAudioFormat(standardFormatWithSampleRate: 48_000, channels: 1))
        let first = try XCTUnwrap(LiveAudioKeeper(from: microphone))
        let second = try XCTUnwrap(LiveAudioKeeper(from: microphone))
        XCTAssertNotEqual(first.url, second.url)
        XCTAssertTrue(first.url.lastPathComponent.hasPrefix("hold-"))
        let buffer = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: microphone, frameCapacity: 4_800))
        buffer.frameLength = 4_800
        first.write(buffer)
        second.write(buffer)
        // Starting a second capture leaves the first one's recording alone.
        let kept = try XCTUnwrap(first.finish())
        XCTAssertEqual(kept, first.url.path)
        XCTAssertTrue(FileManager.default.fileExists(atPath: kept))
        second.abandon()
        XCTAssertFalse(FileManager.default.fileExists(atPath: second.url.path))
        XCTAssertTrue(FileManager.default.fileExists(atPath: kept))
        // A capture that recorded nothing leaves no file behind.
        let empty = try XCTUnwrap(LiveAudioKeeper(from: microphone))
        XCTAssertNil(empty.finish())
        XCTAssertFalse(FileManager.default.fileExists(atPath: empty.url.path))
        try FileManager.default.removeItem(atPath: kept)
    }
}
