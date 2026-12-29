import AppKit
import AVFoundation
import ImageIO
import SwiftUI

/// What the tray shows. `MacroPanel` fills it in and is told what the person did through `act`.
@MainActor @Observable
final class MacroTrayModel {
    var face = MacroFace.closed
    /// The panel has the keyboard: only then do digits and R mean something.
    var keyboard = false
    /// Something went wrong, in the CLI's words.
    var problem = ""

    var rows: [MacroRow] = []
    var bytes = 0.0
    /// The agent that may name the steps and look for a control that changed. Only these two can be given the steps with nothing they could run.
    var namer: String?
    var setup = MacroSettings()
    var more = false
    var windows: [MacroWindow] = []
    var window: Int?
    var review: MacroReview?
    var detail: MacroDetail?
    var at = 0
    var ask: MacroActivity.Ask?
    var values: [String: String] = [:]
    var record: MacroRecord?
    var view = "pictures"
    var verdict: MacroVerdict?
    var savedTo: String?

    @ObservationIgnored var act: (MacroAction) -> Void = { _ in }

    var width: CGFloat { face == .ask && ask?.kind == "repair" ? 620 : face == .proof && savedTo != nil ? 700 : face.width }

    func show(_ record: MacroRecord) {
        self.record = record
        view = record.level
        // The last thing that really happened, not a step that never did.
        at = record.steps.lastIndex(where: \.happened) ?? max(0, record.steps.count - 1)
        verdict = nil
        savedTo = nil
    }
}

/// The look of the approved design in SwiftUI: the pill's palette and typefaces.
enum MacroLook {
    static func color(_ color: NSColor) -> Color { Color(nsColor: color) }
    static let copy = color(LiveTheme.copy), muted = color(LiveTheme.muted), light = color(LiveTheme.light)
    static let blue = color(LiveTheme.blue), info = color(LiveTheme.info), green = color(LiveTheme.green), gold = color(LiveTheme.gold)
    static let raised = color(LiveTheme.raised), well = color(LiveTheme.color(0x0d1119)), paper = color(LiveTheme.color(0xe8ebf0))
    static let edge = Color.white.opacity(0.09), wash = Color.white.opacity(0.047)

    /// Raleway with figures that stand on the line: "18.40" reads as a number.
    @MainActor static func text(_ size: CGFloat) -> NSFont {
        let font = LiveTheme.text(size)
        let figures = font.fontDescriptor.addingAttributes([.featureSettings: [[NSFontDescriptor.FeatureKey.typeIdentifier: kNumberCaseType, NSFontDescriptor.FeatureKey.selectorIdentifier: kUpperCaseNumbersSelector]]])
        return NSFont(descriptor: figures, size: size) ?? font
    }
    @MainActor static func body(_ size: CGFloat) -> Font { Font(text(size) as CTFont) }
    @MainActor static func label(_ size: CGFloat) -> Font { Font(LiveTheme.label(size) as CTFont) }
}

/// The SwiftUI view in the pill's panel. It takes the first click while the panel is not key.
@MainActor
final class MacroTrayHost: NSHostingView<MacroTray> {
    init(_ model: MacroTrayModel) {
        super.init(rootView: MacroTray(model: model))
        sizingOptions = [.intrinsicContentSize]
        autoresizingMask = [.minYMargin]
    }
    required init(rootView: MacroTray) { super.init(rootView: rootView) }
    required init?(coder: NSCoder) { nil }

    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

    func height(for width: CGFloat) -> CGFloat {
        layoutSubtreeIfNeeded()
        return fittingSize.height
    }
}

struct MacroTray: View {
    @Bindable var model: MacroTrayModel
    @Environment(\.accessibilityReduceMotion) private var still

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Group {
                switch model.face {
                case .macros: MacroListFace(model: model)
                case .setup: MacroSetupFace(model: model)
                case .review: MacroReviewFace(model: model)
                case .steps: MacroStepsFace(model: model)
                case .ask: MacroAskFace(model: model)
                case .proof: MacroProofFace(model: model)
                default: EmptyView()
                }
            }
            .id(model.face)
            .transition(.opacity.combined(with: .offset(y: still ? 0 : -6)))
        }
        .animation(.easeOut(duration: 0.28), value: model.face)
        .padding(.horizontal, 16)
        .padding(.bottom, 14)
        .frame(width: model.width, alignment: .topLeading)
        .fixedSize(horizontal: false, vertical: true)
        // The pill follows what is in the tray: a note that appears, a row that opens.
        .onGeometryChange(for: CGFloat.self, of: \.size.height) { _ in DispatchQueue.main.async { model.act(.resized) } }
        .frame(maxHeight: .infinity, alignment: .top)
        .font(MacroLook.body(13.5))
        .foregroundStyle(MacroLook.copy)
        .environment(\.colorScheme, .dark)
        .environment(\.returnPresses, model.face == .macros)
    }
}

// MARK: parts

extension EnvironmentValues {
    /// Return presses the control Tab has reached. On a face with one main button Return is that button's.
    @Entry var returnPresses = false
}

/// One thing to press: with the mouse, with Space or Return once Tab has reached it, or from
/// VoiceOver. macOS leaves buttons out of Tab unless a setting is on, so this asks to be in it.
private struct Press<Content: View>: View {
    var label: String
    var selected: Bool?
    var hint = ""
    var radius: CGFloat = 14
    /// Tab has reached it: a list brings it into view.
    var reached: () -> Void = {}
    var action: () -> Void
    @ViewBuilder var content: (_ over: Bool) -> Content
    @State private var over = false
    @State private var byKey = false
    @FocusState private var focused: Bool
    @Environment(\.returnPresses) private var returnPresses

    var body: some View {
        // One stop for Tab whatever the setting is: the box round the button, never the button too.
        ZStack { Button(action: action) { content(over || focused && byKey).contentShape(Rectangle()) }.buttonStyle(.plain).focusable(false) }
            .focusable(interactions: .edit)
            .focused($focused)
            .onChange(of: focused) { byKey = focused && NSApplication.shared.currentEvent?.type == .keyDown; if byKey { reached() } }
            .focusEffectDisabled()
            .overlay(RoundedRectangle(cornerRadius: radius + 2).stroke(MacroLook.info, lineWidth: 2).padding(-3).opacity(focused && byKey ? 1 : 0))
            .onKeyPress(keys: returnPresses ? [.space, .return] : [.space]) { _ in action(); return .handled }
            .onHover { over = $0 }
            .accessibilityLabel(label)
            .accessibilityHint(hint)
            .accessibilityAddTraits(selected == true ? .isSelected : [])
    }
}

