import CoreGraphics
import ImageIO
import XCTest
@testable import interceptor_bridge

final class ScreenshotRegionTests: XCTestCase {
    private let points = CGSize(width: 100, height: 60)
    private let pixels = CGSize(width: 200, height: 120)
    private let region: [String: NSNumber] = ["x": 10, "y": 4, "width": 30, "height": 12]

    func testPointScaleUsesImageWidthAndRoundsFractionalEdgesOutward() {
        let full: [String: NSNumber] = ["x": 0, "y": 0, "width": 100, "height": 60]
        XCTAssertEqual(CaptureDomain.cropRect(full, points: points, pixels: pixels), CGRect(origin: .zero, size: pixels))
        let scaled = CGSize(width: 110, height: 66)
        XCTAssertEqual(CaptureDomain.cropRect(full, points: points, pixels: scaled), CGRect(origin: .zero, size: scaled))
        XCTAssertEqual(CaptureDomain.cropRect(region, points: points, pixels: points), CGRect(x: 10, y: 4, width: 30, height: 12))
        XCTAssertEqual(CaptureDomain.cropRect(region, points: points, pixels: pixels), CGRect(x: 20, y: 8, width: 60, height: 24))
        let fractional: [String: NSNumber] = ["x": 1.5, "y": 2.5, "width": 3, "height": 1]
        XCTAssertEqual(CaptureDomain.cropRect(fractional, points: points, pixels: CGSize(width: 150, height: 90)),
                       CGRect(x: 2, y: 3, width: 5, height: 3))
        let corner: [String: NSNumber] = ["x": 99.75, "y": 59.75, "width": 0.25, "height": 0.25]
        XCTAssertEqual(CaptureDomain.cropRect(corner, points: points, pixels: pixels), CGRect(x: 199, y: 119, width: 1, height: 1))
        let edge: [String: NSNumber] = ["x": 99.9, "y": 59.9, "width": 0.1, "height": 0.1]
        XCTAssertEqual(CaptureDomain.cropRect(edge, points: points, pixels: pixels), CGRect(x: 199, y: 119, width: 1, height: 1))
    }

    func testRejectsMissingNonNumericNonFiniteNegativeEmptyAndOutOfBoundsRegions() {
        for key in region.keys {
            let invalid: [NSNumber?] = [nil, true, -1, NSNumber(value: Double.nan), NSNumber(value: Double.infinity),
                                        NSNumber(value: -Double.infinity), NSNumber(value: Double.greatestFiniteMagnitude)]
            for value in invalid + (["width", "height"].contains(key) ? [0] : []) {
                var bad = region
                bad[key] = value
                XCTAssertNil(CaptureDomain.cropRect(bad, points: points, pixels: pixels), "\(key) = \(String(describing: value))")
            }
        }
        for (key, value) in ["x": 70.01, "y": 48.01, "width": 90.01, "height": 56.01] {
            var bad = region
            bad[key] = NSNumber(value: value)
            XCTAssertNil(CaptureDomain.cropRect(bad, points: points, pixels: pixels), key)
        }
        XCTAssertNil(CaptureDomain.cropRect(region, points: .zero, pixels: pixels))
        XCTAssertNil(CaptureDomain.cropRect(region, points: points, pixels: .zero))
    }

    // A red stripe at the top and blue below make a reversed y axis visible in the encoded image.
    private func image() throws -> CGImage {
        let context = try XCTUnwrap(CGContext(data: nil, width: 200, height: 120, bitsPerComponent: 8, bytesPerRow: 0,
                                              space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue))
        context.setFillColor(red: 0, green: 0, blue: 1, alpha: 1)
        context.fill(CGRect(origin: .zero, size: pixels))
        context.setFillColor(red: 1, green: 0, blue: 0, alpha: 1)
        context.fill(CGRect(x: 0, y: 80, width: 200, height: 40))
        return try XCTUnwrap(context.makeImage())
    }

