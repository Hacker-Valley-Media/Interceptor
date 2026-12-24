import Foundation
import Network
import AppKit
import Sparkle

// One-shot OCR child (VisionDomain.recognizeOutOfProcess). It must not take the bridge's locks or start the app.
if CommandLine.arguments.count == 2, CommandLine.arguments[1] == "--vision-text-helper" { VisionDomain.textHelperMain() }

// Keep this descriptor open for the process lifetime. A Sparkle relaunch or
// direct launch must not overwrite the supervised bridge's PID or socket.
guard let bridgeInstanceLockFD = Platform.acquireLifecycleLock(path: Platform.bridgeInstanceLockPath, timeout: 0) else {
    Platform.log("another bridge owns the instance lock, or the lock is unavailable; exiting")
    exit(1)
}
Platform.log("interceptor-bridge starting")
// Lifecycle lock: held from pid publication through the socket bind (released
// after `transport.start()` below) so an exiting older instance's cleanup can
// never interleave with this instance taking ownership of the files.
guard let lifecycleLockFD = Platform.acquireLifecycleLock(timeout: 5.0) else {
    // Another instance is mid-start or mid-cleanup for longer than either
    // ever takes. Starting unguarded would reopen the ownership race; exit
    // non-zero instead so launchd's KeepAlive retries in a few seconds.
    Platform.log("could not acquire the bridge lifecycle lock within 5 s; exiting so launchd retries")
    exit(1)
}
Platform.writePID()

let router = Router()
router.register("desktop", handler: DesktopDomain(router: router))

// expose the router to AppIntents perform() callbacks so declared
// intents can dispatch into the same domain handlers the CLI uses.
GlobalRouterRef.shared = router

// Register all domains
let accessibilityDomain = AccessibilityDomain()
let appsDomain = AppsDomain()
let inputDomain = InputDomain()
let captureDomain = CaptureDomain()
let cameraDomain = CameraDomain()
let speechDomain = SpeechDomain()
// `interceptor macos speak` and the helper side of `interceptor live` (talk key, microphone, pill).
let speakDomain = SpeakDomain()
let liveDomain = LiveDomain(speak: speakDomain)
// The key opens Interceptor Live while live is off, so it is registered at launch.
liveDomain.registerSavedKey()
// `interceptor macro` on the pill: the key that opens the tray, and what a recording or a run says about itself.
let macroDomain = MacroDomain(live: liveDomain)
macroDomain.registerSavedKey()
MacroMic.shared.talking = { liveDomain.talking }
let soundDomain = SoundDomain()
let visionDomain = VisionDomain()
let nlpDomain = NLPDomain()
let intelligenceDomain = IntelligenceDomain()
let sensitiveDomain = SensitiveDomain()
let healthDomain = HealthDomain()
let filesDomain = FilesDomain()
let notificationsDomain = NotificationsDomain()
let clipboardDomain = ClipboardDomain()
let displayDomain = DisplayDomain()
let audioDomain = AudioDomain()
let streamDomain = StreamDomain(router: router)
let monitorDomain = MonitorDomain()
let trustDomain = TrustDomain()
let tccDomain = TccDomain()
let menuDomain = MenuDomain()
let textDomain = TextDomain()
let compoundDomain = CompoundDomain(router: router)

// native filesystem, networking, log, app intent, container, and overlay
// domains. See docs/native/README.md for the full surface.
let overlayDomain = OverlayDomain()
let fsDomain = FsDomain()
let netDomain = NetDomain()
let logDomain = LogDomain()
let intentDomain = IntentDomain()
let containerDomain = ContainerDomain()

// Runtime Agent surface: discover/enable/disable/status for injecting
// the InterceptorAgent dylib into native apps. `macos_native_<cmd>` routes here.
let nativeDomain = NativeDomain()

// VM management. Registered against `vm` so `macos_vm_<verb>`
// actions route here. Lives alongside ContainerDomain (which keeps
// running the existing `macos_container_run` shell-out path).
let vmDomain = VmDomain()

// personal data and distribution domains. Each handler reads
// `action["sub"]` per the dispatch invariant and is registered
// against the two-segment action type `macos_<key>_<verb>` below.
let pdfDomain = PdfDomain()
let detectDomain = DetectDomain()
let translateDomain = TranslateDomain()
let thumbnailDomain = ThumbnailDomain()
let authDomain = AuthDomain()
// issue #244: the secret vault's native pieces (registration box + data
// protection keychain) and the administrator-prompt filler.
let secretsDomain = SecretsDomain()
let authDialogDomain = AuthDialogDomain()
let calendarDomain = CalendarDomain()
let remindersDomain = RemindersDomain()
let contactsDomain = ContactsDomain()
let appIntentDomain = AppIntentDomain()
let photosDomain = PhotosDomain()
let mapsDomain = MapsDomain()
let locationDomain = LocationDomain()
let musicDomain = MusicDomain()
let shareDomain = ShareDomain()

