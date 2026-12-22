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
    private static func brandURL(_ name: String, _ ext: String) -> URL? {
        Bundle.main.url(forResource: name, withExtension: ext, subdirectory: "brand")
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
    static var logo: NSImage? { brandURL("interceptor-logo", "png").flatMap { NSImage(contentsOf: $0) } }
}

/// The status pill for `interceptor live`: the logo, a state dot, one line of text and the
/// agent dropdown. It is a non-activating panel that cannot become key, so clicking it never
/// brings the helper app forward or takes the keyboard from the app in front.
@MainActor
final class LivePill: NSObject {
    private final class Panel: NSPanel {
        override var canBecomeKey: Bool { false }
        override var canBecomeMain: Bool { false }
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

    static let size = NSSize(width: 540, height: 50)
    /// Width of the status line beside the dropdown, and across the pill when there is none.
    static let narrowText: CGFloat = 296
    static let wideText: CGFloat = 470
    static let voiceID = "__voice"
    static let voiceTitle = "Respond With Voice"

    private let panel: Panel
    private let dot = NSView()
    private let eyebrow = NSTextField(labelWithString: "")
    private let label = NSTextField(labelWithString: "")
    private let popup = PopUp(frame: .zero, pullsDown: false)
    private var selected = ""
    private let chip = NSView(frame: NSRect(x: 360, y: 11, width: 168, height: 28))
    private var voiceOn = true
    private let closeButton = CloseButton(frame: NSRect(x: 1, y: LivePill.size.height - 19, width: 18, height: 18))
    private let onPick: @Sendable (String) -> Void
    private let onClose: @Sendable () -> Void
    private let onVoice: @Sendable (Bool) -> Void

    var keyLabel = LiveKeyCombo.controlOptionSpace

    init(onPick: @escaping @Sendable (String) -> Void, onClose: @escaping @Sendable () -> Void, onVoice: @escaping @Sendable (Bool) -> Void) {
        self.onPick = onPick
        self.onClose = onClose
        self.onVoice = onVoice
        panel = Panel(contentRect: NSRect(origin: .zero, size: Self.size), styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        super.init()
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = true
        panel.level = .statusBar
        panel.hidesOnDeactivate = false
        panel.isReleasedWhenClosed = false
        panel.isMovableByWindowBackground = true
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .ignoresCycle]
        // The dropdown and its menu follow the dark look whatever the Mac is set to.
        panel.appearance = NSAppearance(named: .darkAqua)
        panel.setAccessibilityTitle("Interceptor Live")

        let card = NSView(frame: NSRect(origin: .zero, size: Self.size))
        card.wantsLayer = true
        card.layer?.backgroundColor = LiveTheme.surface.withAlphaComponent(0.97).cgColor
        card.layer?.cornerRadius = Self.size.height / 2
        card.layer?.borderWidth = 1
        card.layer?.borderColor = LiveTheme.blue.withAlphaComponent(0.55).cgColor
        card.layer?.masksToBounds = true

        // The logo sits on a glow of the same blue the branded windows use.
        let halo = NSView(frame: NSRect(x: 11, y: 10, width: 30, height: 30))
        halo.wantsLayer = true
        halo.layer?.shadowColor = LiveTheme.glow.cgColor
        halo.layer?.shadowOpacity = 0.85
        halo.layer?.shadowRadius = 6
        halo.layer?.shadowOffset = .zero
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

        label.frame = NSRect(x: 54, y: 8, width: Self.wideText, height: 18)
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
        popup.frame = NSRect(x: 8, y: 1, width: 154, height: 26)
        popup.isBordered = false
        popup.font = LiveTheme.label(11.5)
        popup.target = self
        popup.action = #selector(picked)
        popup.setAccessibilityLabel("Agent")
        chip.addSubview(popup)

        card.addSubview(halo)
        card.addSubview(dot)
        card.addSubview(eyebrow)
        card.addSubview(label)
        card.addSubview(chip)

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
        let root = HoverView(frame: NSRect(origin: .zero, size: Self.size))
        root.onHover = { [weak self] inside in self?.set(hovering: inside) }
        root.addSubview(card)
        root.addSubview(closeButton)
        panel.contentView = root
        place()
        set(state: "idle", text: "")
    }

    func show() { panel.orderFrontRegardless() }

    func close() { panel.orderOut(nil); panel.close() }

    /// Top center of the main display, just under the menu bar.
    private func place() {
        guard let screen = NSScreen.screens.first else { return }
        let visible = screen.visibleFrame
        panel.setFrameOrigin(NSPoint(x: visible.midX - Self.size.width / 2, y: visible.maxY - Self.size.height - 8))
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
        // Nothing to choose from yet (the pill is up while live is still starting): no dropdown.
        chip.isHidden = harnesses.isEmpty
        // With no dropdown the line has the whole pill: that is when it carries a reason
        // ("Codex is not installed…") that a narrow line cut short.
        label.frame.size.width = chip.isHidden ? Self.wideText : Self.narrowText
        select(selected)
    }

    func select(_ id: String) {
        selected = id
        if let index = popup.itemArray.firstIndex(where: { $0.representedObject as? String == id }) { popup.selectItem(at: index) }
        // A pop-up button moves its own check mark to whatever was picked last, so the voice
        // item's mark is put back every time the selection changes.
        popup.itemArray.first { $0.representedObject as? String == Self.voiceID }?.state = voiceOn ? .on : .off
    }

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

    func set(state: String, text: String) {
        let color = LiveTheme.stateColor(state)
        dot.layer?.backgroundColor = color.cgColor
        dot.layer?.shadowColor = color.cgColor
        let line = text.isEmpty ? Self.defaultText(state, key: keyLabel) : text
        label.stringValue = line
        label.toolTip = line
        // A command being run reads better in the light colour; idle text sits back.
        label.textColor = state == "idle" && text.isEmpty ? LiveTheme.muted : LiveTheme.copy
        panel.setAccessibilityValue("\(state): \(line)")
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
        } else if id != selected || repicks {
            // Also the agent already shown: choosing it again is how to retry one that did not start.
            selected = id
            onPick(id)
        }
    }
}