    private func screenshot(_ options: [String: Any], image: CGImage? = nil, expectScan: Bool = false) -> [String: Any] {
        let done = expectation(description: "screenshot")
        let holder = TestResultHolder()
        let action = ["window": 42, "format": "png"].merging(options) { _, new in new }
        let display = action["mode"] as? String == "display"
        CaptureDomain().takeScreenshot(action, windowInfo: { id in
            XCTAssertFalse(display)
            guard id == 42 else { return nil }
            return [kCGWindowNumber as String: id, kCGWindowOwnerName as String: "Fixture",
                    kCGWindowBounds as String: CGRect(x: -500, y: 300, width: 100, height: 60).dictionaryRepresentation]
        }, captureWindow: { id in
            XCTAssertEqual(id, 42)
            return image
        }, shareableContent: {
            XCTAssertTrue(expectScan, "Direct capture must skip the full scan")
            throw NSError(domain: "test", code: 1, userInfo: [NSLocalizedDescriptionKey: "scan reached"])
        }) {
            holder.set($0)
            done.fulfill()
        }
        wait(for: [done], timeout: 3)
        return holder.value
    }

    func testWindowValidationAndFallback() {
        for id in [-1, 0, 99, Int.max] {
            XCTAssertEqual(screenshot(["window": id])["error"] as? String, "window not found: \(id)")
        }
        XCTAssertEqual(screenshot(["app": "Other"])["error"] as? String, "window 42 does not belong to app: Other")
        XCTAssertEqual(screenshot([:], expectScan: true)["error"] as? String, "screenshot failed: scan reached")
        XCTAssertEqual(screenshot(["mode": "display"], expectScan: true)["error"] as? String, "screenshot failed: scan reached")
    }

    func testDirectWindowPreservesUncroppedBytesAndFields() throws {
        let image = try image()
        let encoded = try XCTUnwrap(CaptureDomain.encode(cgImage: image, format: "png", quality: 80))
        let payload = try XCTUnwrap(screenshot(["app": "Fixture"], image: image)["data"] as? [String: Any])
        let expected: [String: Any] = ["width": 200, "height": 120, "originalWidth": 200, "originalHeight": 120,
                                       "format": "png", "bytes": encoded.count, "dataUrl": "data:image/png;base64," + encoded.base64EncodedString()]
        XCTAssertEqual(payload as NSDictionary, expected as NSDictionary)
    }

    func testCropBeforeResizeAndSave() throws {
        let image = try image()
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: false)
        defer { try? FileManager.default.removeItem(at: dir) }
        let options: [String: Any] = ["region": region, "target_max_long_edge": 30, "save": true, "cwd": dir.path]
        let payload = try XCTUnwrap(screenshot(options, image: image)["data"] as? [String: Any])
        XCTAssertEqual(payload["region"] as? [String: NSNumber], region)
        XCTAssertEqual(payload["originalWidth"] as? Int, 60)
        XCTAssertEqual(payload["originalHeight"] as? Int, 24)
        XCTAssertEqual(payload["width"] as? Int, 30)
        XCTAssertEqual(payload["height"] as? Int, 12)
        XCTAssertNil(payload["dataUrl"])
        let file = URL(fileURLWithPath: try XCTUnwrap(payload["filePath"] as? String))
        let data = try Data(contentsOf: file)
        XCTAssertEqual(payload["bytes"] as? Int, data.count)
        let source = try XCTUnwrap(CGImageSourceCreateWithData(data as CFData, nil))
        let decoded = try XCTUnwrap(CGImageSourceCreateImageAtIndex(source, 0, nil))
        XCTAssertEqual(decoded.width, 30)
        XCTAssertEqual(decoded.height, 12)
        let context = try XCTUnwrap(CGContext(data: nil, width: 1, height: 1, bitsPerComponent: 8, bytesPerRow: 4,
                                              space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue))
        context.draw(decoded, in: CGRect(x: 0, y: 0, width: 1, height: 1))
        let rgba = try XCTUnwrap(context.data).assumingMemoryBound(to: UInt8.self)
        XCTAssertGreaterThan(rgba[0], rgba[2])
    }

    func testMalformedRegionNeverReturnsAnUncroppedImage() throws {
        let image = try image()
        let malformed: [Any] = [NSNull(), "10,4,30,12", ["width": 3], ["x": "0", "y": 0, "width": 1, "height": 1],
                                ["x": 0, "y": 0, "width": 101, "height": 60]]
        for value in malformed {
            let result = screenshot(["region": value], image: image)
            XCTAssertEqual(result["success"] as? Bool, false)
            XCTAssertEqual(result["error"] as? String, "region must be x,y,width,height with a positive size inside the captured image (100x60 points)")
            XCTAssertNil(result["data"])
        }
    }
}
