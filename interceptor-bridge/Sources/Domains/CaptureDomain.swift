import Foundation
@preconcurrency import ScreenCaptureKit
import AppKit
import CoreMedia
import CoreGraphics
import UniformTypeIdentifiers
import ImageIO

private let captureImageContext = CIContext()

final class CaptureDomain: DomainHandler, @unchecked Sendable {
    private var activeStream: SCStream?
    // Strong reference to the SCStreamOutput we registered. Apple's
    // SCStream.addStreamOutput(_:type:sampleHandlerQueue:) does NOT
    // strongly retain the output object — when the local var falls out
    // of scope, the output is deallocated and didOutputSampleBuffer
    // never fires. Holding it on the domain keeps the callback alive
    // for the stream's lifetime.
    private var activeOutput: CaptureStreamOutput?
    private var activeDelegate: CaptureStreamDelegateLogger?
    private var latestFrame: Data?
    // Track per-frame metadata so `capture status` can
    // report frame age, and `capture frame` can return bytes/width/height
    // matching ScreenshotDomain's payload shape.
    private var latestFrameSize: CGSize?
    private var latestFrameTimestamp: Date?
    private let lock = NSLock()
    private var neutralCaptureStarting = false
    // Signaled by CaptureStreamOutput.onFrame each time a sample buffer
    // arrives. handleCapture("frame", ...) waits on this so callers don't
    // race the documented gap between SCStream.startCapture's success
    // callback (stream "successfully starts") and the first frame
    // delivery via SCStreamOutput.stream(_:didOutputSampleBuffer:of:).
    // Drained at start so leftover signals from a prior run never short-
    // circuit a fresh wait.
    private let frameReady = DispatchSemaphore(value: 0)
    // Test-only flag treated as "stream active" when activeStream itself
    // is nil. Lets CaptureFrameTimingTests exercise the "stream active
    // but no frame yet" branch without constructing a real SCStream.
    // Never set by production code paths.
    var testForcedActive: Bool = false

    // Test-only injectors mirroring what CaptureStreamOutput would do
    // when ScreenCaptureKit delivers a real sample buffer.
    func _testInjectFrame(_ data: Data) {
        lock.withLock {
            latestFrame = data
            latestFrameSize = Self.decodeJPEGSize(data)
            latestFrameTimestamp = Date()
        }
        frameReady.signal()
    }
    func _testReset() {
        lock.withLock {
            latestFrame = nil
            latestFrameSize = nil
            latestFrameTimestamp = nil
            testForcedActive = false
        }
        while frameReady.wait(timeout: .now()) == .success {}
    }

    /// Decode JPEG dimensions without paying for full pixel
    /// decode. CGImageSource reads the SOI/SOF headers only.
    static func decodeJPEGSize(_ data: Data) -> CGSize? {
        guard let source = CGImageSourceCreateWithData(data as CFData, nil),
              let props = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
              let w = props[kCGImagePropertyPixelWidth] as? Int,
              let h = props[kCGImagePropertyPixelHeight] as? Int else { return nil }
        return CGSize(width: CGFloat(w), height: CGFloat(h))
    }

    func handle(_ command: String, action: [String: Any], completion: @escaping @Sendable ([String: Any]) -> Void) {
        if let failure = DesktopCaptureValidation.validate(action) { completion(failure); return }
        let neutral = (action["type"] as? String)?.hasPrefix("desktop_") == true
        let starting = neutral && command == "capture" && action["sub"] as? String == "start"
        if starting {
            let occupied = lock.withLock { () -> Bool in
                if activeStream != nil || neutralCaptureStarting { return true }
                neutralCaptureStarting = true
                return false
            }
            if occupied { completion(DesktopCaptureValidation.failure("invalid_request", "capture is already active or starting; stop it before selecting another target")); return }
        } else if neutral && command == "capture" && action["sub"] as? String == "stop" && lock.withLock({ neutralCaptureStarting }) {
            completion(DesktopCaptureValidation.failure("resource_limit", "capture start is pending; wait for its reply before stopping")); return
        }
        if neutral && (command == "screenshot" || starting) && !CGPreflightScreenCaptureAccess() {
            if starting { lock.withLock { neutralCaptureStarting = false } }
            completion(DesktopCaptureValidation.failure("permission_required", "Screen Recording permission required; grant it to Interceptor in System Settings")); return
        }
        let originalType = action["type"] as? String ?? ""
        let completion: @Sendable ([String: Any]) -> Void = { [self] result in
            if starting { lock.withLock { neutralCaptureStarting = false } }
            completion(DesktopCaptureValidation.normalize(result, action: ["type": originalType]))
        }
        switch command {
        case "screenshot":
            takeScreenshot(action, completion: completion)
        case "capture":
            handleCapture(action, completion: completion)
        default:
            notImplemented(command, completion: completion)
        }
    }

