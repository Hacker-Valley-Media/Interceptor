import AppKit

/// What macros put in the pill's row in place of Live's own status: a dot, words, buttons on the
/// right and, for a run, a line of steps. Plain values, so the same row is not drawn twice and a
/// button is not replaced while the mouse is down on it.
struct PillHead: Equatable, Sendable {
    enum Tone: Sendable { case quiet, info, good, ask, rec }
    enum Style: Sendable { case plain, main, stop, sure }
    enum Tool: Equatable, Sendable {
        /// The agent dropdown: the same one Live has, and the same setting.
        case agents
        case icon(String, label: String, action: String)
        /// A sign, not a button: what is recorded and what is on.
        case sign(String, label: String, tone: Tone)
        case text(String, icon: String = "", action: String, style: Style)
        /// The microphone, with how loud it is.
        case microphone
    }
    struct Progress: Equatable, Sendable { var step: Int; var total: Int; var waiting: Bool }

    var eyebrow: String
    var time = ""
    var after = ""
    var line: String
    /// Said before the line, in gold: the video is about to end.
    var warning = ""
    var dim = false
    var tone = Tone.quiet
    var pulse = false
    var tools: [Tool] = []
    var progress: Progress?
    /// Live's own status does not replace it; only "Listening…" does.
    var steady = false

    /// The state in words, for VoiceOver.
    var spoken: String { ([eyebrow, after].filter { !$0.isEmpty }.joined(separator: ", ")) + ": " + (warning.isEmpty ? "" : warning + ". ") + line }

    static func color(_ tone: Tone) -> NSColor {
        switch tone {
        case .quiet: return LiveTheme.muted
        case .info: return LiveTheme.info
        case .good: return LiveTheme.green
        case .ask: return LiveTheme.gold
        case .rec: return LiveTheme.color(0xff3b30)
        }
    }
}

/// The line icons of the approved design, drawn from their own paths.
enum PillIcon {
    private static let shapes = [
        "tab": #"<rect x="3" y="5" width="18" height="14" rx="2.5"/><path d="M3 9.5h18M6 7.3h.01M8.4 7.3h.01"/>"#,
        "window": #"<path d="M8 8V6.5A1.5 1.5 0 0 1 9.5 5h9A1.5 1.5 0 0 1 20 6.500v7a1.5 1.5 0 0 1-1.500 1.500H17"/><rect x="4" y="9" width="12" height="10" rx="1.5"/>"#,
        "screen": #"<rect x="3" y="4.5" width="18" height="12" rx="2"/><path d="M9 20h6M12 16.500V20"/>"#,
        "mic": #"<rect x="9" y="3.5" width="6" height="11" rx="3"/><path d="M5.500 11.500a6.500 6.500 0 0 0 13 0M12 18v2.500"/>"#,
        "network": #"<path d="M7 17V6M7 6 3.800 9.200M7 6l3.200 3.200M17 7v11M17 18l-3.200-3.200M17 18l3.200-3.200"/>"#,
        "more": #"<path d="M5.500 12h.01M12 12h.01M18.500 12h.01" stroke-width="2.8"/>"#,
        "play": #"<path d="M8 5.200v13.600L19 12z" fill="COLOR" stroke="none"/>"#,
        "pause": #"<path d="M8.500 6v12M15.500 6v12" stroke-width="3"/>"#,
        "stop": #"<rect x="6.5" y="6.5" width="11" height="11" rx="2" fill="COLOR" stroke="none"/>"#,
        "x": #"<path d="m7 7 10 10M17 7 7 17"/>"#,
        "grid": #"<rect x="4" y="4" width="6.5" height="6.5" rx="1.8"/><rect x="13.5" y="4" width="6.5" height="6.5" rx="1.8"/><rect x="4" y="13.5" width="6.5" height="6.5" rx="1.8"/><rect x="13.5" y="13.5" width="6.5" height="6.5" rx="1.8"/>"#,
        "check": #"<path d="m5 12.500 4.500 4.500L19 7.500" stroke-width="2.2"/>"#,
        "lock": #"<rect x="5.5" y="10.5" width="13" height="9" rx="2"/><path d="M8.500 10.500V8a3.500 3.500 0 0 1 7 0v2.500"/>"#,
        "ask": #"<path d="M9 9a3 3 0 1 1 4.200 2.750c-.8.350-1.200.9-1.200 1.750M12 17h.01"/><circle cx="12" cy="12" r="9"/>"#,
        "back": #"<path d="m14 7-5 5 5 5"/>"#,
        "down": #"<path d="m7 10 5 5 5-5"/>"#,
        // Not in the prototype, drawn in the same line: throw away, and the four extras.
        "discard": #"<path d="M5 7.500h14M10 7.500V5h4v2.500M7 7.500l.8 11.500h8.400L17 7.500"/>"#,
        "clipboard": #"<rect x="6" y="5" width="12" height="15" rx="2"/><path d="M9.500 5V3.500h5V5M9.500 11h5M9.500 15h5"/>"#,
        "files": #"<path d="M6 3.500h7.500L18 8v12.500H6zM13 3.500V8.500h5"/>"#,
        "notifications": #"<path d="M6.500 16.500V11a5.500 5.500 0 0 1 11 0v5.500l1.500 1.500H5zM10.500 20.500h3"/>"#,
        "console": #"<rect x="3" y="4.5" width="18" height="15" rx="2"/><path d="m7 9.500 3 2.500-3 2.500M12.500 15h4"/>"#,
    ]
    @MainActor private static var known: [String: NSImage] = [:]

