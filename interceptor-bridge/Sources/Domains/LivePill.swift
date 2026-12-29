import AppKit
import CoreText

/// Interceptor's look for native UI: the same palette and typefaces as the branded windows
/// the CLI shows (`cli/lib/hvm-window.ts`). Black-blue card, HVM blue edge, Montserrat for
/// labels and buttons, Raleway for text, the logo with its blue glow.
enum LiveTheme {
    static func color(_ hex: UInt32, alpha: CGFloat = 1) -> NSColor {
        NSColor(srgbRed: CGFloat((hex >> 16) & 0xff) / 255, green: CGFloat((hex >> 8) & 0xff) / 255, blue: CGFloat(hex & 0xff) / 255, alpha: alpha)
    }

    static let blue = color(0x0050e8)
    static let glow = color(0x004ad5)
    static let surface = color(0x1a1f29)
    static let raised = color(0x2e3647)
    static let light = color(0xf8fafc)
    static let copy = color(0xdbe3f0)
    static let muted = color(0xa3b0c4)
    static let info = color(0x8fb3ff)
    static let green = color(0x3ceb8b)
    static let gold = color(0xf4ba42)
    static let red = color(0xe30000)

    /// The colour of the state dot.
    static func stateColor(_ state: String) -> NSColor {
        switch state {
        case "listening": return red
        case "thinking": return gold
        case "working": return info
        case "speaking": return green
        case "error": return red
        default: return muted
        }
    }

    /// The brand files ship in the app bundle (`Contents/Resources/brand`). A build without
    /// them (a test run, a dev build) falls back to the system font and no logo.
    @MainActor static var brandFolder = Bundle.main.resourceURL?.appendingPathComponent("brand")

    @MainActor private static func brandURL(_ name: String, _ ext: String) -> URL? {
        brandFolder.map { $0.appendingPathComponent(name + "." + ext) }.flatMap { FileManager.default.fileExists(atPath: $0.path) ? $0 : nil }
    }

    @MainActor private static var fonts: [String: CTFontDescriptor] = [:]

    @MainActor static func font(_ file: String, size: CGFloat, fallback: NSFont) -> NSFont {
        if let known = fonts[file] { return CTFontCreateWithFontDescriptor(known, size, nil) as NSFont }
        guard let url = brandURL(file, "ttf") else { return fallback }
        CTFontManagerRegisterFontsForURL(url as CFURL, .process, nil)
        guard let descriptor = (CTFontManagerCreateFontDescriptorsFromURL(url as CFURL) as? [CTFontDescriptor])?.first else { return fallback }
        fonts[file] = descriptor
        return CTFontCreateWithFontDescriptor(descriptor, size, nil) as NSFont
    }

    @MainActor static func label(_ size: CGFloat) -> NSFont { font("Montserrat-SemiBold", size: size, fallback: .systemFont(ofSize: size, weight: .semibold)) }
    @MainActor static func text(_ size: CGFloat) -> NSFont { font("RalewayRegular", size: size, fallback: .systemFont(ofSize: size)) }
    @MainActor static var logo: NSImage? { brandURL("interceptor-logo", "png").flatMap { NSImage(contentsOf: $0) } }
}

/// What only the person can do before the agent can be used. The pill has a button for it beside Live's words.
enum LiveNeed: String, Sendable {
    case claude, accessibility
    var label: String { self == .claude ? "Open Claude" : "Open Settings" }
}