    func takeScreenshot(
        _ action: [String: Any],
        windowInfo: @escaping @Sendable (CGWindowID) -> [String: Any]? = { id in
            (CGWindowListCopyWindowInfo(.optionIncludingWindow, id) as? [[String: Any]])?.first
        },
        captureWindow: @escaping @Sendable (CGWindowID) -> CGImage? = { id in
            cgsCaptureWindow(windowID: id, options: [.ignoreGlobalClipShape, .bestResolution, .fullSize])
        },
        shareableContent: @escaping @Sendable () async throws -> SCShareableContent = { try await SCShareableContent.current },
        completion: @escaping @Sendable ([String: Any]) -> Void
    ) {
        let appName = action["app"] as? String
        let save = action["save"] as? Bool ?? false
        // WebP added to format union; default jpeg with q80.
        let format = (action["format"] as? String) ?? "jpeg"
        let quality = action["quality"] as? Int ?? 80
        let displayId = action["display"] as? Int
        let windowId = action["window"] as? Int
        let mode = action["mode"] as? String  // "display" forces full-display capture
        let requestedCwd = action["cwd"] as? String
        let region = action["region"].map { $0 as? [String: NSNumber] ?? [:] }
        // A picture of a whole display without this app's own windows (the pill), when asked.
        let excludeSelf = action["excludeSelf"] as? Bool ?? false
        let own: @Sendable (SCShareableContent) -> [SCRunningApplication] = { StreamDomain.ownApplications($0, ["excludeSelf": excludeSelf]) }
        // cap longest edge at this value before encode. Defaults to 1568 —
        // matches Anthropic vision auto-resize ceiling for Sonnet (Opus is 2576). Set to
        // 0 to disable. The default keeps payloads <300 KB on a 1728×1084 display.
        let targetMaxLongEdge: Int = (action["target_max_long_edge"] as? Int) ?? 1568

        Task {
            func capture() async throws -> (CGImage, CGSize)? {
                if mode != "display", let windowId {
                    guard let id = CGWindowID(exactly: windowId), id != kCGNullWindowID,
                          let info = windowInfo(id), info[kCGWindowNumber as String] as? CGWindowID == id else {
                        completion(WireFormat.error("window not found: \(windowId)"))
                        return nil
                    }
                    if let appName, info[kCGWindowOwnerName as String] as? String != appName {
                        completion(WireFormat.error("window \(windowId) does not belong to app: \(appName)"))
                        return nil
                    }
                    if let bounds = info[kCGWindowBounds as String] as? NSDictionary,
                       let frame = CGRect(dictionaryRepresentation: bounds), let image = captureWindow(id) {
                        return (image, frame.size)
                    }
                }

                let content = try await shareableContent()
                var filter: SCContentFilter
                // track the SCWindow / SCDisplay we ended up filtering on so
                // we can compute proper width/height for SCStreamConfiguration. SCK's
                // single-frame capture returns a black/empty buffer for occluded
                // windows when width/height are left at default — Apple's
                // capturing-screen-content-in-macos sample explicitly sets
                // `streamConfig.width = window.frame.width * 2` for window mode.
                var targetWindow: SCWindow? = nil
                var targetDisplay: SCDisplay? = nil

                if mode == "display" {
                    guard let display = content.displays.first(where: { displayId == nil || Int($0.displayID) == displayId }) else {
                        completion(WireFormat.error(displayId.map { "display not found: \($0)" } ?? "no capturable display found"))
                        return nil
                    }
                    filter = SCContentFilter(display: display, excludingApplications: own(content), exceptingWindows: [])
                    targetDisplay = display
                } else if let windowId = windowId {
                    guard let window = content.windows.first(where: { Int($0.windowID) == windowId }) else {
                        completion(WireFormat.error("window not found: \(windowId)"))
                        return nil
                    }
                    if let appName = appName, window.owningApplication?.applicationName != appName {
                        completion(WireFormat.error("window \(windowId) does not belong to app: \(appName)"))
                        return nil
                    }
                    filter = SCContentFilter(desktopIndependentWindow: window)
                    targetWindow = window
                } else if let appName = appName {
                    guard let _ = content.applications.first(where: { $0.applicationName == appName }) else {
                        completion(WireFormat.error("app not found: \(appName)"))
                        return nil
                    }
                    // Pick the largest window owned by the app (skip 0×0 helper windows
                    // and the menu-bar item that some apps register).
                    let appWindows = content.windows
                        .filter { $0.owningApplication?.applicationName == appName }
                        .sorted { ($0.frame.width * $0.frame.height) > ($1.frame.width * $1.frame.height) }
                    guard let chosen = appWindows.first else {
                        completion(WireFormat.error("app has no capturable window: \(appName)"))
                        return nil
                    }
                    filter = SCContentFilter(desktopIndependentWindow: chosen)
                    targetWindow = chosen
                } else if let displayId = displayId {
                    guard let display = content.displays.first(where: { Int($0.displayID) == displayId }) else {
                        completion(WireFormat.error("display not found: \(displayId)"))
                        return nil
                    }
                    filter = SCContentFilter(display: display, excludingApplications: own(content), exceptingWindows: [])
                    targetDisplay = display
                } else {
                    let frontApp = FrontmostResolver.frontmostApplication()
                    if let frontPid = frontApp?.processIdentifier,
                       let _ = content.applications.first(where: { $0.processID == frontPid }),
                       let window = content.windows.filter({ $0.owningApplication?.processID == frontPid && $0.isOnScreen && $0.windowLayer == 0 && $0.frame.width > 0 && $0.frame.height > 0 })
                           .max(by: { $0.frame.width * $0.frame.height < $1.frame.width * $1.frame.height }) {
                        filter = SCContentFilter(desktopIndependentWindow: window)
                        targetWindow = window
                    } else if let display = content.displays.first {
                        filter = SCContentFilter(display: display, excludingApplications: own(content), exceptingWindows: [])
                        targetDisplay = display
                    } else {
                        completion(WireFormat.error("no capturable content found"))
                        return nil
                    }
                }

                // CGS reads the backing store even for occluded or minimized windows.
                // An explicit window already tried it before the scan.
                if windowId == nil, let window = targetWindow, let image = captureWindow(window.windowID) {
                    return (image, window.frame.size)
                }

                // explicit width/height + 2x point→pixel scale.
                // For window capture, SCK needs concrete dimensions or it returns
                // a black buffer for occluded windows. Use the window frame * pixelScale.
                // For display capture, use the display's pixel dimensions.
                let config = SCStreamConfiguration()
                let pixelScale: Int = 2
                if let w = targetWindow {
                    let wpx = max(1, Int(w.frame.width) * pixelScale)
                    let hpx = max(1, Int(w.frame.height) * pixelScale)
                    config.width = wpx
                    config.height = hpx
                    config.scalesToFit = true
                    config.showsCursor = false
                    // queueDepth + minimumFrameInterval don't apply to single-shot
                    // captureSampleBuffer but setting them is harmless.
                    config.queueDepth = 5
                    config.minimumFrameInterval = CMTime(value: 1, timescale: 60)
                    // ignore-shadows + ignore-clipping help on occluded windows
                    // so we get the window's intrinsic content rather than what's on
                    // the visible portion of screen.
                    config.ignoreShadowsSingleWindow = true
                    config.captureResolution = .best
                } else if let d = targetDisplay {
                    config.width = d.width * pixelScale
                    config.height = d.height * pixelScale
                    config.showsCursor = false
                    config.captureResolution = .best
                }
                let sampleBuffer = try await SCScreenshotManager.captureSampleBuffer(contentFilter: filter, configuration: config)
                guard let pixelBuffer = CMSampleBufferGetImageBuffer(sampleBuffer) else {
                    completion(WireFormat.error("failed to get pixel buffer"))
                    return nil
                }
                let ciImage = CIImage(cvPixelBuffer: pixelBuffer)
                guard let image = captureImageContext.createCGImage(ciImage, from: ciImage.extent) else {
                    completion(WireFormat.error("failed to create CGImage"))
                    return nil
                }
                return (image, targetWindow?.frame.size ?? targetDisplay?.frame.size ?? .zero)
            }

            do {
                guard let (image, points) = try await capture() else { return }
                var cgImg = image
                if let region {
                    let pixels = CGSize(width: image.width, height: image.height)
                    guard let rect = Self.cropRect(region, points: points, pixels: pixels),
                          let cropped = image.cropping(to: rect) else {
                        let size = String(format: "%gx%g", points.width, points.height)
                        completion(WireFormat.error("region must be x,y,width,height with a positive size inside the captured image (\(size) points)"))
                        return
                    }
                    cgImg = cropped
                }

                let originalWidth = cgImg.width
                let originalHeight = cgImg.height

                // resize at capture if requested.
                if targetMaxLongEdge > 0 {
                    let longEdge = max(originalWidth, originalHeight)
                    if longEdge > targetMaxLongEdge {
                        let scale = Double(targetMaxLongEdge) / Double(longEdge)
                        let newW = Int(Double(originalWidth) * scale)
                        let newH = Int(Double(originalHeight) * scale)
                        if let resized = Self.resize(cgImage: cgImg, width: newW, height: newH) {
                            cgImg = resized
                        }
                    }
                }

                // encode to png/jpeg/webp via CGImageDestination so we get
                // identical pipelines for all three formats (NSBitmapImageRep does not
                // support WebP).
                guard let data = Self.encode(cgImage: cgImg, format: format, quality: quality) else {
                    // ImageIO reads WebP but has no WebP writer on current macOS.
                    if format == "webp", !((CGImageDestinationCopyTypeIdentifiers() as? [String]) ?? []).contains("org.webmproject.webp") {
                        completion(["success": false, "code": "unsupported_operation", "error": "this macOS has no WebP encoder; use png or jpeg"])
                        return
                    }
                    completion(WireFormat.error("failed to encode image as \(format)"))
                    return
                }

                let mimeType = format == "png" ? "image/png" : (format == "webp" ? "image/webp" : "image/jpeg")
                let ext = format == "png" ? "png" : (format == "webp" ? "webp" : "jpg")

                var payload: [String: Any] = [
                    "format": format, "bytes": data.count,
                    "width": cgImg.width, "height": cgImg.height,
                    "originalWidth": originalWidth, "originalHeight": originalHeight
                ]
                if let region { payload["region"] = region }
                if save {
                    let filename = "interceptor-macos-screenshot-\(Int(Date().timeIntervalSince1970)).\(ext)"
                    let fileURL = try Self.writeWithoutOverwriting(data, to: resolveSaveURL(filename: filename, requestedCwd: requestedCwd))
                    // when save:true, strip dataUrl from the response so
                    // downstream agents don't re-pay for the bytes inline. The filePath is
                    // sufficient — the agent can re-read the file when needed.
                    payload["filePath"] = fileURL.path
                } else {
                    payload["dataUrl"] = "data:\(mimeType);base64,\(data.base64EncodedString())"
                }
                completion(WireFormat.success(payload))
            } catch {
                let errMsg = error.localizedDescription
                if errMsg.contains("3801") || errMsg.contains("declined") {
                    completion(WireFormat.error("Screen Recording permission required: System Settings → Privacy & Security → Screen Recording → Enable Interceptor"))
                } else {
                    completion(WireFormat.error("screenshot failed: \(errMsg)"))
                }
            }
        }
    }