private struct Icon: View {
    var name: String
    var size: CGFloat = 13
    var stroke = 1.7
    var body: some View { Image(nsImage: PillIcon.image(name, size: size, stroke: stroke)).renderingMode(.template).accessibilityHidden(true) }
}

private struct WideButton: View {
    var words: String
    var main = false
    var sure = false
    var action: () -> Void
    var body: some View {
        Press(label: words, radius: 18, action: action) { over in
            Text(words).font(MacroLook.label(12.5)).foregroundStyle(MacroLook.light).lineLimit(1)
                .padding(.horizontal, 17).frame(height: 36)
                .background(Capsule().fill(main ? (over ? MacroLook.color(LiveTheme.color(0x1f69ff)) : MacroLook.blue) : Color.white.opacity(over ? 0.07 : 0)))
                .overlay(Ring(color: sure ? MacroLook.gold : Color.white.opacity(main ? 0 : 0.18)))
        }
        .fixedSize()
        .modifier(MainKey(on: main))
    }
}

private struct Ring: View {
    var color: Color
    var body: some View { Capsule(style: .circular).inset(by: 0.5).stroke(color, lineWidth: 1) }
}

/// Return presses the one main button of a face.
private struct MainKey: ViewModifier {
    var on: Bool
    func body(content: Content) -> some View { if on { content.keyboardShortcut(.defaultAction) } else { content } }
}

private struct RecordButton: View {
    var main = false
    var action: () -> Void
    var body: some View {
        Press(label: "Record", radius: 18, action: action) { over in
            HStack(spacing: 9) { Circle().fill(MacroLook.color(LiveTheme.color(0xff3b30))).frame(width: 12, height: 12); Text("Record").font(MacroLook.label(12.5)) }
                .foregroundStyle(MacroLook.color(LiveTheme.color(0x10151f)))
                .padding(.leading, 13).padding(.trailing, 17).frame(height: 36)
                .background(Capsule().fill(over ? MacroLook.color(LiveTheme.color(0xe6edff)) : .white))
        }
        .fixedSize()
        .modifier(MainKey(on: main))
    }
}

private struct Link: View {
    var words: String
    var action: () -> Void
    var body: some View {
        Press(label: words, radius: 6, action: action) { over in
            Text(words).font(MacroLook.label(11.5)).foregroundStyle(over ? .white : MacroLook.info).padding(.horizontal, 4).padding(.vertical, 6)
        }.fixedSize()
    }
}

/// A switch in words, such as "Amount: ask me each time".
private struct Toggle: View {
    var words: String
    var on: Bool
    /// The agent suggests it and the person has not taken it up.
    var suggested = false
    var action: () -> Void
    var body: some View {
        Press(label: words, selected: on, hint: suggested ? "Suggested" : "", radius: 15, action: action) { over in
            Text(words).font(MacroLook.label(11.5)).foregroundStyle(on ? MacroLook.color(LiveTheme.color(0xcfe0ff)) : over ? MacroLook.light : MacroLook.muted).lineLimit(1)
                .padding(.horizontal, 13).frame(height: 30)
                .background(Capsule().fill(on ? MacroLook.blue.opacity(0.2) : .clear))
                .overlay(Ring(color: on ? MacroLook.color(LiveTheme.color(0x4a83ff)) : suggested ? MacroLook.gold : Color.white.opacity(0.14)))
        }.fixedSize()
    }
}

/// Steps, Pictures, Video.
private struct Levels: View {
    var chosen: String
    var highest = "video"
    var pick: (String) -> Void
    var body: some View {
        HStack(spacing: 0) {
            ForEach(MacroSettings.levels, id: \.self) { level in
                let off = MacroSettings.levels.firstIndex(of: level)! > MacroSettings.levels.firstIndex(of: highest) ?? 2
                Press(label: level.capitalized, selected: level == chosen, action: { pick(level) }) { over in
                    Text(level.capitalized).font(MacroLook.label(11.5)).foregroundStyle(level == chosen || over ? .white : MacroLook.muted)
                        .padding(.horizontal, 14).frame(height: 27)
                        .background(Capsule().fill(level == chosen ? MacroLook.raised : .clear).shadow(color: .black.opacity(level == chosen ? 0.45 : 0), radius: 1.5, y: 1))
                }.disabled(off).opacity(off ? 0.3 : 1)
            }
        }
        .padding(3).background(Capsule().fill(MacroLook.well)).fixedSize()
        .accessibilityElement(children: .contain).accessibilityLabel("What to keep")
    }
}

private struct Small: View {
    var words: String
    var body: some View { Text(words.uppercased()).font(MacroLook.label(9.5)).kerning(1.5).foregroundStyle(MacroLook.muted).fixedSize() }
}

/// The line under everything, with the buttons.
private struct Foot<Content: View>: View {
    var line = true
    @ViewBuilder var content: Content
    var body: some View {
        VStack(spacing: 0) {
            if line { Rectangle().fill(MacroLook.edge).frame(height: 1).padding(.top, 13).padding(.bottom, 12) } else { Color.clear.frame(height: 6) }
            HStack(spacing: 10) { content }.frame(minHeight: 36)
        }
    }
}

private struct Note: View {
    var icon: String
    var words: String
    var tone: Color
    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 7) {
            Icon(name: icon, size: 14).foregroundStyle(tone).alignmentGuide(.firstTextBaseline) { $0[.bottom] - 3 }
            Text(words).font(MacroLook.body(12.5)).fixedSize(horizontal: false, vertical: true)
        }
        .padding(.horizontal, 11).padding(.vertical, 6).background(RoundedRectangle(cornerRadius: 10).fill(MacroLook.wash))
        .accessibilityElement(children: .combine)
    }
}

private struct Problem: View {
    var words: String
    var body: some View { if let first = words.first { Note(icon: "ask", words: first.uppercased() + words.dropFirst(), tone: MacroLook.gold).padding(.top, 11) } }
}

/// Pictures from disk, made small off the main thread and kept.
@MainActor
enum MacroPictures {
    private static var known: [String: NSImage] = [:]

    static func kept(_ path: String, _ size: CGFloat) -> NSImage? { known["\(path) \(Int(size))"] }

    nonisolated static func read(_ path: String, _ size: CGFloat) -> CGImage? {
        guard let source = CGImageSourceCreateWithURL(URL(fileURLWithPath: path) as CFURL, nil) else { return nil }
        return CGImageSourceCreateThumbnailAtIndex(source, 0, [kCGImageSourceCreateThumbnailFromImageAlways: true, kCGImageSourceThumbnailMaxPixelSize: size * 2, kCGImageSourceCreateThumbnailWithTransform: true] as CFDictionary)
    }