/// The status pill for `interceptor live`: the logo, a state dot, one line of text and the
/// agent dropdown. It is a non-activating panel, so clicking it never brings the helper app
/// forward. It cannot become key, except while macros show a face to type into (`mayBeKey`).
@MainActor
final class LivePill: NSObject {
    private final class Panel: NSPanel {
        var mayBeKey = false
        /// The mouse went down in the panel, before anything in it hears of it.
        var onClick: (() -> Void)?
        /// A key typed while the panel has the keyboard. True: it was meant for the tray itself.
        var onKey: ((NSEvent) -> Bool)?
        var onKeyboard: ((Bool) -> Void)?
        override var canBecomeKey: Bool { mayBeKey }
        override var canBecomeMain: Bool { false }
        override func sendEvent(_ event: NSEvent) {
            if event.type == .leftMouseDown { onClick?() }
            if event.type == .keyDown, onKey?(event) == true { return }
            super.sendEvent(event)
        }
        /// The helper app has no menu bar, and in other apps it is the Edit menu that makes these keys work in a field.
        override func performKeyEquivalent(with event: NSEvent) -> Bool {
            if super.performKeyEquivalent(with: event) { return true }
            guard firstResponder is NSText, let edit = LivePill.edit(event.charactersIgnoringModifiers ?? "", event.modifierFlags) else { return false }
            return NSApp.sendAction(edit, to: nil, from: self)
        }
        override func becomeKey() { super.becomeKey(); onKeyboard?(true) }
        override func resignKey() { super.resignKey(); onKeyboard?(false) }
    }

    nonisolated static func edit(_ key: String, _ modifiers: NSEvent.ModifierFlags) -> Selector? {
        switch (key.lowercased(), modifiers.intersection([.command, .shift, .option, .control])) {
        case ("a", .command): return #selector(NSText.selectAll(_:))
        case ("c", .command): return #selector(NSText.copy(_:))
        case ("x", .command): return #selector(NSText.cut(_:))
        case ("v", .command): return #selector(NSText.paste(_:))
        case ("z", .command): return Selector(("undo:"))
        case ("z", [.command, .shift]): return Selector(("redo:"))
        default: return nil
        }
    }

    /// A control in a window that is never key only gets the click if it takes the first mouse.
    private final class PopUp: NSPopUpButton {
        override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    }

    private final class CloseButton: NSButton {
        override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    }

    /// The pill's content view. It reports the mouse coming and going, which is when the
    /// close button shows. `.activeAlways`: the helper app is never the active app.
    private final class HoverView: NSView {
        var onHover: ((Bool) -> Void)?

        override func updateTrackingAreas() {
            super.updateTrackingAreas()
            trackingAreas.forEach(removeTrackingArea)
            addTrackingArea(NSTrackingArea(rect: bounds, options: [.mouseEnteredAndExited, .activeAlways, .inVisibleRect], owner: self))
        }

        override func mouseEntered(with event: NSEvent) { onHover?(true) }
        override func mouseExited(with event: NSEvent) { onHover?(false) }
    }

    static let size = NSSize(width: 580, height: 50)
    static let voiceID = "__voice"
    static let voiceTitle = "Respond With Voice"

    private let panel: Panel
    private let dot = NSView()
    private let eyebrow = NSTextField(labelWithString: "")
    private let label = NSTextField(labelWithString: "")
    private let popup = PopUp(frame: .zero, pullsDown: false)
    private let arrow = NSImageView()
    /// The agent the dropdown shows.
    private(set) var selected = "" { didSet { if selected != oldValue, !selected.isEmpty { onShown?(selected) } } }
    var onShown: ((String) -> Void)?
    /// Live's own line has changed, or Live has come to the pill. Heard before it is drawn, so its words never stand beside an offer's buttons.
    var onLine: (() -> Void)?
    /// Live has no words of its own on the line. Only then may an offer have the row.
    var quiet: Bool { !live || liveState.state == "idle" && liveState.text.isEmpty }
    /// In this run of Live, Codex has a settings folder that `interceptor setup` does not see from this app.
    var ownCodexHome = false
    private let chip = NSView(frame: NSRect(x: 400, y: 11, width: 168, height: 28))
    private var voiceOn = true
    private let closeButton = CloseButton(frame: NSRect(x: 1, y: LivePill.size.height - 19, width: 18, height: 18))
    private let onPick: @Sendable (String) -> Void
    private let onClose: @Sendable () -> Void
    private let onVoice: @Sendable (Bool) -> Void

    var keyLabel = LiveKeyCombo.controlOptionSpace