    static func cropRect(_ region: [String: NSNumber], points: CGSize, pixels: CGSize) -> CGRect? {
        guard region.count == 4,
              region.values.allSatisfy({ CFGetTypeID($0) != CFBooleanGetTypeID() && $0.doubleValue.isFinite }),
              let x = region["x"]?.doubleValue, let y = region["y"]?.doubleValue,
              let width = region["width"]?.doubleValue, let height = region["height"]?.doubleValue,
              x >= 0, y >= 0, width > 0, height > 0,
              x + width <= points.width, y + height <= points.height else { return nil }
        let scale = pixels.width / points.width
        // Round outward, allowing for a one-ULP error at pixel boundaries (100 * 1.1 > 110).
        let left = floor((x * scale).nextUp)
        let top = floor((y * scale).nextUp)
        let right = ceil(((x + width) * scale).nextDown)
        let bottom = ceil(((y + height) * scale).nextDown)
        let rect = CGRect(x: left, y: top, width: right - left, height: bottom - top)
        guard !rect.isEmpty, CGRect(origin: .zero, size: pixels).contains(rect) else { return nil }
        return rect
    }

    /// resize a CGImage via CoreGraphics. Bilinear-style filtering at
    /// `.high` interpolation quality. Returns nil on context-creation failure.
    /// Internal-default access so MonitorDomain's frame-capture path can
    /// reuse the same resize helper without duplicating the bitmap pipeline.
    static func resize(cgImage: CGImage, width: Int, height: Int) -> CGImage? {
        guard width > 0, height > 0 else { return nil }
        let bytesPerRow = 0
        let colorSpace = cgImage.colorSpace ?? CGColorSpaceCreateDeviceRGB()
        let bitmapInfo: UInt32 = CGImageAlphaInfo.premultipliedLast.rawValue
        guard let ctx = CGContext(
            data: nil,
            width: width, height: height,
            bitsPerComponent: 8,
            bytesPerRow: bytesPerRow,
            space: colorSpace,
            bitmapInfo: bitmapInfo
        ) else { return nil }
        ctx.interpolationQuality = .high
        ctx.draw(cgImage, in: CGRect(x: 0, y: 0, width: width, height: height))
        return ctx.makeImage()
    }