    @discardableResult static func keep(_ image: CGImage?, _ path: String, _ size: CGFloat) -> NSImage? {
        guard let image else { return nil }
        if known.count > 200 { known.removeAll() }
        let out = NSImage(cgImage: image, size: .zero)
        known["\(path) \(Int(size))"] = out
        return out
    }
}

/// A picture in a rounded box: cut to fill it, or whole. With no picture, the app's own icon.
private struct Shot: View {
    var path: String?
    var bundleId: String?
    var width: CGFloat
    var height: CGFloat
    var radius: CGFloat = 11
    var whole = false
    /// Where the control is. With a zoom the picture is a close-up of it, as large as the design draws it.
    var spot: MacroSpot?
    var zoom: Double?
    var ring = true
    @State private var image: NSImage?

    private var size: CGFloat { max(width, height) * (spot == nil || zoom == nil ? 1 : 3) }

    var body: some View {
        ZStack {
            MacroLook.paper
            if let image = image ?? path.flatMap({ MacroPictures.kept($0, size) }) {
                if let spot, let zoom { close(image, spot, spot.closeUp(of: image.size, in: CGSize(width: width, height: height), zoom: zoom)) } else if let spot, whole {
                    close(image, spot, (CGSize(width: width, height: height), .zero, width / (spot.across ?? 1100)))
                } else { Image(nsImage: image).resizable().aspectRatio(contentMode: whole ? .fit : .fill) }
            } else if let bundleId, let app = NSWorkspace.shared.urlForApplication(withBundleIdentifier: bundleId) {
                Image(nsImage: NSWorkspace.shared.icon(forFile: app.path)).resizable().frame(width: min(56, height * 0.6), height: min(56, height * 0.6))
            } else {
                Icon(name: "tab", size: min(34, height * 0.4), stroke: 1.35).foregroundStyle(MacroLook.color(LiveTheme.color(0x9aa4b4)))
            }
        }
        .frame(width: width, height: height).clipShape(RoundedRectangle(cornerRadius: radius))
        .overlay(RoundedRectangle(cornerRadius: radius).stroke(Color.white.opacity(0.12)))
        .accessibilityHidden(true)
        .task(id: path) {
            image = nil
            guard let path, MacroPictures.kept(path, size) == nil else { return }
            let size = size, read = await Task.detached { MacroPictures.read(path, size) }.value
            if !Task.isCancelled { image = MacroPictures.keep(read, path, size) }
        }
    }

    /// The design's ring: six points round the control, two points of blue and four of a lighter one outside it.
    private func close(_ image: NSImage, _ spot: MacroSpot, _ view: (size: CGSize, origin: CGPoint, scale: Double)) -> some View {
        let (whole, origin, scale) = view, gap = 6 * scale, corner = 12 * scale
        return Image(nsImage: image).resizable().interpolation(.high).frame(width: whole.width, height: whole.height)
            .overlay(alignment: .topLeading) {
                if ring {
                    ZStack {
                        RoundedRectangle(cornerRadius: corner + 4).stroke(MacroLook.blue.opacity(0.22), lineWidth: 4).padding(-4)
                        RoundedRectangle(cornerRadius: corner + 1).stroke(MacroLook.blue, lineWidth: 2).padding(-1)
                    }
                    .frame(width: spot.w * whole.width + 2 * gap, height: spot.h * whole.height + 2 * gap)
                    .offset(x: spot.x * whole.width - gap, y: spot.y * whole.height - gap)
                }
            }
            .offset(x: origin.x, y: origin.y).frame(width: width, height: height, alignment: .topLeading)
    }
}

// MARK: faces

private struct MacroListFace: View {
    var model: MacroTrayModel
    var body: some View {
        ScrollViewReader { scroll in
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(alignment: .top, spacing: 12) {
                    ForEach(Array(model.rows.enumerated()), id: \.element.id) { index, row in Tile(model: model, row: row, number: index + 1) { scroll.scrollTo(row.id) } }
                }.padding(.horizontal, 2).padding(.top, 8).padding(.bottom, 4)
            }.padding(.horizontal, -2)
        }
        Problem(words: model.problem)
        Foot {
            RecordButton { model.act(.record) }
            Text(model.setup.words).foregroundStyle(MacroLook.muted).lineLimit(1).frame(maxWidth: .infinity, alignment: .leading)
            if model.bytes > 0 { Text("Records: \(MacroWords.size(model.bytes))").font(MacroLook.body(12)).foregroundStyle(MacroLook.muted).fixedSize().help("The space all records of your macros use on this Mac") }
            Link(words: "Change") { model.act(.setup) }
        }
    }

    private struct Tile: View {
        var model: MacroTrayModel
        var row: MacroRow
        var number: Int
        var reached: () -> Void
        @State private var over = false
        @Environment(\.accessibilityReduceMotion) private var still
        var body: some View {
            Press(label: "Run \(row.title)", hint: MacroWords.tile(row), reached: reached, action: { model.act(.run(row.name)) }) { near in
                VStack(alignment: .leading, spacing: 0) {
                    Shot(path: row.picture, bundleId: row.bundleId, width: 178, height: 108, spot: row.shot, zoom: 0.44, ring: false)
                        .overlay {
                            ZStack {
                                MacroLook.color(LiveTheme.color(0x0a1224)).opacity(0.4)
                                Circle().fill(MacroLook.blue).frame(width: 36, height: 36).overlay(Icon(name: "play", size: 15).foregroundStyle(.white))
                            }.clipShape(RoundedRectangle(cornerRadius: 11)).opacity(near ? 1 : 0)
                        }
                        .overlay(RoundedRectangle(cornerRadius: 11).stroke(MacroLook.blue, lineWidth: 2).opacity(near ? 1 : 0))
                        .shadow(color: MacroLook.color(LiveTheme.glow).opacity(near ? 0.4 : 0), radius: 12, y: 8)
                        .offset(y: near && !still ? -2 : 0)
                        .animation(.easeOut(duration: 0.16), value: near)
                    HStack(spacing: 8) {
                        Text(row.title).font(MacroLook.label(12)).foregroundStyle(MacroLook.light).lineLimit(1).frame(maxWidth: .infinity, alignment: .leading)
                        if number < 10 {
                            // The number is a key only while the panel has the keyboard.
                            Text("\(number)").font(MacroLook.label(10)).foregroundStyle(MacroLook.copy).frame(minWidth: 17, minHeight: 17)
                                .background(RoundedRectangle(cornerRadius: 5).fill(MacroLook.raised)).opacity(model.keyboard ? 1 : 0.45)
                        }
                    }.padding(.horizontal, 2).padding(.top, 9).padding(.bottom, 1)
                    (Text(MacroWords.tile(row, ran: false)).foregroundStyle(MacroLook.muted) + Text(row.ran ?? "").foregroundStyle(row.ran == "Needs a look" ? MacroLook.gold : MacroLook.muted)).font(MacroLook.body(12)).lineLimit(1).padding(.horizontal, 2)
                }.frame(width: 178, alignment: .leading)
            }
            .overlay(alignment: .topTrailing) {
                Press(label: "See the steps of \(row.title)", radius: 12, action: { model.act(.steps(row.name)) }) { near in
                    Icon(name: "more", size: 13).foregroundStyle(.white).frame(width: 24, height: 24)
                        .background(Circle().fill(MacroLook.color(LiveTheme.surface).opacity(0.88))).opacity(over || near ? 1 : 0)
                }.padding(6)
            }
            .onHover { over = $0 }
        }
    }
}