router.register("tree", handler: accessibilityDomain)
router.register("find", handler: accessibilityDomain)
router.register("inspect", handler: accessibilityDomain)
router.register("value", handler: accessibilityDomain)
router.register("action", handler: accessibilityDomain)
router.register("focused", handler: accessibilityDomain)
router.register("windows", handler: accessibilityDomain)
router.register("resize", handler: accessibilityDomain)
router.register("move", handler: accessibilityDomain)
router.register("apps", handler: appsDomain)
router.register("app", handler: appsDomain)
router.register("frontmost", handler: appsDomain)
router.register("click", handler: inputDomain)
router.register("type", handler: inputDomain)
router.register("keys", handler: inputDomain)
router.register("scroll", handler: inputDomain)
router.register("drag", handler: inputDomain)
router.register(InputDomain.browserDomainKey, handler: inputDomain)
router.register("screenshot", handler: captureDomain)
router.register("capture", handler: captureDomain)
router.register("camera", handler: cameraDomain)
router.register("listen", handler: speechDomain)
router.register("vad", handler: speechDomain)
router.register("speak", handler: speakDomain)
router.register("live", handler: liveDomain)
router.register("macro", handler: macroDomain)
router.register("sounds", handler: soundDomain)
router.register("vision", handler: visionDomain)
router.register("nlp", handler: nlpDomain)
router.register("ai", handler: intelligenceDomain)
router.register("sensitive", handler: sensitiveDomain)
router.register("health", handler: healthDomain)
router.register("files", handler: filesDomain)
router.register("notifications", handler: notificationsDomain)
router.register("clipboard", handler: clipboardDomain)
router.register("display", handler: displayDomain)
router.register("audio", handler: audioDomain)
router.register("stream", handler: streamDomain)
router.register("monitor", handler: monitorDomain)
router.register("trust", handler: trustDomain)
router.register("tcc", handler: tccDomain)
router.register("menu", handler: menuDomain)
router.register("text", handler: textDomain)
router.register("compound", handler: compoundDomain)

// register the six new domain prefixes. Wire format is
// `macos_<prefix>_<command>` so e.g. `macos_overlay_start` routes here.
router.register("overlay", handler: overlayDomain)
router.register("fs", handler: fsDomain)
router.register("url", handler: netDomain)
router.register("log", handler: logDomain)
router.register("script", handler: intentDomain)
router.register("intent", handler: intentDomain)
router.register("container", handler: containerDomain)
// Runtime Agent surface: `macos_native_<cmd>` → NativeDomain.
router.register("native", handler: nativeDomain)
// register the new `vm` domain.
router.register("vm", handler: vmDomain)

// register the 14 new domain keys.
router.register("pdf", handler: pdfDomain)
router.register("detect", handler: detectDomain)
router.register("translate", handler: translateDomain)
router.register("thumbnail", handler: thumbnailDomain)
router.register("auth", handler: authDomain)
router.register("secrets", handler: secretsDomain)
router.register("authdialog", handler: authDialogDomain)
router.register("calendar", handler: calendarDomain)
router.register("reminders", handler: remindersDomain)
router.register("contacts", handler: contactsDomain)
router.register("appintent", handler: appIntentDomain)
router.register("photos", handler: photosDomain)
router.register("maps", handler: mapsDomain)
router.register("location", handler: locationDomain)
router.register("music", handler: musicDomain)
router.register("share", handler: shareDomain)

do {
    let transport = try Transport(router: router)
    transport.start()
    Platform.releaseLifecycleLock(lifecycleLockFD)
} catch {
    Platform.log("failed to start transport: \(error)")
    exit(1)
}

Platform.log("interceptor-bridge ready on \(Platform.bridgeSocketPath)")
Platform.emitEvent("bridge_started")

// ensure overlays do not outlive the bridge process. On
// SIGINT/SIGTERM, signal handlers below trigger overlay teardown via a
// stored global reference. `signal()` requires a C-callable function
// pointer that cannot capture Swift state, so the overlayDomain instance
// is exposed through a global variable and dispatched on the main thread
// (overlays are AppKit objects). The per-overlay `timeout_seconds` knob
// + the panic hotkey + the engine-side per-session cleanup are the other
// layers of the safety net.
GlobalOverlayDomainRef.shared = overlayDomain

signal(SIGINT) { _ in
    // A second signal would run this again on another thread, where the main-thread check stops the process with a crash.
    signal(SIGINT, SIG_IGN); signal(SIGTERM, SIG_IGN)
    Platform.log("SIGINT received — shutting down")
    GlobalOverlayDomainRef.shared?.handle("stop", action: ["sub": "stop"]) { _ in }
    // durably persist any buffered monitor events before exit.
    MonitorEventWriter.shared.flush()
    MonitorEventWriter.shared.closeAll()
    Thread.sleep(forTimeInterval: 0.1)
    Platform.cleanup()
    exit(0)
}