    @MainActor static func image(_ name: String, size: CGFloat, color: NSColor = .black, stroke: Double = 1.7) -> NSImage {
        let rgb = color.usingColorSpace(.sRGB) ?? .black
        let hex = String(format: "#%02x%02x%02x", Int(rgb.redComponent * 255 + 0.5), Int(rgb.greenComponent * 255 + 0.5), Int(rgb.blueComponent * 255 + 0.5))
        let key = "\(name) \(size) \(hex) \(stroke)"
        if let image = known[key] { return image }
        let shape = (shapes[name] ?? "").replacingOccurrences(of: "COLOR", with: hex)
        let svg = "<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"24\" height=\"24\" viewBox=\"0 0 24 24\" fill=\"none\" stroke=\"\(hex)\" stroke-width=\"\(stroke)\" stroke-linecap=\"round\" stroke-linejoin=\"round\">\(shape)</svg>"
        let image = NSImage(data: Data(svg.utf8)) ?? NSImage()
        image.size = NSSize(width: size, height: size)
        known[key] = image
        return image
    }

    static var names: [String] { shapes.keys.sorted() }
}

/// A button in the pill's row: round with an icon, or wide with words.
final class PillChip: NSButton {
    private let icon: String, words: String, style: PillHead.Style
    private let run: () -> Void
    private var over = false

    init(icon: String = "", words: String = "", label: String, style: PillHead.Style = .plain, run: @escaping () -> Void) {
        self.icon = icon; self.words = words; self.style = style; self.run = run
        super.init(frame: NSRect(x: 0, y: 0, width: 28, height: 28))
        if !words.isEmpty { frame.size.width = ceil(Self.text(words).size().width) + 24 + (icon.isEmpty ? 0 : 21) }
        isBordered = false
        title = ""
        target = self
        action = #selector(pressed)
        toolTip = words.isEmpty ? label : nil
        setAccessibilityLabel(label)
        if style == .main { keyEquivalent = "\r" }
    }
    required init?(coder: NSCoder) { nil }

    @objc private func pressed() { run() }

    private static func text(_ words: String) -> NSAttributedString {
        NSAttributedString(string: words, attributes: [.font: LiveTheme.label(11.5), .foregroundColor: LiveTheme.light])
    }