private struct MacroSetupFace: View {
    @Bindable var model: MacroTrayModel
    var body: some View {
        HStack(alignment: .top, spacing: 6) {
            ForEach(["tab", "window", "screen"], id: \.self) { source in
                tile(source, MacroWords.sources[source]!, on: model.setup.source == source) { model.setup.source = source; model.window = nil }
            }
            Rectangle().fill(MacroLook.edge).frame(width: 1).padding(.vertical, 8).padding(.horizontal, 6)
            tile("mic", "Microphone", on: model.setup.mic) { model.setup.mic.toggle() }
            tile("network", "Network", on: model.setup.network) { model.setup.network.toggle() }
            tile("more", "More", on: false) { model.more.toggle() }.accessibilityValue(model.more || !model.setup.also.isEmpty ? "Open" : "Closed")
        }.fixedSize(horizontal: false, vertical: true).padding(.top, 6)
        if model.setup.source == "window", model.windows.count > 1 {
            Flow(spacing: 8) {
                ForEach(model.windows.prefix(6)) { window in
                    Toggle(words: window.words, on: window.windowId == (model.window ?? model.windows.first?.windowId)) { model.window = window.windowId }
                }
            }.padding(.top, 12)
        }
        if model.more || !model.setup.also.isEmpty {
            Flow(spacing: 8) {
                ForEach(MacroSettings.extras, id: \.self) { extra in
                    Toggle(words: MacroWords.extras[extra]!, on: model.setup.also.contains(extra)) {
                        if let index = model.setup.also.firstIndex(of: extra) { model.setup.also.remove(at: index) } else { model.setup.also.append(extra) }
                    }
                }
                if let namer = model.namer { Toggle(words: "Let \(namer) help with the steps", on: model.setup.describe) { model.setup.describe.toggle() } }
            }.padding(.top, 12)
        }
        HStack(spacing: 14) {
            Small(words: "Keep")
            Levels(chosen: model.setup.keep) { model.setup.keep = $0 }
            Text(MacroWords.levels[model.setup.keep] ?? "").font(MacroLook.body(12.5)).foregroundStyle(MacroLook.muted).fixedSize(horizontal: false, vertical: true)
        }.padding(.top, 12)
        if model.setup.source == "tab", let front = model.windows.first, !front.isBrowser {
            Note(icon: "ask", words: "\(front.app) is in front. Bring your browser to the front, or choose Window.", tone: MacroLook.gold).padding(.top, 11)
        }
        Problem(words: model.problem)
        Foot {
            Text(model.setup.keep == "video" ? "Video shows everything in the window." : "Passwords are never kept.").foregroundStyle(MacroLook.muted).frame(maxWidth: .infinity, alignment: .leading)
            RecordButton(main: true) { model.act(.record) }
        }
    }

    private func tile(_ icon: String, _ words: String, on: Bool, action: @escaping () -> Void) -> some View {
        Press(label: words, selected: on, radius: 13, action: action) { over in
            VStack(spacing: 6) { Icon(name: icon, size: 25, stroke: 1.35); Text(words).font(MacroLook.label(11)).lineLimit(1).fixedSize() }
                .foregroundStyle(on ? .white : over ? MacroLook.light : MacroLook.muted)
                .padding(.top, 11).padding(.bottom, 9).frame(maxWidth: .infinity)
                .background(RoundedRectangle(cornerRadius: 13).fill(on ? MacroLook.blue : Color.white.opacity(over ? 0.047 : 0)))
        }
    }
}

private struct MacroReviewFace: View {
    @Bindable var model: MacroTrayModel
    @State private var at: Int?
    @State private var sure = false

    var body: some View {
        if let review = model.review {
            NameField(label: "Macro name", text: Binding(get: { model.review?.title ?? "" }, set: { model.review?.title = $0 }))
            ScrollViewReader { scroll in
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(alignment: .top, spacing: 10) {
                        ForEach(Array(review.rows.enumerated()), id: \.element.id) { index, row in cell(row, index + 1, last: review.rows.count == 1) { scroll.scrollTo(row.id) } }
                    }.padding(.horizontal, 2).padding(.top, 8).padding(.bottom, 6)
                }.padding(.horizontal, -2)
            }
            if let row = review.rows.first(where: { $0.id == at }) {
                VStack(alignment: .leading, spacing: 8) {
                    if let said = row.step.said { Text("You said: \"\(said)\"").font(MacroLook.body(12)).foregroundStyle(MacroLook.muted) }
                    Command(text: row.step.command)
                }.padding(.top, 6)
            }
            Flow(spacing: 7) {
                ForEach(review.rows) { row in
                    if let input = row.step.input {
                        Toggle(words: "\(input.label): \(row.input ? "ask me each time" : "same every time")", on: row.input, suggested: row.step.suggest?.contains("input") == true) { flip(row.id, \.input) }
                    }
                }
                ForEach(review.rows) { row in
                    if row.ask || row.step.ask == true || row.id == at || row.step.suggest?.contains("ask") == true {
                        Toggle(words: "\(row.step.label): \(row.ask ? "ask me first" : "don't ask")", on: row.ask, suggested: row.step.suggest?.contains("ask") == true) { flip(row.id, \.ask) }
                    }
                }
                ForEach(review.rows) { row in if let problem = row.step.problem { Note(icon: "lock", words: "Step \(row.id): \(problem)", tone: MacroLook.gold) } }
                HStack(spacing: 7) {
                    Icon(name: "check", size: 14).foregroundStyle(MacroLook.green)
                    Text("Done when:").font(MacroLook.body(12.5)).fixedSize()
                    TextField("", text: Binding(get: { model.review?.doneWhen ?? "" }, set: { model.review?.doneWhen = $0 }), prompt: Text("words on the last page").foregroundStyle(MacroLook.muted))
                        .textFieldStyle(.plain).font(MacroLook.body(12.5)).accessibilityLabel("Done when the page says").frame(minWidth: 190)
                }.padding(.horizontal, 11).padding(.vertical, 6).background(RoundedRectangle(cornerRadius: 10).fill(MacroLook.wash)).frame(maxWidth: 420)
            }.padding(.top, 11)
            Problem(words: model.problem)
            Foot {
                WideButton(words: sure ? "Discard this recording?" : "Discard", sure: sure) { if sure { model.act(.discardDraft) } else { sure = true } }
                Spacer()
                WideButton(words: "Try it") { model.act(.save(andRun: true)) }
                WideButton(words: "Save macro", main: true) { model.act(.save(andRun: false)) }
            }
        }
    }

