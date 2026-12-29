import XCTest
import Foundation
import Darwin
@preconcurrency import ScreenCaptureKit
@testable import interceptor_bridge

/// A stream that is never started: it notes each change of its settings and takes no film.
private final class NotingStream: SCStream, @unchecked Sendable {
    private let lock = NSLock()
    private var noted: [String] = []
    var changes: [String] { lock.withLock { noted } }
    override func updateConfiguration(_ it: SCStreamConfiguration, completionHandler: (((any Error)?) -> Void)? = nil) {
        lock.withLock { noted.append("\(it.width)x\(it.height) 1/\(it.minimumFrameInterval.timescale) audio \(it.capturesAudio)") }
        completionHandler?(nil)
    }
    override func addRecordingOutput(_ output: SCRecordingOutput) throws { throw NSError(domain: "fixture", code: 1) }
}

final class StreamMediaOutputTests: XCTestCase {
    func testTheStreamHasItsOwnSettingsAgainAfterAFilmWithOneChange() throws {
        let own = SCStreamConfiguration()
        (own.width, own.height, own.minimumFrameInterval, own.capturesAudio) = (2560, 1440, CMTime(value: 1, timescale: 30), false)
        for audio in ["none", "system"] {
            let stream = NotingStream(filter: SCContentFilter(), configuration: own, delegate: nil)
            let ended = expectation(description: "the film has ended"), answered = expectation(description: "and is answered")
            let film = try StreamMediaRecording(sid: "s", audio: audio, source: [:], stream: stream, configuration: own, size: (1280, 720),
                                                interval: CMTime(value: 1, timescale: 10), isCurrent: { true }, onResolved: { ended.fulfill() })
            film.begin { result in XCTAssertEqual(result["success"] as? Bool, false); answered.fulfill() }
            wait(for: [ended, answered], timeout: 10)
            XCTAssertEqual(stream.changes, ["1280x720 1/10 audio \(audio == "system")", "2560x1440 1/30 audio false"])
        }
        XCTAssertEqual([own.width, own.height, Int(own.minimumFrameInterval.timescale)], [2560, 1440, 30])
    }
    func testACopyOfTheSettingsHasAllThatAStreamSets() {
        let it = SCStreamConfiguration()
        (it.width, it.height, it.minimumFrameInterval, it.queueDepth) = (640, 360, CMTime(value: 1, timescale: 7), 5)
        (it.pixelFormat, it.showsCursor, it.capturesAudio) = (kCVPixelFormatType_32BGRA, false, true)
        let copy = StreamMediaRecording.copy(it)
        XCTAssertFalse(copy === it)
        XCTAssertEqual([copy.width, copy.height, copy.queueDepth, Int(copy.minimumFrameInterval.timescale)], [640, 360, 5, 7])
        XCTAssertEqual(copy.pixelFormat, it.pixelFormat); XCTAssertFalse(copy.showsCursor); XCTAssertTrue(copy.capturesAudio)
    }
    private func ownedDirectory() throws -> URL {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("interceptor-stream-output-unit-" + UUID().uuidString)
        try FileManager.default.createDirectory(at: url, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
        return url
    }
    func testSharedWriterReadsBackExactPrivateArtifactAndRefusesOverwrite() throws {
        let root = try ownedDirectory(); defer { try? FileManager.default.removeItem(at: root) }
        let url = root.appendingPathComponent("owned.fixture"), bytes = Data("actual artifact fixture 🙂".utf8)
        let output = try PhotosDomain.Output(url.path)
        XCTAssertTrue(output.append(bytes)); XCTAssertEqual(try output.finish(), bytes.count)
        XCTAssertEqual(try Data(contentsOf: url), bytes)
        XCTAssertThrowsError(try PhotosDomain.Output(url.path))
        XCTAssertEqual(try Data(contentsOf: url), bytes)
        let permissions = try FileManager.default.attributesOfItem(atPath: url.path)[.posixPermissions] as? NSNumber
        XCTAssertEqual(permissions?.intValue, 0o600)
    }
    func testSharedWriterRefusesReplacementAndAdditionalLinksAtFinalization() throws {
        for linked in [true, false] {
            let root = try ownedDirectory(); defer { try? FileManager.default.removeItem(at: root) }
            let path = root.appendingPathComponent("owned.fixture").path, output = try PhotosDomain.Output(path)
            XCTAssertTrue(output.append(Data("original".utf8)))
            if linked { XCTAssertEqual(link(path, root.appendingPathComponent("extra.fixture").path), 0) }
            else {
                XCTAssertEqual(unlink(path), 0)
                try Data("replacement".utf8).write(to: URL(fileURLWithPath: path))
            }
            XCTAssertThrowsError(try output.finish())
            XCTAssertEqual(try String(contentsOfFile: path, encoding: .utf8), linked ? "original" : "replacement")
        }
    }
}