    /// The one pill on screen. Live and macros share it, and either can be there without the other.
    private(set) static weak var current: LivePill?
    /// Macros listen to every pill that is made, whoever makes it.
    static var onMake: ((LivePill) -> Void)?
    /// Live has the pill: from `show()` to `close()`.
    var live = false
    private var liveState: (state: String, text: String, need: LiveNeed?) = ("idle", "", nil) {
        didSet {
            guard liveState.need != oldValue.need else { return }
            needButton?.removeFromSuperview()
            needButton = liveState.need.map { need in PillChip(words: need.label, label: need.label, style: .main) { [weak self] in self?.onNeed?(need) } }
            if let needButton { needButton.autoresizingMask = [.minXMargin]; row.addSubview(needButton) }
            layoutRow()
        }
    }
    private var needButton: PillChip?
    var onNeed: ((LiveNeed) -> Void)?

    /// Where the pointer is now. Not kept from the mouse coming and going: a pill that goes away under the pointer hears of no leaving.
    static var pointer: () -> NSPoint = { NSEvent.mouseLocation }
    var underPointer: Bool { panel.frame.contains(Self.pointer()) }

    // What macros put here (`carry`), and what they are told.
    private(set) var head: PillHead?
    private var tray: NSView?
    var onTool: ((String) -> Void)?
    /// An agent chosen while Live is off.
    var onAgent: ((String) -> Void)?
    var onListening: (() -> Void)?
    private let card = NSView(frame: NSRect(origin: .zero, size: LivePill.size))
    private let row = NSView(frame: NSRect(origin: .zero, size: LivePill.size))
    private let progress = PillProgress(frame: .zero)
    private lazy var macrosButton = PillChip(icon: "grid", label: "Macros") { [weak self] in self?.onTool?("macros") }
    private var tools: [NSView] = []
    /// Where the pill hangs: the middle of its top edge. It moves only when the person moves it.
    private var anchor = NSPoint.zero
    private var placing = false, growing: Timer?
    private var shown = LivePill.size