    private func flip(_ n: Int, _ what: WritableKeyPath<MacroReview.Row, Bool>) {
        guard let index = model.review?.rows.firstIndex(where: { $0.id == n }) else { return }
        model.review?.rows[index][keyPath: what].toggle()
    }

    private func cell(_ row: MacroReview.Row, _ number: Int, last: Bool, reached: @escaping () -> Void) -> some View {
        Press(label: "Step \(number): \(row.step.label)", selected: at == row.id, hint: "Shows the command", radius: 9, reached: reached, action: { at = at == row.id ? nil : row.id }) { _ in
            VStack(alignment: .leading, spacing: 0) {
                Shot(path: row.step.picture, width: 132, height: 84, radius: 9, spot: row.step.shot, zoom: 0.5)
                    .overlay { if row.step.problem != nil { MacroLook.color(LiveTheme.color(0x0a1224)).opacity(0.55).clipShape(RoundedRectangle(cornerRadius: 9)); Icon(name: "lock", size: 22).foregroundStyle(MacroLook.gold) } }
                    .overlay(RoundedRectangle(cornerRadius: 9).stroke(MacroLook.blue, lineWidth: 2).opacity(at == row.id ? 1 : 0))
                (Text("\(number)  ").font(MacroLook.label(10)).foregroundStyle(MacroLook.muted) + Text(row.step.label)).font(MacroLook.body(12))
                    .fixedSize(horizontal: false, vertical: true).padding(.top, 7).padding(.horizontal, 1)
                if row.step.suggest?.contains("drop") == true { Text("Looks like a slip").font(MacroLook.body(11.5)).foregroundStyle(MacroLook.gold).padding(.horizontal, 1) }
            }.frame(width: 132, alignment: .leading)
        }
        .overlay(alignment: .topTrailing) {
            if !last { Remove(label: "Remove step \(number)", always: row.step.suggest?.contains("drop") == true) { model.review?.rows.removeAll { $0.id == row.id } } }
        }
    }

    private struct Remove: View {
        var label: String
        var always: Bool
        var action: () -> Void
        var body: some View {
            Press(label: label, radius: 11, action: action) { near in
                Icon(name: "x", size: 12).foregroundStyle(.white).frame(width: 22, height: 22).background(Circle().fill(MacroLook.color(LiveTheme.surface).opacity(0.91))).opacity(near || always ? 1 : 0)
            }.padding(5)
        }
    }
}

/// The command behind a step's words.
private struct Command: View {
    var text: String?
    var body: some View {
        if let text, !text.isEmpty {
            Text(text).font(.system(size: 11.5, design: .monospaced)).foregroundStyle(MacroLook.copy).textSelection(.enabled).fixedSize(horizontal: false, vertical: true).lineLimit(4)
                .padding(.horizontal, 11).padding(.vertical, 7).frame(maxWidth: .infinity, alignment: .leading).background(RoundedRectangle(cornerRadius: 10).fill(MacroLook.well))
                .accessibilityLabel("Command: \(text)")
        }
    }
}