    /// encode a CGImage to png/jpeg/webp via CGImageDestination.
    /// WebP at q85 by default per academic evidence (ACAD-COMPRESS-BENCH).
    /// Internal-default access so MonitorDomain's frame-capture path can
    /// share this encoder instead of writing PNG via NSBitmapImageRep.
    static func encode(cgImage: CGImage, format: String, quality: Int) -> Data? {
        let utType: UTType
        switch format.lowercased() {
        case "png":  utType = .png
        case "webp":
            if #available(macOS 11.0, *), let webp = UTType("public.webp") ?? UTType("org.webmproject.webp") {
                utType = webp
            } else {
                return nil
            }
        default:     utType = .jpeg
        }

        let mutableData = NSMutableData()
        guard let dest = CGImageDestinationCreateWithData(
            mutableData,
            utType.identifier as CFString,
            1, nil
        ) else { return nil }

        let q = max(0, min(100, quality))
        let opts: [CFString: Any] = [
            kCGImageDestinationLossyCompressionQuality: Float(q) / 100.0
        ]
        CGImageDestinationAddImage(dest, cgImage, opts as CFDictionary)
        guard CGImageDestinationFinalize(dest) else { return nil }
        return mutableData as Data
    }

    /// Two saves in the same second used to share one name and the second replaced
    /// the first (issue #318). The first name is unchanged; a taken name gets -2,
    /// -3, ... before the extension. `.withoutOverwriting` makes the check and the
    /// write one step, so concurrent saves cannot both claim a name.
    static func writeWithoutOverwriting(_ data: Data, to url: URL) throws -> URL {
        let dir = url.deletingLastPathComponent()
        let base = url.deletingPathExtension().lastPathComponent
        let ext = url.pathExtension
        var candidate = url
        for n in 2...1000 {
            do {
                try data.write(to: candidate, options: .withoutOverwriting)
                return candidate
            } catch let error as CocoaError where error.code == .fileWriteFileExists {
                candidate = dir.appendingPathComponent(ext.isEmpty ? "\(base)-\(n)" : "\(base)-\(n).\(ext)", isDirectory: false)
            }
        }
        throw CocoaError(.fileWriteFileExists, userInfo: [NSFilePathErrorKey: url.path])
    }

    private func resolveSaveURL(filename: String, requestedCwd: String?) -> URL {
        let fm = FileManager.default

        let candidateDirs: [URL] = [
            requestedCwd.map { URL(fileURLWithPath: $0, isDirectory: true) },
            fm.urls(for: .downloadsDirectory, in: .userDomainMask).first,
            URL(fileURLWithPath: NSHomeDirectory(), isDirectory: true)
        ].compactMap { $0 }

        for dir in candidateDirs {
            var isDir: ObjCBool = false
            if fm.fileExists(atPath: dir.path, isDirectory: &isDir), isDir.boolValue, fm.isWritableFile(atPath: dir.path) {
                return dir.appendingPathComponent(filename, isDirectory: false)
            }
        }

        return URL(fileURLWithPath: NSTemporaryDirectory(), isDirectory: true)
            .appendingPathComponent(filename, isDirectory: false)
    }

    private func handleCapture(_ action: [String: Any], completion: @escaping @Sendable ([String: Any]) -> Void) {
        let sub = action["sub"] as? String ?? "frame"
        switch sub {
        case "start":
            startContinuousCapture(action, completion: completion)
        case "frame":
            handleFrame(action, completion: completion)
        case "status":
            // Ground-truth state of the continuous-capture
            // pipeline. `active` reflects whether SCStream is registered;
            // `hasFrame` whether the cache holds a sample buffer; and
            // `frameAgeMs` how stale the cached frame is (omitted when
            // hasFrame == false).
            lock.lock()
            let active = (activeStream != nil) || testForcedActive
            let hasFrame = latestFrame != nil
            let ts = latestFrameTimestamp
            lock.unlock()
            var payload: [String: Any] = ["active": active, "hasFrame": hasFrame]
            if let ts = ts {
                payload["frameAgeMs"] = Int(Date().timeIntervalSince(ts) * 1000)
            }
            completion(WireFormat.success(payload))
        case "stop":
            lock.lock()
            activeStream?.stopCapture()
            activeStream = nil
            activeOutput = nil
            activeDelegate = nil
            latestFrame = nil
            latestFrameSize = nil
            latestFrameTimestamp = nil
            lock.unlock()
            completion(WireFormat.success("capture stopped"))
        default:
            notImplemented("capture \(sub)", completion: completion)
        }
    }

    private func handleFrame(_ action: [String: Any], completion: @escaping @Sendable ([String: Any]) -> Void) {
        // Configurable wait window for first-frame delivery. Apple's
        // SCStream.startCapture(completionHandler:) returns when the
        // stream "successfully starts" but the first frame arrives later
        // via SCStreamOutput.stream(_:didOutputSampleBuffer:of:). Empirical
        // measurements on macOS 14 show 1500-2000ms cold-start latency for
        // the first sample buffer; default to 3000ms with --timeout-ms
        // override to match what callers actually need.
        let timeoutMs = action["timeoutMs"] as? Int ?? 3000

        // Fast path: a frame is already buffered.
        lock.lock()
        let streamActive = (activeStream != nil) || testForcedActive
        let bufferedFrame = latestFrame
        let bufferedSize = latestFrameSize
        lock.unlock()

        if let frame = bufferedFrame {
            completion(WireFormat.success(Self.buildFramePayload(frame: frame, size: bufferedSize)))
            return
        }

        // No frame yet. Distinguish "stream not started" from "stream
        // started but the first sample buffer hasn't been delivered."
        if !streamActive {
            completion(WireFormat.error("capture not started — call macos capture start first"))
            return
        }

        // Stream is active. Block briefly waiting for the next frame.
        // Off the caller's queue so the bridge transport stays responsive.
        DispatchQueue.global().async { [weak self] in
            guard let self = self else {
                completion(WireFormat.error("capture domain released"))
                return
            }
            let result = self.frameReady.wait(timeout: .now() + .milliseconds(timeoutMs))
            self.lock.lock()
            let nextFrame = self.latestFrame
            let nextSize = self.latestFrameSize
            self.lock.unlock()
            if let nextFrame = nextFrame {
                completion(WireFormat.success(Self.buildFramePayload(frame: nextFrame, size: nextSize)))
            } else if result == .timedOut {
                completion(WireFormat.error("capture stream active but no frame in \(timeoutMs)ms — increase --timeout-ms or use screenshot instead"))
            } else {
                completion(WireFormat.error("capture stream active but no frame buffered"))
            }
        }
    }

    /// Produce the metadata-rich frame payload that mirrors
    /// ScreenshotDomain's shape (`bytes`/`width`/`height`/`format`/`dataUrl`).
    /// Falls back to JPEG-header decode if a precomputed size isn't cached.
    static func buildFramePayload(frame: Data, size: CGSize?) -> [String: Any] {
        let resolvedSize = size ?? Self.decodeJPEGSize(frame) ?? .zero
        return [
            "dataUrl": "data:image/jpeg;base64,\(frame.base64EncodedString())",
            "bytes":   frame.count,
            "width":   Int(resolvedSize.width),
            "height":  Int(resolvedSize.height),
            "format":  "jpeg"
        ]
    }

    private func startContinuousCapture(_ action: [String: Any], completion: @escaping @Sendable ([String: Any]) -> Void) {
        let appName = action["app"] as? String
        let neutral = action["type"] as? String == "desktop_capture"

        // Drain leftover semaphore signals from a prior run BEFORE
        // entering the async Task, since DispatchSemaphore.wait is
        // unavailable from async contexts under Swift strict concurrency.
        // Also clear any stale frame buffer.
        while frameReady.wait(timeout: .now()) == .success {}
        if !neutral { lock.withLock {
            latestFrame = nil
            latestFrameSize = nil
            latestFrameTimestamp = nil
        } }

        Task {
            var startingStream: SCStream?
            do {
                let content = try await SCShareableContent.current
                let filter: SCContentFilter
                // Track the size of the captured surface so we can set
                // SCStreamConfiguration.width/height. ScreenCaptureKit
                // refuses to deliver sample buffers if those are 0 (the
                // same gotcha the takeScreenshot path already handles).
                var captureWidth: Int = 0
                var captureHeight: Int = 0
                if let appName = appName,
                   let app = content.applications.first(where: { $0.applicationName == appName }),
                   // The app's largest on-screen normal window (as the monitor does): the first listed
                   // window can be an offscreen helper or popup menu that never delivers a frame.
                   let window = content.windows.filter({ $0.owningApplication?.processID == app.processID && $0.isOnScreen && $0.windowLayer == 0 && $0.frame.width > 0 && $0.frame.height > 0 })
                       .max(by: { $0.frame.width * $0.frame.height < $1.frame.width * $1.frame.height }) {
                    // Explicit --app target: capture that app's first
                    // window via desktopIndependentWindow (works reliably
                    // for AppKit apps that own a normal NSWindow).
                    filter = SCContentFilter(desktopIndependentWindow: window)
                    captureWidth = Int(window.frame.width * 2)
                    captureHeight = Int(window.frame.height * 2)
                } else if let display = content.displays.first {
                    if neutral && appName != nil {
                        completion(DesktopCaptureValidation.failure("unsupported_target", "requested app has no capturable window; display fallback refused"))
                        return
                    }
                    // No --app: default to display-mode capture. SCK's
                    // desktopIndependentWindow filter against the
                    // frontmost-app's window silently fails to deliver
                    // frames for many non-AppKit / Electron / terminal-
                    // host apps. Display-mode is universally reliable.
                    filter = SCContentFilter(display: display, excludingApplications: [], exceptingWindows: [])
                    captureWidth = display.width * 2
                    captureHeight = display.height * 2
                } else {
                    completion(WireFormat.error("no capturable content"))
                    return
                }

                if neutral { self.lock.withLock {
                    self.latestFrame = nil
                    self.latestFrameSize = nil
                    self.latestFrameTimestamp = nil
                } }

                let config = SCStreamConfiguration()
                config.minimumFrameInterval = CMTime(value: 1, timescale: 30)
                // Apple's capturing-screen-content-in-macos sample sets
                // these explicitly. Without them SCK silently delivers
                // empty buffers and the output callback never fires.
                if captureWidth > 0 { config.width = captureWidth }
                if captureHeight > 0 { config.height = captureHeight }

                let output = CaptureStreamOutput { [weak self] stream, data in
                    guard let self = self else { return }
                    // Discard late-arriving sample buffers that fire
                    // after capture stop. SCK doesn't always cancel the
                    // delivery queue immediately when stopCapture is
                    // called, and we don't want a stale frame to leak
                    // out of `frame` after the user has stopped.
                    let accepted = self.lock.withLock {
                        if self.activeStream === stream {
                            self.latestFrame = data
                            // Cache the frame's pixel
                            // dimensions and ingest timestamp so handleFrame
                            // can return them in the metadata payload, and
                            // handleCapture("status") can report frame age.
                            self.latestFrameSize = Self.decodeJPEGSize(data)
                            self.latestFrameTimestamp = Date()
                            return true
                        }
                        return false
                    }
                    if accepted { self.frameReady.signal() }
                }

                // Pass a delegate so SCK's stream(_:didStopWithError:),
                // streamDidBecomeActive, and streamDidBecomeInactive
                // surface to stderr instead of vanishing silently. When
                // delegate is nil, SCK can drop the stream after
                // startCapture returns success and we never know.
                let delegate = CaptureStreamDelegateLogger()
                let stream = SCStream(filter: filter, configuration: config, delegate: delegate)
                try stream.addStreamOutput(output, type: .screen, sampleHandlerQueue: DispatchQueue.global())
                startingStream = stream

                // Strong-retain stream, output, AND delegate.
                // SCK's addStreamOutput doesn't keep the output alive,
                // SCStream(... delegate:) holds the delegate weakly per
                // Apple convention, and a deallocated delegate silently
                // kills error reporting.
                self.lock.withLock {
                    self.activeStream = stream
                    self.activeOutput = output
                    self.activeDelegate = delegate
                }
                // Install the exact stream identity before startCapture can
                // deliver its initial frame. A static target may subsequently
                // produce only idle buffers, so that first frame must survive.
                try await stream.startCapture()

                completion(WireFormat.success("continuous capture started"))
            } catch {
                if let startingStream {
                    self.lock.withLock {
                        if self.activeStream === startingStream {
                            self.activeStream = nil
                            self.activeOutput = nil
                            self.activeDelegate = nil
                            self.latestFrame = nil
                            self.latestFrameSize = nil
                            self.latestFrameTimestamp = nil
                        }
                    }
                }
                let msg = error.localizedDescription
                if msg.contains("3801") || msg.contains("declined") {
                    completion(WireFormat.error("Screen Recording permission required"))
                } else {
                    completion(WireFormat.error("capture start failed: \(msg)"))
                }
            }
        }
    }
}