    init(onPick: @escaping @Sendable (String) -> Void, onClose: @escaping @Sendable () -> Void, onVoice: @escaping @Sendable (Bool) -> Void) {
        self.onPick = onPick
        self.onClose = onClose
        self.onVoice = onVoice
        panel = Panel(contentRect: NSRect(origin: .zero, size: Self.size), styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        super.init()
        Self.current = self
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = true
        panel.level = .statusBar
        panel.hidesOnDeactivate = false
        panel.isReleasedWhenClosed = false
        panel.isMovableByWindowBackground = true
        panel.autorecalculatesKeyViewLoop = true
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .ignoresCycle]
        // The dropdown and its menu follow the dark look whatever the Mac is set to.
        panel.appearance = NSAppearance(named: .darkAqua)
        panel.setAccessibilityTitle("Interceptor Live")

        card.wantsLayer = true
        card.autoresizingMask = [.width, .height]
        card.layer?.backgroundColor = LiveTheme.surface.withAlphaComponent(0.97).cgColor
        card.layer?.cornerRadius = Self.size.height / 2
        card.layer?.borderWidth = 1
        card.layer?.borderColor = LiveTheme.blue.withAlphaComponent(0.55).cgColor
        card.layer?.masksToBounds = true

        // The logo sits on a glow of the same blue the branded windows use.
        let halo = NSView(frame: NSRect(x: 11, y: 10, width: 30, height: 30))
        halo.wantsLayer = true
        // The view's own shadow: AppKit takes one set on the layer away when the view moves into another.
        let glow = NSShadow()
        glow.shadowColor = LiveTheme.glow.withAlphaComponent(0.85)
        glow.shadowBlurRadius = 12
        glow.shadowOffset = .zero
        halo.shadow = glow
        halo.layer?.masksToBounds = false
        let logo = NSImageView(frame: halo.bounds)
        logo.imageScaling = .scaleProportionallyUpOrDown
        logo.wantsLayer = true
        logo.layer?.cornerRadius = 7
        logo.layer?.masksToBounds = true
        if let image = LiveTheme.logo {
            logo.image = image
        } else {
            logo.layer?.backgroundColor = LiveTheme.blue.cgColor
        }
        halo.addSubview(logo)

        dot.wantsLayer = true
        dot.layer?.cornerRadius = 3.5
        dot.frame = NSRect(x: 54, y: 31, width: 7, height: 7)
        dot.layer?.shadowOpacity = 0.9
        dot.layer?.shadowRadius = 3
        dot.layer?.shadowOffset = .zero
        dot.layer?.masksToBounds = false

        eyebrow.frame = NSRect(x: 67, y: 27, width: 260, height: 14)
        eyebrow.attributedStringValue = NSAttributedString(string: "INTERCEPTOR LIVE", attributes: [
            .font: LiveTheme.label(9.5), .kern: 1.7, .foregroundColor: LiveTheme.muted,
        ])

        label.frame = NSRect(x: 54, y: 8, width: Self.size.width - 70, height: 18)
        label.lineBreakMode = .byTruncatingTail
        label.font = LiveTheme.text(13.5)
        label.textColor = LiveTheme.copy

        // The dropdown reads as one of the theme's buttons: a raised chip with a hairline edge.
        chip.wantsLayer = true
        chip.isHidden = true
        chip.layer?.backgroundColor = LiveTheme.raised.cgColor
        chip.layer?.cornerRadius = 14
        chip.layer?.borderWidth = 1
        chip.layer?.borderColor = NSColor.white.withAlphaComponent(0.18).cgColor
        popup.isBordered = false
        // One arrow, drawn like the other icons: macOS's own is a pair at the far end of a fixed width.
        (popup.cell as? NSPopUpButtonCell)?.arrowPosition = .noArrow
        arrow.image = PillIcon.image("down", size: 13, color: LiveTheme.light)
        popup.font = LiveTheme.label(11.5)
        popup.target = self
        popup.action = #selector(picked)
        popup.setAccessibilityLabel("Agent")
        chip.addSubview(arrow)
        chip.addSubview(popup)

        // The row stays at the top of the card when a tray opens under it.
        row.autoresizingMask = [.width, .minYMargin]
        progress.frame = NSRect(x: 25, y: 1, width: Self.size.width - 50, height: 2)
        progress.autoresizingMask = [.width]
        progress.isHidden = true
        macrosButton.setFrameOrigin(NSPoint(x: chip.frame.minX - 35, y: 11))
        macrosButton.isHidden = true
        for view in [halo, dot, eyebrow, label, chip, macrosButton, progress] { row.addSubview(view) }
        // The words widen with the row, and the buttons keep to its right end.
        for view in [eyebrow, label] { view.autoresizingMask = [.width] }
        for view in [chip, macrosButton] { view.autoresizingMask = [.minXMargin] }
        card.addSubview(row)

        // The close button sits on the pill's top-left edge, the way the close button of a
        // macOS notification does, and shows while the mouse is over the pill. It is faded
        // out, not removed, the rest of the time, so VoiceOver can always reach it.
        closeButton.isBordered = false
        closeButton.title = ""
        closeButton.image = NSImage(systemSymbolName: "xmark", accessibilityDescription: nil)?
            .withSymbolConfiguration(NSImage.SymbolConfiguration(pointSize: 8, weight: .heavy))
        closeButton.imagePosition = .imageOnly
        closeButton.contentTintColor = LiveTheme.light
        closeButton.wantsLayer = true
        closeButton.layer?.backgroundColor = LiveTheme.raised.cgColor
        closeButton.layer?.cornerRadius = 9
        closeButton.layer?.borderWidth = 1
        closeButton.layer?.borderColor = NSColor.white.withAlphaComponent(0.3).cgColor
        closeButton.alphaValue = 0
        closeButton.target = self
        closeButton.action = #selector(closeClicked)
        closeButton.toolTip = "Close Interceptor Live"
        closeButton.setAccessibilityLabel("Close Interceptor Live")

        // The card clips to its rounded shape, so the button is its sibling, not its child.
        closeButton.autoresizingMask = [.maxXMargin, .minYMargin]
        let root = HoverView(frame: NSRect(origin: .zero, size: Self.size))
        root.onHover = { [weak self] inside in self?.set(hovering: inside) }
        root.addSubview(card)
        root.addSubview(closeButton)
        panel.contentView = root
        place()
        set(state: "idle", text: "")
        layoutRow()
        Self.onMake?(self)
    }