private struct NameField: View {
    var label: String
    @Binding var text: String
    var width: CGFloat?
    /// Has the cursor, with all of its text picked, as soon as the pill has the keyboard: what is typed next replaces it.
    var first = false
    var keyboard = false
    var onFocus: () -> Void = {}
    var submit: () -> Void = {}
    @FocusState private var focused: Bool
    var body: some View {
        TextField("", text: $text).textFieldStyle(.plain).font(MacroLook.label(13.5)).foregroundStyle(.white).focused($focused).onSubmit(submit).accessibilityLabel(label)
            .padding(.horizontal, 13).frame(height: 36).frame(maxWidth: width ?? .infinity)
            .background(RoundedRectangle(cornerRadius: 12).fill(MacroLook.well)).overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(MacroLook.edge))
            .overlay(RoundedRectangle(cornerRadius: 14).stroke(MacroLook.info, lineWidth: 2).padding(-3).opacity(focused ? 1 : 0))
            .onChange(of: focused) { if focused { onFocus() } }
            .onChange(of: first && keyboard, initial: true) { _, now in
                guard now else { return }
                focused = true
                DispatchQueue.main.async { NSApp.sendAction(#selector(NSText.selectAll(_:)), to: nil, from: nil) }
            }
    }
}

private struct MacroStepsFace: View {
    @Bindable var model: MacroTrayModel
    var body: some View {
        if let detail = model.detail {
            let step = detail.steps.indices.contains(model.at) ? detail.steps[model.at] : detail.steps.first
            HStack(alignment: .top, spacing: 18) {
                VStack(alignment: .leading, spacing: 9) {
                    Shot(path: step?.picture, bundleId: detail.bundleId, width: 414, height: 226, radius: 9, spot: step?.shot, zoom: 0.8)
                    Command(text: step?.command)
                }
                StepList(steps: detail.steps.map { step in
                    StepList.Row(id: step.n, words: step.label, small: [step.input != nil ? "Asks you each time" : "", step.ask == true ? "Asks you first" : "", step.said.map { "You said: \"\($0)\"" } ?? ""].filter { !$0.isEmpty })
                }, at: $model.at)
            }.padding(.top, 8)
            Problem(words: model.problem)
            Foot {
                WideButton(words: "Run", main: true) { model.act(.run(detail.name)) }
                if let record = detail.lastRecord { WideButton(words: "See proof") { model.act(.proof(record)) } }
                Spacer()
                Small(words: "Keep when it runs")
                Levels(chosen: detail.keep ?? "pictures") { model.act(.keep($0)) }
            }
        }
    }
}

private struct StepList: View {
    struct Row: Identifiable { var id: Int; var words: String; var small: [String]; var bad = false }
    var steps: [Row]
    @Binding var at: Int
    var picked: (Int) -> Void = { _ in }
    var body: some View {
        ScrollViewReader { scroll in
            ScrollView(showsIndicators: false) {
                VStack(spacing: 0) {
                    ForEach(Array(steps.enumerated()), id: \.element.id) { index, row in
                        Press(label: "Step \(index + 1): \(row.words). \(row.small.joined(separator: ". "))", selected: index == at, radius: 9, action: { at = index; picked(index) }) { over in
                            HStack(alignment: .firstTextBaseline, spacing: 6) {
                                Text("\(index + 1)").font(MacroLook.label(10.5)).foregroundStyle(MacroLook.muted).frame(width: 20, alignment: .leading)
                                VStack(alignment: .leading, spacing: 1) {
                                    Text(row.words).font(MacroLook.body(13)).foregroundStyle(index == at ? .white : MacroLook.copy).fixedSize(horizontal: false, vertical: true)
                                    ForEach(row.small, id: \.self) { Text($0).font(MacroLook.body(11.5)).foregroundStyle(row.bad ? MacroLook.gold : MacroLook.muted).fixedSize(horizontal: false, vertical: true) }
                                }.frame(maxWidth: .infinity, alignment: .leading)
                            }
                            .padding(.horizontal, 9).padding(.vertical, 7)
                            .background(RoundedRectangle(cornerRadius: 9).fill(index == at ? MacroLook.blue.opacity(0.25) : Color.white.opacity(over ? 0.047 : 0)))
                        }.id(index)
                    }
                }.padding(3)
            }.padding(-3)
            .frame(maxHeight: 300).fixedSize(horizontal: false, vertical: steps.count < 7)
            .onChange(of: at) { scroll.scrollTo(at) }
        }
        .frame(width: 236)
    }
}

private struct MacroAskFace: View {
    @Bindable var model: MacroTrayModel
    var body: some View {
        // Of another question it is another face: a press that began on one does not count for the next.
        if let ask = model.ask { face(ask).id(ask.id) }
    }

    @ViewBuilder private func face(_ ask: MacroActivity.Ask) -> some View {
        switch ask.kind {
        case "inputs":
            let fields = ask.fields ?? []
            if fields.count > 1 {
                ScrollViewReader { scroll in
                    ScrollView(showsIndicators: false) {
                        // The space around a field is its own, so that the ring around the one with the cursor is brought into view with it.
                        VStack(alignment: .leading, spacing: 0) { ForEach(fields, id: \.id) { one in field(one, ask, wide: true) { scroll.scrollTo(one.id) }.padding(.vertical, 4) } }.padding(.horizontal, 3)
                    }.padding(.horizontal, -3).padding(.vertical, -4)
                    // Half of the eighth field shows, so it can be seen that there are more.
                    .frame(maxHeight: 330).fixedSize(horizontal: false, vertical: fields.count < 8).padding(.top, 8)
                    // Tab goes by where things are: without this it would leave for the buttons at the first field that is out of sight.
                    .focusSection()
                }
            }
            Foot(line: fields.count > 1) {
                if let only = fields.first, fields.count == 1 { field(only, ask, wide: false) }
                Spacer()
                WideButton(words: "Stop") { model.act(.stop) }
                WideButton(words: ask.yes, main: true) { model.act(.answer("yes", to: ask.id)) }
            }
        case "repair":
            HStack(alignment: .top, spacing: 10) {
                side(ask.was)
                side(ask.now)
            }.padding(.top, 8)
            if let detail = ask.detail { Text(detail).foregroundStyle(MacroLook.muted).fixedSize(horizontal: false, vertical: true).padding(.top, 8) }
            Foot {
                WideButton(words: "Stop") { model.act(.stop) }
                Spacer()
                WideButton(words: "Use it once") { model.act(.answer("once", to: ask.id)) }
                WideButton(words: ask.yes, main: true) { model.act(.answer("update", to: ask.id)) }
            }
        default:
            Foot(line: false) {
                Text(ask.detail ?? "").foregroundStyle(MacroLook.muted).fixedSize(horizontal: false, vertical: true).frame(maxWidth: .infinity, alignment: .leading)
                if ask.kind == "judge" { WideButton(words: "No, it didn't") { model.act(.answer("wrong", to: ask.id)) } } else { WideButton(words: ask.kind == "start" ? "Not now" : "Stop") { model.act(.stop) } }
                WideButton(words: ask.yes, main: true) { model.act(.answer(ask.kind == "judge" ? "right" : "yes", to: ask.id)) }
            }
        }
    }

    private func field(_ it: MacroActivity.Field, _ ask: MacroActivity.Ask, wide: Bool, focused: @escaping () -> Void = {}) -> some View {
        HStack(spacing: 10) {
            Small(words: it.label).frame(width: wide ? 150 : nil, alignment: .leading)
            NameField(label: it.label, text: Binding(get: { model.values[it.id] ?? "" }, set: { model.values[it.id] = $0 }), width: wide ? nil : 200, first: it.id == ask.fields?.first?.id, keyboard: model.keyboard, onFocus: focused) { model.act(.answer("yes", to: ask.id)) }
        }
    }

    private func side(_ it: MacroActivity.Picture?) -> some View {
        VStack(alignment: .leading, spacing: 7) {
            Shot(path: it?.picture, width: 220, height: 110, radius: 9, spot: it?.shot, zoom: 0.8)
            Text(it?.caption ?? "").font(MacroLook.body(12)).fixedSize(horizontal: false, vertical: true).padding(.horizontal, 1)
        }.frame(width: 220, alignment: .leading).accessibilityElement(children: .combine)
    }
}

private struct MacroProofFace: View {
    @Bindable var model: MacroTrayModel
    @State private var film = Film()