    // A control in a window that is not key gets the click only if it takes the first mouse, and
    // one reached by Tab only if it says so: macOS leaves buttons out unless a setting is on.
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    override var canBecomeKeyView: Bool { !isHidden && isEnabled }
    override var acceptsFirstResponder: Bool { true }
    override var mouseDownCanMoveWindow: Bool { false }

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        trackingAreas.forEach(removeTrackingArea)
        addTrackingArea(NSTrackingArea(rect: bounds, options: [.mouseEnteredAndExited, .activeAlways, .inVisibleRect], owner: self))
    }
    override func mouseEntered(with event: NSEvent) { over = true; needsDisplay = true }
    override func mouseExited(with event: NSEvent) { over = false; needsDisplay = true }

    override var focusRingMaskBounds: NSRect { bounds }
    override func drawFocusRingMask() { NSBezierPath(roundedRect: bounds, xRadius: 14, yRadius: 14).fill() }

    override func draw(_ dirtyRect: NSRect) {
        let fill: NSColor
        switch style {
        case .plain, .sure: fill = over ? LiveTheme.color(0x3a4459) : LiveTheme.raised
        case .main: fill = over ? LiveTheme.color(0x1f69ff) : LiveTheme.blue
        case .stop: fill = over ? LiveTheme.color(0xff1f1f) : LiveTheme.red
        }
        fill.setFill()
        NSBezierPath(roundedRect: bounds, xRadius: 14, yRadius: 14).fill()
        if style == .plain || style == .sure {
            (style == .sure ? LiveTheme.gold : NSColor.white.withAlphaComponent(0.18)).setStroke()
            let ring = NSBezierPath(roundedRect: bounds.insetBy(dx: 0.5, dy: 0.5), xRadius: 13.5, yRadius: 13.5)
            ring.stroke()
        }
        var x: CGFloat = words.isEmpty ? (bounds.width - 13) / 2 : 12
        if !icon.isEmpty {
            PillIcon.image(icon, size: 13, color: LiveTheme.light, stroke: 2).draw(in: backingAlignedRect(NSRect(x: x, y: (bounds.height - 13) / 2, width: 13, height: 13), options: .alignAllEdgesNearest), from: .zero, operation: .sourceOver, fraction: 1, respectFlipped: true, hints: nil)
            x += 21
        }
        guard !words.isEmpty else { return }
        let text = Self.text(words), size = text.size()
        text.draw(at: NSPoint(x: x, y: (bounds.height - size.height) / 2))
    }
}

/// What is on during a recording: an icon in a round chip, or the microphone with its level.
final class PillSign: NSView {
    private let icon: String, tone: PillHead.Tone, bars: Bool
    /// 0 to 1.
    var level: CGFloat = 0 { didSet { if abs(level - oldValue) > 0.02 { needsDisplay = true } } }

    init(icon: String, label: String, tone: PillHead.Tone, bars: Bool = false) {
        self.icon = icon; self.tone = tone; self.bars = bars
        super.init(frame: NSRect(x: 0, y: 0, width: bars ? 50 : 28, height: 28))
        toolTip = label
        setAccessibilityElement(true)
        setAccessibilityRole(.image)
        setAccessibilityLabel(label)
    }
    required init?(coder: NSCoder) { nil }

    override func draw(_ dirtyRect: NSRect) {
        LiveTheme.raised.setFill()
        NSBezierPath(roundedRect: bounds, xRadius: 14, yRadius: 14).fill()
        NSColor.white.withAlphaComponent(0.18).setStroke()
        NSBezierPath(roundedRect: bounds.insetBy(dx: 0.5, dy: 0.5), xRadius: 13.5, yRadius: 13.5).stroke()
        let color = tone == .quiet ? LiveTheme.copy : PillHead.color(tone)
        PillIcon.image(icon, size: 13, color: color).draw(in: NSRect(x: bars ? 9 : 7.5, y: 7.5, width: 13, height: 13))
        guard bars else { return }
        color.setFill()
        for (k, share) in [0.7, 1, 0.8].enumerated() {
            let h = max(2.5, 13 * min(1, level * share))
            NSBezierPath(roundedRect: NSRect(x: 26 + CGFloat(k) * 5.5, y: 14 - h / 2, width: 2.5, height: h), xRadius: 1.25, yRadius: 1.25).fill()
        }
    }
}

/// One mark for each step of a run, along the bottom of the row.
final class PillProgress: NSView {
    var progress: PillHead.Progress? { didSet { if progress != oldValue { needsDisplay = true } } }

    override func draw(_ dirtyRect: NSRect) {
        guard let progress, progress.total > 0 else { return }
        // Past 60 steps the marks would touch, so it is one line.
        let marks = progress.total > 60 ? 1 : progress.total, gap: CGFloat = 3
        let width = (bounds.width - gap * CGFloat(marks - 1)) / CGFloat(marks)
        for k in 0..<marks {
            let box = NSRect(x: CGFloat(k) * (width + gap), y: 0, width: width, height: 2)
            let now = k == max(progress.step, progress.waiting ? 1 : 0) - 1
            (now && progress.waiting ? LiveTheme.gold : k < progress.step && marks > 1 ? LiveTheme.info : NSColor.white.withAlphaComponent(0.14)).setFill()
            NSBezierPath(roundedRect: box, xRadius: 1, yRadius: 1).fill()
            if marks == 1 {
                (progress.waiting ? LiveTheme.gold : LiveTheme.info).setFill()
                NSBezierPath(roundedRect: NSRect(x: 0, y: 0, width: width * CGFloat(progress.step) / CGFloat(progress.total), height: 2), xRadius: 1, yRadius: 1).fill()
            }
        }
    }
}