    func show() { live = true; onLine?(); layoutRow(); paint(); present() }

    /// Live lets go of the pill. It stays while macros show something in it.
    func close() {
        live = false
        liveState = ("idle", "", nil)
        if head == nil { panel.orderOut(nil); panel.close() } else { layoutRow(); paint() }
    }

    /// False in tests: nothing they do shows on the screen of whoever runs them.
    static var onScreen = true
    func present() { if Self.onScreen { panel.orderFrontRegardless() } }

    /// Top center of the main display, just under the menu bar.
    private func place() {
        guard let screen = NSScreen.screens.first else { return }
        let visible = screen.visibleFrame
        anchor = NSPoint(x: visible.midX, y: visible.maxY - 8)
        panel.setFrameOrigin(NSPoint(x: anchor.x - Self.size.width / 2, y: anchor.y - Self.size.height))
        NotificationCenter.default.addObserver(self, selector: #selector(moved), name: NSWindow.didMoveNotification, object: panel)
    }

    @objc private func moved() {
        guard !placing else { return }
        anchor = NSPoint(x: panel.frame.midX, y: panel.frame.maxY)
        // Moved while it was growing: it goes on from here at its full size, for nothing else would bring it there.
        if growing != nil { growing?.invalidate(); growing = nil; place(home) }
    }

    func set(harnesses: [(id: String, label: String)], selected: String) {
        popup.removeAllItems()
        popup.menu?.font = LiveTheme.label(12)
        for harness in harnesses {
            popup.addItem(withTitle: harness.label)
            popup.lastItem?.representedObject = harness.id
        }
        popup.menu?.addItem(.separator())
        popup.addItem(withTitle: Self.voiceTitle)
        popup.lastItem?.representedObject = Self.voiceID
        select(selected)
        layoutRow()
    }

    func select(_ id: String) {
        selected = id
        if let index = popup.itemArray.firstIndex(where: { $0.representedObject as? String == id }) { popup.selectItem(at: index) }
        // A pop-up button moves its own check mark to whatever was picked last, so the voice
        // item's mark is put back every time the selection changes.
        popup.itemArray.first { $0.representedObject as? String == Self.voiceID }?.state = voiceOn ? .on : .off
        // The chip is as wide as the agent's name.
        let words = ceil(((popup.titleOfSelectedItem ?? "") as NSString).size(withAttributes: [.font: LiveTheme.label(11.5)]).width)
        guard chip.frame.width != words + 45 else { return }
        chip.frame.size.width = words + 45
        popup.frame = NSRect(x: 12 - Self.popupInset, y: 1, width: words + 33 + Self.popupInset, height: 26)
        arrow.frame = NSRect(x: words + 20, y: 8, width: 13, height: 13)
        layoutRow()
    }
    /// What macOS leaves free before the title of a pop-up button without a border.
    private static let popupInset: CGFloat = 8

    func set(macrosKey key: String) { macrosButton.toolTip = key.isEmpty ? "Macros" : "Macros: \(Self.keyCaps(key))" }

    /// Whether replies are spoken: the check mark on "Respond With Voice".
    func set(voice on: Bool) {
        voiceOn = on
        select(selected)
    }

    /// "ctrl+space" in words. The modifier glyphs are not in the brand typeface, and words
    /// read the same to someone who has never learned them.
    static func keyCaps(_ key: String) -> String {
        key.split(separator: "+").map { part -> String in
            switch part {
            case "ctrl": return "Control"
            case "shift": return "Shift"
            case "option": return "Option"
            case "cmd": return "Command"
            case "space": return "Space"
            default: return part.uppercased()
            }
        }.joined(separator: "+")
    }

    static func defaultText(_ state: String, key: String) -> String {
        switch state {
        case "listening": return "Listening…"
        case "thinking": return "Thinking…"
        case "working": return "Working…"
        case "speaking": return "Speaking…"
        case "error": return "Something went wrong"
        default: return "Hold \(keyCaps(key)) or press twice"
        }
    }

    /// The loop can tell a choice of the agent already shown from a change. One from 2.1.33, which can go on
    /// through an update, would start its agent anew.
    var repicks = true

    func set(state: String, text: String, need: LiveNeed? = nil) {
        // First: it puts away what is on the pill now.
        if state == "listening" { onListening?() }
        liveState = (state, text, need)
        if live { onLine?() }
        paint()
    }

    /// The row's words: what macros show, or Live's own status. While macros show something Live
    /// comes first only with "Listening…" (the talk key is held), or, when nothing is being
    /// recorded or run, with anything it is doing.
    private func paint() {
        let (state, text, _) = liveState
        let liveFirst = live && (state == "listening" || state != "idle" && head?.steady == false)
        if let head, !liveFirst { paint(head); return }
        let color = LiveTheme.stateColor(state)
        paintDot(color, pulse: false)
        let line = text.isEmpty ? Self.defaultText(state, key: keyLabel) : text
        eyebrow.attributedStringValue = Self.eyebrow("Interceptor Live")
        label.font = LiveTheme.text(13.5)
        label.stringValue = line
        label.toolTip = line
        // A command being run reads better in the light colour; idle text sits back.
        label.textColor = state == "idle" && text.isEmpty ? LiveTheme.muted : LiveTheme.copy
        panel.setAccessibilityValue("\(state): \(line)")
    }

    private func paintDot(_ color: NSColor, pulse: Bool) {
        dot.layer?.backgroundColor = color.cgColor
        dot.layer?.shadowColor = color.cgColor
        if !pulse || NSWorkspace.shared.accessibilityDisplayShouldReduceMotion { dot.layer?.removeAnimation(forKey: "beat"); return }
        guard dot.layer?.animation(forKey: "beat") == nil else { return }
        let beat = CAKeyframeAnimation(keyPath: "opacity")
        beat.values = [1, 0.35, 1]
        beat.duration = 1.4
        beat.repeatCount = .infinity
        dot.layer?.add(beat, forKey: "beat")
    }

    private static func eyebrow(_ words: String, _ color: NSColor = LiveTheme.muted, kern: CGFloat = 1.7) -> NSAttributedString {
        NSAttributedString(string: words.uppercased(), attributes: [.font: LiveTheme.label(9.5), .kern: kern, .foregroundColor: color])
    }

    private func paint(_ head: PillHead) {
        paintDot(PillHead.color(head.tone), pulse: head.pulse)
        let words = NSMutableAttributedString(attributedString: Self.eyebrow(head.eyebrow))
        if !head.time.isEmpty { words.append(Self.eyebrow(" " + head.time, LiveTheme.copy, kern: 0.6)) }
        if !head.after.isEmpty { words.append(Self.eyebrow(" " + head.after)) }
        eyebrow.attributedStringValue = words
        let font = MacroLook.text(13.5)
        let line = NSMutableAttributedString(string: head.warning.isEmpty ? "" : head.warning + ". ", attributes: [.font: font, .foregroundColor: LiveTheme.gold])
        line.append(NSAttributedString(string: head.line, attributes: [.font: font, .foregroundColor: head.dim ? LiveTheme.muted : LiveTheme.copy]))
        // A label with styled text cuts it off without a sign unless the text itself says how.
        let cut = NSMutableParagraphStyle()
        cut.lineBreakMode = .byTruncatingTail
        line.addAttribute(.paragraphStyle, value: cut, range: NSRange(location: 0, length: line.length))
        label.attributedStringValue = line
        label.toolTip = line.string
        panel.setAccessibilityValue(head.spoken)
    }

    // MARK: what macros show

    /// Macros' words and buttons in the row, and a tray of `height` under it. Nil: they are done
    /// with the pill, which goes away unless Live still has it.
    func carry(_ next: PillHead?, tray nextTray: NSView? = nil, width: CGFloat = LivePill.size.width, height: CGFloat = 0, mayBeKey: Bool = false) {
        let before = head
        head = next
        // macOS zooms a panel in and out. Here the panel comes and goes to give the keyboard back, and its top edge stands still.
        panel.animationBehavior = next == nil ? .default : .none
        if tray !== nextTray {
            tray?.removeFromSuperview()
            tray = nextTray
            if let nextTray { card.addSubview(nextTray, positioned: .below, relativeTo: row) }
        }
        if before?.tools != next?.tools || (before == nil) != (next == nil) { rebuildTools(next?.tools ?? []) }
        progress.progress = next?.progress
        progress.isHidden = next?.progress == nil
        // What a person reads and types into lets nothing through. The pill at rest is as it was.
        card.layer?.backgroundColor = LiveTheme.surface.withAlphaComponent(next == nil ? 0.97 : 1).cgColor
        closeButton.isHidden = next != nil
        let needed = 54 + 240 + 10 + tools.reduce(11) { $0 + $1.frame.width + 7 }
        resize(NSSize(width: next == nil ? Self.size.width : max(width, needed), height: Self.size.height + height))
        paint()
        setKeyboard(mayBeKey)
        if next == nil, !live { panel.orderOut(nil); panel.close() }
    }

    /// Whether the panel may have the keyboard. When it may not any more it gives it back:
    /// the app that had it is still the active one, and gets the next key.
    private func setKeyboard(_ may: Bool) {
        panel.mayBeKey = may
        if !may, panel.isKeyWindow { panel.orderOut(nil); present() }
    }

    var hasKeyboard: Bool { panel.isKeyWindow }
    var mayHaveKeyboard: Bool { panel.mayBeKey }
    /// Nothing is picked out yet: Tab goes to the first control of the tray.
    func takeKeyboard() { if panel.mayBeKey, panel.isVisible, !panel.isKeyWindow { panel.makeKey(); startOver() } }
    func startOver() { panel.makeFirstResponder(tray) }
    var editing: Bool { panel.firstResponder is NSTextView }
    func listen(click: @escaping () -> Void, key: @escaping (NSEvent) -> Bool, keyboard: @escaping (Bool) -> Void) {
        panel.onClick = click
        panel.onKey = key
        panel.onKeyboard = keyboard
    }

    func set(microphone level: CGFloat) { for case let sign as PillSign in tools { sign.level = level } }

    private func rebuildTools(_ wanted: [PillHead.Tool]) {
        tools.forEach { if $0 !== chip { $0.removeFromSuperview() } }
        let press = { [weak self] (action: String) in { [weak self] in self?.onTool?(action) ?? () } }
        tools = wanted.map { tool -> NSView in
            switch tool {
            case .agents: return chip
            case .icon(let icon, let label, let action): return PillChip(icon: icon, label: label, run: press(action))
            case .sign(let icon, let label, let tone): return PillSign(icon: icon, label: label, tone: tone)
            case .text(let words, let icon, let action, let style): return PillChip(icon: icon, words: words, label: words, style: style, run: press(action))
            case .microphone: return PillSign(icon: "mic", label: "Microphone is on", tone: .good, bars: true)
            }
        }
        for tool in tools where tool !== chip {
            tool.autoresizingMask = [.minXMargin]
            row.addSubview(tool)
        }
    }

    /// The buttons sit at the right end of the row, and the words get what is left.
    private func layoutRow() {
        let width = row.bounds.width, resting = head == nil
        // Nothing to choose from yet (the pill is up while live is still starting): no dropdown.
        // Two rows are always there, the line and the voice switch.
        chip.isHidden = popup.numberOfItems <= 2 || !(resting || head?.tools.contains(.agents) == true)
        macrosButton.isHidden = !resting || chip.isHidden
        needButton?.isHidden = !resting
        // The voice switch is Live's: with Live off there is only the agent to choose.
        popup.itemArray.suffix(2).forEach { $0.isHidden = !resting && !live }
        var x = width - (resting ? 12 : 11)
        for view in (resting ? [needButton, macrosButton, chip].compactMap { $0 } : tools).reversed() where !view.isHidden {
            x -= view.frame.width
            view.setFrameOrigin(NSPoint(x: x, y: 11))
            x -= 7
        }
        // With no button the line has the whole pill: that is when it carries a reason
        // ("Codex is not installed…") that a narrow line cut short.
        label.frame.size.width = x > width - 13 ? width - 70 : x - 57
        eyebrow.frame.size.width = label.frame.width - 13
    }

    /// The panel's frame for a size: hung from `anchor`, and moved only as far as it takes to stay
    /// on the screen.
    static func frame(_ size: NSSize, hungFrom anchor: NSPoint, in visible: NSRect) -> NSRect {
        let x = min(max(anchor.x - size.width / 2, visible.minX), max(visible.minX, visible.maxX - size.width))
        let top = max(min(anchor.y, visible.maxY), min(visible.maxY, visible.minY + size.height))
        return NSRect(x: x, y: top - size.height, width: size.width, height: size.height)
    }

    /// Where the pill hangs at the size it has, or is growing to.
    private var home: NSRect {
        let screen = panel.screen ?? NSScreen.screens.first { $0.frame.contains(anchor) } ?? NSScreen.screens.first
        return screen.map { Self.frame(shown, hungFrom: anchor, in: $0.visibleFrame) } ?? NSRect(origin: panel.frame.origin, size: shown)
    }

    private func resize(_ size: NSSize) {
        tray?.frame = NSRect(x: 0, y: card.bounds.height - size.height, width: size.width, height: size.height - Self.size.height)
        guard size != shown else { layoutRow(); return }
        shown = size
        let frame = home
        growing?.invalidate()
        growing = nil
        guard panel.isVisible, !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion else { place(frame); return }
        // Drawn step by step here and not by the window's own animation, which rounds the top edge
        // and the height apart: the top edge has to stand still.
        let from = panel.frame, began = Date()
        let step = Timer(timeInterval: 1.0 / 60, repeats: true) { _ in
            MainActor.assumeIsolated { [self] in
                let t = min(1, Date().timeIntervalSince(began) / 0.3), k = 1 - pow(1 - t, 4)
                func between(_ a: CGFloat, _ b: CGFloat) -> CGFloat { (a + (b - a) * k).rounded() }
                let size = NSSize(width: between(from.width, frame.width), height: between(from.height, frame.height))
                place(t == 1 ? frame : NSRect(x: between(from.midX, frame.midX) - size.width / 2, y: between(from.maxY, frame.maxY) - size.height, width: size.width, height: size.height))
                if t == 1 { growing?.invalidate(); growing = nil }
            }
        }
        RunLoop.main.add(step, forMode: .common)
        growing = step
    }

    private func place(_ frame: NSRect) {
        placing = true
        panel.setFrame(frame, display: true)
        placing = false
        layoutRow()
    }

    /// For a picture of the pill without putting it on a screen (tests).
    var content: NSView? { panel.contentView }

    /// An accessibility tool sets the text of a field without typing. The field shows it, and SwiftUI does not hear of
    /// it. So before what is in the fields is used, each one is told that its text has changed.
    func readFields() {
        func read(_ view: NSView) {
            if let field = view as? NSTextField, field.isEditable {
                field.delegate?.controlTextDidChange?(Notification(name: NSControl.textDidChangeNotification, object: field))
            }
            view.subviews.forEach(read)
        }
        content.map(read)
    }

    /// The mouse is over the pill, or has left it.
    func set(hovering: Bool) {
        NSAnimationContext.runAnimationGroup { context in
            context.duration = 0.12
            closeButton.animator().alphaValue = hovering ? 1 : 0
        }
    }

    @objc private func closeClicked() { onClose() }

    @objc private func picked() {
        guard let id = popup.selectedItem?.representedObject as? String else { return }
        if id == Self.voiceID {
            voiceOn.toggle()
            select(selected)
            onVoice(voiceOn)
        } else if head != nil, !live {
            selected = id
            onAgent?(id)
        } else if id != selected || repicks {
            // Also the agent already shown: choosing it again is how to retry one that did not start.
            selected = id
            onPick(id)
        }
    }
}