    var body: some View {
        if let record = model.record {
            let step = record.steps.indices.contains(model.at) ? record.steps[model.at] : record.steps.last, size = Self.fit(step?.picture)
            HStack(spacing: 10) {
                Icon(name: record.confirmed == true ? "check" : "ask", size: 19).foregroundStyle(record.confirmed == true ? MacroLook.green : MacroLook.gold)
                VStack(alignment: .leading, spacing: 2) {
                    Text(claim(record)).font(MacroLook.label(14)).foregroundStyle(.white).fixedSize(horizontal: false, vertical: true)
                    if record.confirmed != true, let tally = record.tally { Text(tally).font(MacroLook.body(12.5)).foregroundStyle(MacroLook.muted) }
                }
            }.padding(.top, 4).padding(.bottom, 6).accessibilityElement(children: .combine)
            if model.view == "steps" { log(record) } else {
                HStack(alignment: .top, spacing: 18) {
                    VStack(alignment: .leading, spacing: 0) {
                        ZStack {
                            // The last picture shows what came of it all: no ring there.
                            Shot(path: step?.picture?.path, width: size.width, height: size.height, radius: 9, whole: true, spot: step?.n == record.steps.last(where: \.happened)?.n ? nil : step?.picture?.spot)
                            if model.view == "video", film.showing { FilmView(player: film.player).frame(width: 474, height: size.height).clipShape(RoundedRectangle(cornerRadius: 9)) }
                        }.frame(width: 474)
                        HStack(spacing: 16) {
                            Text(MacroWords.time(step?.at, "MMM d, yyyy, h:mm:ss a")).foregroundStyle(.white).fixedSize()
                            Text(MacroWords.place(step?.where)).lineLimit(1)
                            Spacer(minLength: 0)
                            Text(record.user ?? "").fixedSize()
                        }.font(MacroLook.label(10.5)).foregroundStyle(MacroLook.muted).frame(height: 26).padding(.top, 9)
                        if model.view == "video", let video = record.video { Timeline(film: film, video: video, left: Set(record.steps.indices.filter { !record.steps[$0].happened })) { model.at = $0 } }
                        Text(source(step)).font(MacroLook.body(11.5)).foregroundStyle(MacroLook.muted).padding(.top, 2)
                    }.frame(width: 474)
                    StepList(steps: rows(record), at: $model.at) { index in
                        if let marks = record.video?.marks, marks.indices.contains(index) { film.seek(marks[index]) }
                    }
                }.padding(.top, 8)
            }
            // Each redrawn picture says so under itself.
            ForEach((record.notSeen ?? []).filter { !$0.hasPrefix("Pictures marked as drawn") }, id: \.self) { Note(icon: "ask", words: $0, tone: MacroLook.gold).padding(.top, 8) }
            Problem(words: model.problem)
            Foot {
                Levels(chosen: model.view, highest: record.level) { film.pause(); model.view = $0 }
                Icon(name: "lock", size: 13.5).foregroundStyle(changed ? MacroLook.gold : MacroLook.muted).padding(.leading, 0)
                VStack(alignment: .leading, spacing: 2) {
                    Text(seal(record)).foregroundStyle(changed ? MacroLook.gold : MacroLook.muted).fixedSize(horizontal: false, vertical: true)
                    Text("Record \(record.id)").font(MacroLook.label(10.5)).foregroundStyle(MacroLook.muted).textSelection(.enabled)
                }.frame(maxWidth: .infinity, alignment: .leading)
                WideButton(words: "Save proof", main: true) { model.act(.export) }
            }
            .onAppear { if let path = record.video?.path { film.open(path) } }
            .onChange(of: record.id) { film.pause(); film.showing = false; if let path = record.video?.path { film.open(path) } }
            .onDisappear { film.pause() }
        }
    }

    private var changed: Bool { model.verdict?.ok == false }

    /// The whole window, as large as 474 by 290 allows.
    private static func fit(_ picture: MacroRecord.Picture?) -> CGSize {
        guard let w = picture?.w, let h = picture?.h, w > 0, h > 0 else { return CGSize(width: 434, height: 290) }
        let scale = min(474 / w, 290 / h)
        return CGSize(width: (w * scale).rounded(), height: (h * scale).rounded())
    }

    private func claim(_ record: MacroRecord) -> String {
        let said = record.claim ?? ""
        if record.confirmed == true, !said.isEmpty { return said }
        switch record.result { case "failed": return said.isEmpty ? "It did not finish" : said; case "stopped": return said.isEmpty ? "Stopped before the end" : said; default: return said.isEmpty ? "Finished, not confirmed" : "Finished, not confirmed: \(said)" }
    }

    private func seal(_ record: MacroRecord) -> String {
        if changed { return "Changed after it was sealed: " + (model.verdict?.changed ?? []).map(\.file).prefix(3).joined(separator: ", ") }
        guard let at = record.sealedAt else { return "Not sealed" }
        return "Sealed \(MacroWords.time(at, "h:mm:ss a")). Any change after that will show."
    }

    /// A picture says how it was made.
    private func source(_ step: MacroRecord.Step?) -> String {
        if model.view == "video", film.showing { return film.covered(model.record?.video) ? "The window was covered here, so this part of the video does not show the page." : "Video of the window" }
        switch step?.picture?.kind { case "window": return "Picture of the window, taken from the screen"; case "page": return "Redrawn from the page, not taken from the screen"; default: return "No picture of this step" }
    }

    private func rows(_ record: MacroRecord) -> [StepList.Row] {
        record.steps.map { step in
            let bad = step.outcome.map { $0 == "failed" || $0 == "unclear" } ?? ((step.code ?? 0) != 0)
            return StepList.Row(id: step.n, words: step.label, small: (step.happened ? (bad ? ["This step did not work"] : []) : [step.status ?? "Not done"]) + (step.net ?? []).prefix(2).map(MacroWords.request), bad: bad)
        }
    }

    private func log(_ record: MacroRecord) -> some View {
        ScrollView(showsIndicators: false) {
            VStack(spacing: 0) {
                ForEach(Array(zip(record.steps, rows(record)).enumerated()), id: \.offset) { index, pair in
                    if index > 0 { Rectangle().fill(MacroLook.edge).frame(height: 1) }
                    HStack(alignment: .firstTextBaseline, spacing: 0) {
                        Text(MacroWords.time(pair.0.at, "h:mm:ss a")).font(MacroLook.label(11)).foregroundStyle(MacroLook.muted).frame(width: 86, alignment: .leading)
                        VStack(alignment: .leading, spacing: 1) {
                            Text(pair.1.words).font(MacroLook.body(13))
                            ForEach(pair.1.small, id: \.self) { Text($0).font(MacroLook.body(11.5)).foregroundStyle(pair.1.bad ? MacroLook.gold : MacroLook.muted) }
                        }.frame(maxWidth: .infinity, alignment: .leading)
                    }.padding(.horizontal, 2).padding(.vertical, 6).accessibilityElement(children: .combine)
                }
            }
        }.frame(maxHeight: 340).fixedSize(horizontal: false, vertical: record.steps.count < 9).padding(.top, 6)
    }
}

/// The video of a record.
@MainActor @Observable
private final class Film {
    let player = AVPlayer()
    var now = 0.0
    var playing = false
    /// The picture of the step is shown until the person plays or moves the video.
    var showing = false
    @ObservationIgnored private var watch: Any?
    @ObservationIgnored private var path = ""