signal(SIGTERM) { _ in
    // A second signal would run this again on another thread, where the main-thread check stops the process with a crash.
    signal(SIGINT, SIG_IGN); signal(SIGTERM, SIG_IGN)
    Platform.log("SIGTERM received — shutting down")
    GlobalOverlayDomainRef.shared?.handle("stop", action: ["sub": "stop"]) { _ in }
    // durably persist any buffered monitor events before exit.
    MonitorEventWriter.shared.flush()
    MonitorEventWriter.shared.closeAll()
    Thread.sleep(forTimeInterval: 0.1)
    Platform.cleanup()
    exit(0)
}

// AppKit initialization is required for APIs like NSEvent global monitors, but
// NSApplication.run() exits immediately in our helper context. Keep the helper
// resident on the main run loop instead.
let app = NSApplication.shared
app.setActivationPolicy(.accessory) // No dock icon, no menu bar
notificationsDomain.startNativeResponseObservation()

// Install an NSApplicationDelegate so AppKit's default Apple-Event
// handling routes Sparkle's `kAEQuitApplication` (sent at stage 2 of an
// install) through `applicationShouldTerminate`. Without this, the install
// flow hangs because the bridge never exits to let Sparkle replace the
// bundle. See AppDelegate.swift for the full rationale.
let bridgeAppDelegate = BridgeAppDelegate()
app.delegate = bridgeAppDelegate

// Sparkle auto-update. SUFeedURL + SUPublicEDKey + scheduled-check settings
// live in the bundled Info.plist (see scripts/build-bridge.sh). Holding a
// strong reference here for the lifetime of the process; Sparkle handles its
// own polling, prompts, and the hand-off to the macOS installer for the .pkg.
//
// `sparkleUserDriverDelegate` adopts SPUStandardUserDriverDelegate to
// surface update alerts in front of other apps. Without it, our LSUIElement
// bridge silently shows alerts in the background and the user never sees
// them (Sparkle itself logs an Error-level warning to confirm). See
// SparkleUserDriverDelegate.swift for the full rationale and the gentle-
// reminders contract. Held strongly here so it lives the lifetime of the
// process — Sparkle weakly references its delegate.
let sparkleUpdateState = SparkleUpdateState()
let sparkleUpdaterDelegate = SparkleUpdaterDelegate(updateState: sparkleUpdateState)
let sparkleUserDriverDelegate = SparkleUserDriverDelegate()
let updaterController = SPUStandardUpdaterController(
    startingUpdater: true,
    updaterDelegate: sparkleUpdaterDelegate,
    userDriverDelegate: sparkleUserDriverDelegate
)

// `interceptor macos update *` thin wrapper around SPUUpdater so the CLI
// can drive a user-initiated update check directly. Useful both for agents
// and for verifying the activation-policy dialog path (since automatic
// checks for LSUIElement apps may silently download rather than surface).
let updateDomain = UpdateDomain(updaterController: updaterController, updateState: sparkleUpdateState)
router.register("update", handler: updateDomain)
Platform.log("sparkle updater started; feed: \(updaterController.updater.feedURL?.absoluteString ?? "unset")")

// Extension Fabric: after EVERY built-in domain has registered (so the
// collision check sees the full reserved set, including `update` above), scan
// ~/.interceptor/extensions/*/manifest.json, verify + dlopen each operator-placed
// bridge dylib, and register its prefix. Absent any extension this is a no-op and
// the bridge is exactly the capability-blind host. Failures are isolated + logged.
ExtensionFabric.loadAll(into: router)

// Switched from `RunLoop.main.run()` to `app.run()`.
// `RunLoop.main.run()` only spins the underlying CFRunLoop and does NOT
// invoke NSApplication's Cocoa event loop. That was fine for the bridge
// when no AppKit windows were ever shown (LSUIElement headless daemon
// mode). The moment Sparkle's `SPUStandardUserDriver` puts up its modal
// "A new version of Interceptor is available!" alert window, that window
// needs the full NSApp event pump to receive mouse/keyboard events; under
// `RunLoop.main.run()` the window appears but the main thread doesn't
// process its UI events, so macOS marks the bridge "Not Responding" and
// the user can't click any of the alert's buttons.
//
// `NSApp.run()` invokes `finishLaunching` and starts the standard Cocoa
// event loop. It only returns when the app terminates. With our
// `BridgeAppDelegate.applicationShouldTerminateAfterLastWindowClosed`
// returning `false`, the bridge stays alive after the Sparkle alert is
// dismissed; with `applicationShouldTerminate` running cleanup and
// returning `.terminateNow`, Sparkle's stage-2 quit event lets the install
// proceed cleanly. This also means our SIGINT/SIGTERM signal handlers
// above continue to work — they call `Platform.cleanup()` + `exit(0)`
// before NSApp.run() ever sees them.
app.run()