@available(macOS 13.0, *)
final class CaptureStreamOutput: NSObject, SCStreamOutput, @unchecked Sendable {
    private let onFrame: @Sendable (SCStream, Data) -> Void

    init(onFrame: @escaping @Sendable (SCStream, Data) -> Void) {
        self.onFrame = onFrame
    }

    func stream(_ stream: SCStream, didOutputSampleBuffer sampleBuffer: CMSampleBuffer, of type: SCStreamOutputType) {
        guard type == .screen else { return }

        // Per Apple's SCFrameStatus docs, SCK delivers buffers with one
        // of: complete, idle, blank, started, suspended, stopped. Only
        // .complete (and rarely .started) carries actual pixel data.
        // Static windows / unchanged display frames arrive as .idle —
        // the imageBuffer may be empty or absent. We must read the
        // status from the sample-buffer attachments and skip non-data
        // frames; otherwise we'd block forever on a stream whose only
        // delivery is .idle.
        if let attachmentsArray = CMSampleBufferGetSampleAttachmentsArray(sampleBuffer, createIfNecessary: false) as? [[SCStreamFrameInfo: Any]],
           let attachments = attachmentsArray.first,
           let statusRawValue = attachments[.status] as? Int,
           let status = SCFrameStatus(rawValue: statusRawValue),
           status != .complete {
            // Frame is metadata-only (idle/blank/started/suspended/stopped).
            // Skip silently; the next .complete frame will drive onFrame.
            return
        }

        guard let imageBuffer = CMSampleBufferGetImageBuffer(sampleBuffer) else { return }
        let ciImage = CIImage(cvPixelBuffer: imageBuffer)
        let width = CVPixelBufferGetWidth(imageBuffer)
        let height = CVPixelBufferGetHeight(imageBuffer)
        if let cgImage = captureImageContext.createCGImage(ciImage, from: CGRect(x: 0, y: 0, width: width, height: height)) {
            let rep = NSBitmapImageRep(cgImage: cgImage)
            if let data = rep.representation(using: .jpeg, properties: [.compressionFactor: 0.5]) {
                onFrame(stream, data)
            }
        }
    }
}

// SCStreamDelegate logger. Surfaces SCK lifecycle errors that would
// otherwise vanish when delegate=nil. didStopWithError fires when
// ScreenCaptureKit kills the stream after startCapture returned
// success — this is the normal failure path for permission revocations,
// content-filter mismatches, and frame-delivery deadlocks.
@available(macOS 13.0, *)
final class CaptureStreamDelegateLogger: NSObject, SCStreamDelegate, @unchecked Sendable {
    func stream(_ stream: SCStream, didStopWithError error: Error) {
        Platform.log("SCK stream stopped with error: \(error.localizedDescription)")
    }

    func streamDidBecomeActive(_ stream: SCStream) {
        Platform.log("SCK stream became active")
    }

    func streamDidBecomeInactive(_ stream: SCStream) {
        Platform.log("SCK stream became inactive")
    }
}