    func open(_ next: String) {
        guard next != path, FileManager.default.fileExists(atPath: next) else { return }
        path = next
        player.replaceCurrentItem(with: AVPlayerItem(url: URL(fileURLWithPath: next)))
        player.actionAtItemEnd = .pause
        if watch == nil {
            watch = player.addPeriodicTimeObserver(forInterval: CMTime(value: 1, timescale: 10), queue: .main) { [weak self] time in
                MainActor.assumeIsolated {
                    guard let self, self.playing else { return }
                    self.now = time.seconds * 1000
                    if self.player.timeControlStatus == .paused { self.playing = false }
                }
            }
        }
    }

    func toggle(_ length: Double) {
        guard !playing else { pause(); return }
        if now >= length - 100 { seek(0) }
        showing = true
        playing = true
        player.play()
    }
    func pause() { player.pause(); playing = false }
    func seek(_ ms: Double) {
        showing = true
        now = ms
        player.seek(to: CMTime(value: Int64(ms), timescale: 1000), toleranceBefore: .zero, toleranceAfter: .zero)
    }
    func covered(_ video: MacroRecord.Video?) -> Bool { video?.covered?.contains { now >= $0.from && now < $0.to } ?? false }
}

private struct FilmView: NSViewRepresentable {
    var player: AVPlayer
    func makeNSView(context: Context) -> NSView {
        let view = NSView()
        view.wantsLayer = true
        let layer = AVPlayerLayer(player: player)
        layer.videoGravity = .resizeAspect
        layer.backgroundColor = LiveTheme.color(0x0d1119).cgColor
        layer.autoresizingMask = [.layerWidthSizable, .layerHeightSizable]
        view.layer = layer
        return view
    }
    func updateNSView(_ view: NSView, context: Context) {}
}

/// The strip under the video: as long as the video, cut at each step, gold where the window was covered.
private struct Timeline: View {
    var film: Film
    var video: MacroRecord.Video
    /// Steps that did not happen have no line of their own.
    var left: Set<Int> = []
    var picked: (Int) -> Void

    /// Where each step begins and ends, in milliseconds. The first starts with the video.
    static func parts(_ marks: [Double], _ length: Double) -> [ClosedRange<Double>] {
        guard length > 0, !marks.isEmpty else { return [0...max(1, length)] }
        return marks.indices.map { k in
            let from = k == 0 ? 0 : min(marks[k], length), to = k + 1 < marks.count ? min(max(marks[k + 1], from), length) : length
            return from...max(from, to)
        }
    }

    var body: some View {
        let length = video.seconds * 1000, parts = Self.parts(video.marks ?? [], length)
        HStack(spacing: 8) {
            Press(label: film.playing ? "Pause" : "Play", radius: 9, action: { film.toggle(length) }) { _ in Icon(name: film.playing ? "pause" : "play", size: 14).foregroundStyle(.white).frame(width: 22, height: 22) }
            GeometryReader { space in
                let scale = space.size.width / max(1, length)
                ZStack(alignment: .topLeading) {
                    ForEach(parts.indices.filter { !left.contains($0) }, id: \.self) { k in
                        let part = parts[k], width = max(2, (part.upperBound - part.lowerBound) * scale - 3)
                        ZStack(alignment: .leading) {
                            Capsule().fill(Color.white.opacity(0.15))
                            Capsule().fill(MacroLook.info).frame(width: max(0, min(width, (film.showing ? film.now - part.lowerBound : length) * scale)))
                        }.frame(width: width, height: 4).clipShape(Capsule()).offset(x: part.lowerBound * scale, y: 5)
                    }
                    ForEach((video.covered ?? []).indices, id: \.self) { k in
                        let part = video.covered![k]
                        RoundedRectangle(cornerRadius: 1).fill(MacroLook.gold).frame(width: max(3, (part.to - part.from) * scale), height: 2).offset(x: part.from * scale, y: 12)
                    }
                }
                .frame(width: space.size.width, height: 18, alignment: .topLeading).contentShape(Rectangle())
                .gesture(DragGesture(minimumDistance: 0).onChanged { move(min(max(0, $0.location.x / scale), length), parts) })
            }.frame(height: 18)
            Text((film.showing ? MacroWords.clock(film.now) + " of " : "") + MacroWords.clock(length)).font(MacroLook.label(10.5)).foregroundStyle(MacroLook.muted).monospacedDigit().fixedSize()
        }
        .accessibilityElement(children: .contain).accessibilityLabel("Video, \(MacroWords.clock(length)) long")
        .onChange(of: film.now) { if film.playing, let k = parts.indices.last(where: { !left.contains($0) && parts[$0].lowerBound <= film.now }) { picked(k) } }
    }

    private func move(_ ms: Double, _ parts: [ClosedRange<Double>]) {
        film.seek(ms)
        if let k = parts.indices.last(where: { !left.contains($0) && parts[$0].lowerBound <= ms }) { picked(k) }
    }
}

/// Things side by side, going on to the next line when the width is used up.
private struct Flow: Layout {
    var spacing: CGFloat
    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let width = proposal.width ?? 600
        return CGSize(width: width, height: places(width, subviews).height)
    }
    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        for (view, spot) in zip(subviews, places(bounds.width, subviews).spots) { view.place(at: CGPoint(x: bounds.minX + spot.minX, y: bounds.minY + spot.minY), proposal: ProposedViewSize(spot.size)) }
    }
    private func places(_ width: CGFloat, _ subviews: Subviews) -> (spots: [CGRect], height: CGFloat) {
        var spots: [CGRect] = [], x: CGFloat = 0, y: CGFloat = 0, tall: CGFloat = 0
        for view in subviews {
            let size = view.sizeThatFits(ProposedViewSize(width: width, height: nil))
            if x > 0, x + size.width > width { x = 0; y += tall + spacing; tall = 0 }
            spots.append(CGRect(origin: CGPoint(x: x, y: y), size: size))
            x += size.width + spacing
            tall = max(tall, size.height)
        }
        return (spots, y + tall)
    }
}
