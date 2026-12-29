import AppKit
import SwiftUI
#if SWIFT_PACKAGE
import ThreebotMacCore
#endif

/// What the popover's SwiftUI part shows. The controller owns the rules (ThreebotMacCore) and
/// copies their result here; the views only read it and call back through the closures.
@MainActor
final class QuickComposeModel: ObservableObject {
    struct Chip: Identifiable, Equatable {
        let bot: QuickComposeBot
        /// The name, or `Name (slug)` when two Bots share it.
        let title: String
        /// How wide the title is drawn when selected, its widest.
        let titleWidth: Double
        var id: String { bot.slug }

        init(bot: QuickComposeBot, title: String) {
            self.bot = bot
            self.title = title
            let font = NSFont.systemFont(ofSize: Self.titleSize(bot.tier), weight: .semibold)
            titleWidth = Double((title as NSString).size(withAttributes: [.font: font]).width)
        }

        static func titleSize(_ tier: QuickComposeBot.Tier) -> CGFloat {
            switch tier {
            case .main: return 13
            case .pinned: return 12
            case .regular: return 11
            }
        }
    }

    enum ChatState: Equatable {
        case noServer
        case loadingBots
        case noBots
        case signedOut
        case botsFailed
        /// Neither this server's page nor its T3 can show chats here.
        case unavailable
        case loading
        case empty
        case failed
        case messages
    }

    typealias Notice = QuickComposeNotice

    @Published var chips: [Chip] = []
    @Published var selected: String?
    @Published var presence: [String: QuickComposeActivity] = [:]
    @Published var avatars: [String: NSImage] = [:]
    @Published var history: QuickComposeHistory? {
        didSet { if history != oldValue { newest = QuickComposePeek(of: history) } }
    }
    /// The chat's newest message on one line, read once for each `history`.
    private(set) var newest: QuickComposePeek?
    @Published var chatState: ChatState = .loadingBots
    @Published var banner: String?
    @Published var notice: Notice?
    @Published var hint: String?
    @Published var following = true
    @Published var unseen = 0
    @Published var showsTyping = false
    /// Bumped to ask the chat to scroll to its newest message.
    @Published var scrollTick = 0
    @Published var scrollAnimated = false
    /// Bumped to scroll the selected Bot back into view even when the selection did not change.
    @Published var revealTick = 0
    /// Where the chat opens when the person had left it scrolled up; nil opens at the newest message.
    @Published var arrival: QuickComposePlace?
    /// Changes when `arrival` was set again for the chat on screen: scroll there.
    @Published var arrivalTick = 0
    /// The popover is on screen. Nothing moves, blinks or loops while it is not.
    @Published var open = false
    /// How many times each Bot has hopped for a new reply.
    @Published var hops: [String: Int] = [:]
    /// Which way the last switch went, for the chat's slide: 1 right, -1 left.
    @Published var travel = 0.0
    /// Whether the chat is open, and the words on the button that opens it.
    @Published var drawer = QuickComposeDrawer()
    /// The chosen Bot has a reply nobody has looked at.
    @Published var selectedUnread = false
    /// How high the chat is once open. The composer's room comes after it.
    @Published var chatHeight: CGFloat = 0
    /// The closed popover's room for its notice, right above the composer.
    @Published var noticeHeight: CGFloat = 0
    /// The pointer is over the Bots or the line under them.
    @Published var hovering = false
    let faces = QuickComposeLiveFaces()
    let chat = QuickComposeChatGeometry()

    var onPress: (QuickComposePress) -> Void = { _ in }
    var onOpen: () -> Void = {}
    var onMenu: () -> Void = {}
    /// A list of messages drew its end, or that came into view or left it. The id is the list's own.
    var onEnd: (QuickComposeEnd, UUID) -> Void = { _, _ in }
    /// A Bot's chat moved in its scroll view, from where to where; true while a person holds it.
    var onMoved: (String, QuickComposeViewport?, QuickComposeViewport, Bool) -> Void = { _, _, _, _ in }
    var onJumpToLatest: () -> Void = {}
    var onToggleChat: () -> Void = {}

    var selectedChip: Chip? { chips.first { $0.id == selected } }

    var stage: QuickComposeStage { Self.stage(of: chips) }

    static func stage(of chips: [Chip]) -> QuickComposeStage {
        QuickComposeStage(bots: chips.map(\.bot), labels: Dictionary(chips.map { ($0.id, $0.titleWidth) }, uniquingKeysWith: { first, _ in first }))
    }

    /// What the closed popover says over the composer: the line about a send, else what keeps the person
    /// from their Bots. The open chat says both itself.
    var closedNotice: Notice? {
        if drawer.expanded { return nil }
        if let notice { return notice }
        switch chatState {
        case .noServer: return Notice(text: "Threebot is not running", action: .chooseServer, tone: .problem)
        case .signedOut: return Notice(text: "Sign in to message your Bots", action: .openApp, tone: .problem)
        case .noBots: return Notice(text: "No Bots on this server yet", action: .openApp, tone: .problem)
        case .botsFailed: return Notice(text: "Could not load your Bots", action: .openApp, tone: .problem)
        case .loadingBots, .unavailable, .loading, .empty, .failed, .messages: return nil
        }
    }

    /// The newest message, for as long as the pointer asks for it over the closed popover.
    var peek: QuickComposePeek? {
        QuickComposePeek.shows(over: hovering, expanded: drawer.expanded, ready: chatState == .messages, banner: banner != nil,
                               problem: closedNotice?.tone == .problem) ? newest : nil
    }

    func perform(_ action: Notice.Action) {
        switch action {
        case .openApp: onOpen()
        case .chooseServer: onMenu()
        }
    }

    func appearance(of chip: Chip) -> QuickComposeAppearance {
        QuickComposeAppearance(slug: chip.id, look: chip.bot.look, image: avatars[chip.id])
    }

    /// The words and dot beside the chat button, which itself says "New reply". While the chat is closed
    /// its banner (reconnecting) shows here too.
    var selectedStatus: (text: String, color: Color)? {
        guard let selected else { return nil }
        if !drawer.expanded, let banner { return (banner, Color(nsColor: .systemGray)) }
        if let activity = presence[selected], !activity.isUnread, let caption = activity.caption {
            switch activity {
            case .working: return (caption, Color(QuickComposeTheme.working))
            case .waiting: return (caption, Color(nsColor: .systemOrange))
            default: return (caption, Color(nsColor: .systemRed))
            }
        }
        return history?.loaded == true && banner == nil ? ("Online", Color(QuickComposeTheme.available)) : nil
    }
}

/// Where the chat's messages are on screen, read when the person leaves it. Plain storage: nothing
/// redraws as it scrolls.
@MainActor
final class QuickComposeChatGeometry {
    var rows: [String: QuickComposePlace.Row] = [:]
    /// The visible chat in the panel's space.
    var frame = CGRect.zero
    /// The list that speaks for the chat on screen: the last one that had its end in view.
    var list: UUID?
    /// The scroll view AppKit has the messages in, and whose they are.
    private weak var scroll: NSScrollView?
    private var slug: String?

    func place(in history: QuickComposeHistory?) -> QuickComposePlace? {
        let shown = (history?.messages ?? []).compactMap { rows[$0.id] }
        return QuickComposePlace.capture(rows: shown, viewport: frame.height)
    }

    /// A list got its scroll view, or gave it up (`next` nil), which says nothing about another list's.
    func follow(_ next: NSScrollView?, insteadOf last: NSScrollView?, slug: String) {
        guard next != nil || scroll === last else { return }
        scroll = next
        self.slug = slug
    }

    /// How far the chat of `slug` is scrolled right now, nil when no list of it is there to tell.
    func viewport(of slug: String?) -> QuickComposeViewport? {
        slug == self.slug ? scroll?.quickComposeViewport : nil
    }
}

private extension NSScrollView {
    var quickComposeViewport: QuickComposeViewport? {
        guard let document = documentView else { return nil }
        let shown = contentView.bounds, insets = contentInsets
        return QuickComposeViewport(minY: Double(shown.minY), maxY: Double(shown.maxY), content: Double(document.frame.height), flipped: document.isFlipped,
                                    insetTop: Double(insets.top), insetBottom: Double(insets.bottom))
    }
}

private func springOrNil(_ reduceMotion: Bool, response: Double = 0.32, damping: Double = 0.82) -> Animation? {
    reduceMotion ? nil : .spring(response: response, dampingFraction: damping)
}

@MainActor
struct QuickComposePanel: View {
    @ObservedObject var model: QuickComposeModel
    /// How far the Bots that scroll are moved, 0 at rest and negative once scrolled.
    @State private var rowOffset: CGFloat = 0
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency

    var body: some View {
        let theme = QuickComposeTheme.current(dark: colorScheme == .dark, reduceTransparency: reduceTransparency)
        let expanded = model.drawer.expanded
        VStack(spacing: 0) {
            VStack(spacing: 0) {
                HStack(alignment: .top, spacing: 0) {
                    QuickComposeBotRow(model: model, stage: model.stage, rowOffset: $rowOffset)
                        .frame(width: QuickComposeStage.railWidth)
                    Spacer(minLength: 0)
                    QuickComposeCorner(model: model)
                }
                QuickComposeDrawerBar(model: model)
                    .padding(.horizontal, 14)
            }
            // Free room opens and closes the chat. The Bots and buttons in it take their own clicks first.
            .contentShape(Rectangle())
            .onTapGesture { model.onPress(.top) }
            ZStack(alignment: .top) {
                // Laid out at its open height while closed, below the popover's edge: opening only makes
                // the popover longer, on a chat already at its place.
                QuickComposeChatArea(model: model)
                    .frame(height: model.chatHeight)
                    .opacity(expanded ? 1 : 0)
                    .allowsHitTesting(expanded)
                    .disabled(!expanded)
                    .accessibilityHidden(!expanded)
                if let notice = model.closedNotice {
                    QuickComposeNoticePill(notice: notice, height: model.noticeHeight, perform: { model.perform($0) })
                        .padding(.top, QuickComposeLayout.noticeStyle(height: Double(model.noticeHeight)).pill ? 8 : 0)
                        // Never past its own room: the composer is right below.
                        .frame(height: model.noticeHeight, alignment: .top)
                        .contentShape(Rectangle())
                        .onTapGesture { model.onPress(.margin) }
                        .transition(.opacity)
                }
            }
        }
        // Always as high as the popover gets (QuickComposePanelClip), whose bottom edge hides the rest.
        .frame(minWidth: 0, maxWidth: .infinity, minHeight: 0, maxHeight: .infinity, alignment: .top)
        // Around the composer. A click between the open chat's words may land here too, and does nothing:
        // where it was tells the two apart.
        .background {
            Color.clear
                .contentShape(Rectangle())
                .onTapGesture(coordinateSpace: .local) { point in
                    model.onPress(.below(y: Double(point.y), expanded: model.drawer.expanded, chatHeight: Double(model.chatHeight)))
                }
                .accessibilityHidden(true)
        }
        .foregroundStyle(Color(theme.text))
        .background { QuickComposeBackdrop(stage: model.stage, selected: model.selected, rowOffset: rowOffset, expanded: expanded) }
        .environment(\.quickComposeTheme, theme)
        .coordinateSpace(.named(QuickComposeSpace.panel))
    }
}

// MARK: Surfaces

/// The chat's surface with a caret on its top edge that points up at the Bot who is talking.
struct QuickComposeSheet: Shape {
    static let caretHeight = CGFloat(QuickComposeStage.caretHeight)
    static let caretHalfWidth = CGFloat(QuickComposeStage.caretHalfWidth)

    /// The Bot's middle in the row.
    var center: CGFloat
    /// The caret's height, 0 with no Bot to point at.
    var lift: CGFloat
    /// How much it goes along with the scrolling: 0 for a main Bot that stays, 1 for any other.
    var follow: CGFloat
    /// Not animated, unlike `center`: the caret glides to another Bot on a spring, while a scrolled
    /// row moves it at once.
    let rowOffset: CGFloat
    let railStart: CGFloat
    /// Only the top edge, for the hairline.
    var edgeOnly = false

    var animatableData: AnimatablePair<CGFloat, AnimatablePair<CGFloat, CGFloat>> {
        get { AnimatablePair(center, AnimatablePair(lift, follow)) }
        set {
            center = newValue.first
            lift = newValue.second.first
            follow = newValue.second.second
        }
    }

    func path(in rect: CGRect) -> Path {
        let top = rect.minY + Self.caretHeight, half = Self.caretHalfWidth
        let tip = top - Self.caretHeight * lift
        let x = rect.minX + CGFloat(QuickComposeStage.caret(center: Double(center), scroll: Double(rowOffset), follow: Double(follow), railStart: Double(railStart)))
        var path = Path()
        path.move(to: CGPoint(x: rect.minX, y: top))
        path.addLine(to: CGPoint(x: x - half, y: top))
        path.addCurve(to: CGPoint(x: x, y: tip), control1: CGPoint(x: x - 7, y: top), control2: CGPoint(x: x - 4, y: tip))
        path.addCurve(to: CGPoint(x: x + half, y: top), control1: CGPoint(x: x + 4, y: tip), control2: CGPoint(x: x + 7, y: top))
        path.addLine(to: CGPoint(x: rect.maxX, y: top))
        guard !edgeOnly else { return path }
        path.addLine(to: CGPoint(x: rect.maxX, y: rect.maxY))
        path.addLine(to: CGPoint(x: rect.minX, y: rect.maxY))
        path.closeSubpath()
        return path
    }
}

/// What is painted over the popover's material or glass: the Bots' part (nothing on Liquid Glass), then
/// the chat's sheet below it. With the chat closed there is no sheet, and the Bots' part is all there is.
@MainActor
struct QuickComposeBackdrop: View {
    let stage: QuickComposeStage
    let selected: String?
    let rowOffset: CGFloat
    let expanded: Bool
    @Environment(\.quickComposeTheme) private var theme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        let center = stage.center(of: selected)
        let sheet = QuickComposeSheet(center: center ?? QuickComposeStage.popoverWidth / 2, lift: center == nil ? 0 : 1, follow: stage.follow(selected),
                                      rowOffset: rowOffset, railStart: stage.railStart)
        var edge = sheet
        edge.edgeOnly = true
        return VStack(spacing: 0) {
            Color(theme.header).frame(height: QuickComposeBotRow.height)
            Color(theme.header).opacity(expanded ? 0 : 1)
        }
        .overlay(alignment: .top) {
            ZStack {
                sheet.fill(Color(theme.body))
                edge.stroke(Color(theme.hairline), lineWidth: 1)
            }
            .padding(.top, QuickComposeBotRow.height - QuickComposeSheet.caretHeight)
            .opacity(expanded ? 1 : 0)
            .animation(springOrNil(reduceMotion, response: 0.36, damping: 0.76), value: center)
        }
        .accessibilityHidden(true)
        .allowsHitTesting(false)
    }
}

/// The capsule of what floats over the chat (banner, notice, jump button): Liquid Glass on macOS 26,
/// solid there under Reduce Transparency, and the system's material before it.
@MainActor
struct QuickComposeFloating: ViewModifier {
    /// A hairline around it. Glass has its own rim.
    var edge = false
    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency
    @Environment(\.quickComposeTheme) private var theme

    func body(content: Content) -> some View {
        #if compiler(>=6.2)
        if #available(macOS 26.0, *) {
            if reduceTransparency {
                content
                    .background(Color(theme.editor), in: Capsule())
                    .overlay(Capsule().strokeBorder(Color(theme.hairline), lineWidth: 1))
            } else {
                content.glassEffect(.regular, in: Capsule())
            }
        } else {
            material(content)
        }
        #else
        material(content)
        #endif
    }

    private func material(_ content: Content) -> some View {
        content
            .background(.regularMaterial, in: Capsule())
            .overlay { if edge { Capsule().strokeBorder(Color(theme.hairline), lineWidth: 1) } }
    }
}

// MARK: Corner and chat button

/// The two buttons in the popover's top right corner, beside the Bots and never over them.
@MainActor
struct QuickComposeCorner: View {
    let model: QuickComposeModel

    var body: some View {
        VStack(spacing: 2) {
            QuickComposeIconButton(symbol: "arrow.up.right", label: "Open the full app", action: model.onOpen)
            QuickComposeIconButton(symbol: "ellipsis", label: "Settings and more", action: model.onMenu)
        }
        .padding(.top, QuickComposeStage.cornerInset)
        .padding(.trailing, QuickComposeStage.cornerInset)
    }
}

/// The slim line under the Bots: the button that opens and closes the chat, how the chosen Bot is, and
/// the shortcut, quietly. Under the pointer the newest message, in its bubble, takes the place of all three
/// in the same room, so nothing around it moves.
@MainActor
struct QuickComposeDrawerBar: View {
    @ObservedObject var model: QuickComposeModel
    @State private var hovering = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.quickComposeTheme) private var theme

    var body: some View {
        let peek = model.peek
        ZStack {
            HStack(spacing: 8) {
                if let chip = model.selectedChip { toggle(chip) }
                quiet
            }
            .opacity(peek == nil ? 1 : 0)
            .allowsHitTesting(peek == nil)
            .accessibilityHidden(peek != nil)
            if let peek { bubble(peek).transition(.opacity) }
        }
        .frame(height: QuickComposeLayout.barHeight)
        .animation(reduceMotion ? nil : .easeOut(duration: 0.18), value: model.selectedStatus?.text)
        .animation(reduceMotion ? nil : .easeOut(duration: 0.18), value: peek != nil)
    }

    private var quiet: some View {
        HStack(spacing: 8) {
            if let status = model.selectedStatus {
                HStack(spacing: 5) {
                    Circle().fill(status.color).frame(width: 6, height: 6)
                    Text(status.text)
                        .font(.system(size: 11))
                        .foregroundStyle(Color(theme.secondary))
                        .lineLimit(1)
                }
                .help(status.text)
                .transition(.opacity)
                .accessibilityElement(children: .combine)
            }
            Spacer(minLength: 4)
            // The banner of a lost connection needs the room more.
            if let hint = model.hint, model.drawer.expanded || model.banner == nil {
                Text(hint)
                    .font(.system(size: 10, weight: .medium, design: .rounded))
                    .foregroundStyle(Color(theme.secondary))
                    .fixedSize()
                    .help(QuickComposeShortcutSetting.hintText(displayName: hint))
                    .accessibilityLabel(QuickComposeShortcutSetting.hintText(displayName: hint))
            }
        }
    }

    /// The newest message as the chat has it, a Bot's bubble on the left and the person's on the right, as wide
    /// as its words. A click on it opens the chat it is from, as one beside it does.
    private func bubble(_ peek: QuickComposePeek) -> some View {
        let paint = theme.bubble(peek.role), drawer = model.drawer, news = drawer.hasNews(unread: model.selectedUnread)
        return HStack(spacing: 0) {
            if peek.role == .user { Spacer(minLength: 54) }
            Button { model.onPress(.top) } label: {
                HStack(spacing: 6) {
                    // The button that says how many is under the bubble.
                    if news { Circle().fill(Color(peek.role == .user ? paint.ink : theme.send)).frame(width: 7, height: 7) }
                    Text(verbatim: peek.words)
                        .font(.system(size: 12))
                        .foregroundStyle(Color(paint.ink))
                        .lineLimit(1)
                        .truncationMode(.tail)
                    Image(systemName: "chevron.down")
                        .font(.system(size: 8, weight: .bold))
                        .foregroundStyle(Color(paint.quiet))
                }
                .padding(.horizontal, 11)
                .frame(height: CGFloat(QuickComposePeek.height))
                .background { QuickComposeBubbleSurface(role: peek.role, corners: peek.corners) }
                .contentShape(UnevenRoundedRectangle(peek.corners))
            }
            .buttonStyle(.plain)
            .accessibilityLabel(peek.accessibilityLabel(botName: model.selectedChip?.bot.name ?? "", news: news ? drawer.title(unread: model.selectedUnread) : nil))
            .accessibilityHint(drawer.accessibilityHint)
            if peek.role == .bot { Spacer(minLength: 20) }
        }
    }

    private func toggle(_ chip: QuickComposeModel.Chip) -> some View {
        let drawer = model.drawer, unread = model.selectedUnread, news = drawer.hasNews(unread: unread)
        return Button(action: model.onToggleChat) {
            HStack(spacing: 5) {
                if news { Circle().fill(Color(theme.send)).frame(width: 7, height: 7) }
                Text(drawer.title(unread: unread))
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(Color(news ? theme.selectedLabel : theme.text))
                    .lineLimit(1)
                Image(systemName: "chevron.down")
                    .font(.system(size: 9, weight: .bold))
                    .foregroundStyle(Color(theme.secondary))
                    .rotationEffect(.degrees(drawer.expanded ? 180 : 0))
            }
            .padding(.horizontal, 9)
            .frame(height: 22)
            // It may not hear of the pointer leaving while the newest message lies over it.
            .background(Capsule().fill(Color(hovering && model.hovering ? theme.selection : theme.hover)))
            .overlay(Capsule().strokeBorder(Color(theme.hairline), lineWidth: 1))
            .contentShape(Capsule())
        }
        .buttonStyle(QuickComposePressStyle(reduceMotion: reduceMotion))
        .fixedSize()
        .onHover { hovering = $0 }
        .help(drawer.accessibilityLabel(botName: chip.bot.name, unread: unread))
        .accessibilityLabel(drawer.accessibilityLabel(botName: chip.bot.name, unread: unread))
        .accessibilityHint(drawer.accessibilityHint)
    }
}

@MainActor
struct QuickComposeIconButton: View {
    let symbol: String
    let label: String
    let action: () -> Void
    @State private var hovering = false
    @Environment(\.quickComposeTheme) private var theme

    var body: some View {
        Button(action: action) {
            Image(systemName: symbol)
                .font(.system(size: 12, weight: .semibold))
                .foregroundStyle(Color(hovering ? theme.text : theme.secondary))
                .frame(width: QuickComposeStage.cornerButton, height: QuickComposeStage.cornerButton)
                .background(RoundedRectangle(cornerRadius: 8, style: .continuous).fill(hovering ? Color(theme.selection) : Color.clear))
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .onHover { hovering = $0 }
        .help(label)
        .accessibilityLabel(label)
    }
}

// MARK: Ground line

/// Every Bot on one ground line: the main Bot, then the pinned Bots, a thin line, and the rest.
/// With more Bots than fit, the main one and a thin line stay, and the others scroll beside them.
@MainActor
struct QuickComposeBotRow: View {
    static let height = CGFloat(QuickComposeStage.rowHeight)

    @ObservedObject var model: QuickComposeModel
    let stage: QuickComposeStage
    @Binding var rowOffset: CGFloat
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.quickComposeTheme) private var theme
    @Namespace private var selection

    var body: some View {
        Group {
            if model.chips.isEmpty {
                HStack(spacing: 6) {
                    if model.chatState == .loadingBots { ProgressView().controlSize(.small) }
                    Text(emptyText)
                        .font(.system(size: 12))
                        .foregroundStyle(Color(theme.secondary))
                }
                // In the popover's middle, not only the row's.
                .frame(maxWidth: .infinity)
                .padding(.leading, QuickComposeStage.popoverWidth - QuickComposeStage.railWidth)
                .onAppear { rowOffset = 0 }
            } else {
                HStack(alignment: .top, spacing: 0) {
                    if stage.keepsMain, let slot = stage.slots.first, let chip = model.chips.first {
                        Color.clear.frame(width: stage.leading, height: 1)
                        button(chip, slot)
                        divider
                    }
                    // Only the Bots in it can be scrolled to, so picking the main one leaves it where it is.
                    ScrollViewReader { proxy in
                        ScrollView(.horizontal, showsIndicators: false) { row }
                            .scrollDisabled(!stage.scrolls)
                            .coordinateSpace(.named(QuickComposeSpace.row))
                            .mask { fade }
                            .onAppear {
                                if let slug = model.selected { proxy.scrollTo(slug, anchor: .center) }
                            }
                            .onChange(of: model.selected) { _, slug in
                                guard let slug else { return }
                                withAnimation(springOrNil(reduceMotion, response: 0.4, damping: 0.9)) { proxy.scrollTo(slug, anchor: .center) }
                            }
                            .onChange(of: model.revealTick) { _, _ in
                                guard let slug = model.selected else { return }
                                withAnimation(springOrNil(reduceMotion, response: 0.4, damping: 0.9)) { proxy.scrollTo(slug, anchor: .center) }
                            }
                            // Opened again, or arranged anew: the chosen Bot is in view, once everyone has their place.
                            .onChange(of: model.open) { _, open in
                                if open { reveal(proxy) }
                            }
                            .onChange(of: model.chips.map(\.id)) { _, _ in reveal(proxy) }
                    }
                }
                .animation(springOrNil(reduceMotion, response: 0.36, damping: 0.76), value: model.selected)
            }
        }
        .frame(height: Self.height)
    }

    private func reveal(_ proxy: ScrollViewProxy) {
        DispatchQueue.main.async {
            if let slug = model.selected { proxy.scrollTo(slug, anchor: .center) }
        }
    }

    private var emptyText: String {
        switch model.chatState {
        case .noServer: return "No server"
        case .loadingBots: return "Loading Bots"
        case .signedOut: return "Signed out"
        default: return "No Bots"
        }
    }

    /// Bots leave a row that scrolls through a soft edge, not a hard cut beside the corner buttons.
    private var fade: some View {
        let ends = stage.fades(scroll: Double(rowOffset))
        return HStack(spacing: 0) {
            LinearGradient(colors: [.black.opacity(ends.leading ? 0 : 1), .black], startPoint: .leading, endPoint: .trailing).frame(width: 18)
            Color.black
            LinearGradient(colors: [.black, .black.opacity(ends.trailing ? 0 : 1)], startPoint: .leading, endPoint: .trailing).frame(width: 18)
        }
    }

    private var divider: some View {
        Rectangle()
            .fill(Color(theme.hairline))
            .frame(width: 1, height: 56)
            .frame(width: QuickComposeStage.dividerWidth)
            .padding(.top, QuickComposeStage.ground - 46)
            .accessibilityHidden(true)
    }

    private func button(_ chip: QuickComposeModel.Chip, _ slot: QuickComposeStage.Slot) -> some View {
        QuickComposeBotButton(
            chip: chip,
            slot: slot,
            selected: chip.id == model.selected,
            activity: model.presence[chip.id],
            appearance: model.appearance(of: chip),
            open: model.open,
            hops: model.hops[chip.id] ?? 0,
            faces: model.faces,
            selection: selection,
            hint: chip.id == model.selected ? model.drawer.accessibilityHint : "",
            action: { model.onPress(.bot(chip.id)) }
        )
    }

    /// Laid out by the stage's own numbers, so the caret always knows where each Bot stands. Beside a main
    /// Bot that stays, the first of the others starts right after the line there.
    private var row: some View {
        HStack(alignment: .top, spacing: 0) {
            if !stage.keepsMain { Color.clear.frame(width: stage.leading, height: 1) }
            ForEach(Array(zip(stage.rail, model.chips.dropFirst(stage.keepsMain ? 1 : 0))), id: \.1.id) { slot, chip in
                if slot.hasDivider, !stage.keepsMain { divider }
                button(chip, slot).id(chip.id)
            }
        }
        .frame(width: stage.railContentWidth, height: Self.height, alignment: .topLeading)
        // Here too, as the row is a scroll view of its own.
        .contentShape(Rectangle())
        .onTapGesture { model.onPress(.top) }
        .background {
            GeometryReader { geometry in
                Color.clear.onChange(of: geometry.frame(in: .named(QuickComposeSpace.row)).minX, initial: true) { _, x in
                    if rowOffset != x { rowOffset = x }
                }
            }
        }
        .animation(springOrNil(reduceMotion, response: 0.36, damping: 0.76), value: model.selected)
        .animation(springOrNil(reduceMotion, response: 0.36, damping: 0.86), value: model.chips.map(\.id))
    }
}

@MainActor
struct QuickComposeBotButton: View {
    let chip: QuickComposeModel.Chip
    let slot: QuickComposeStage.Slot
    let selected: Bool
    /// Nil until T3 has said anything about this Bot.
    let activity: QuickComposeActivity?
    let appearance: QuickComposeAppearance
    let open: Bool
    let hops: Int
    let faces: QuickComposeLiveFaces
    let selection: Namespace.ID
    /// What a click does, for the chosen Bot: it opens and closes the chat.
    let hint: String
    let action: () -> Void
    @State private var hovering = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.quickComposeTheme) private var theme

    var body: some View {
        let living = QuickComposeLiving(activity: activity, selected: selected, hovered: hovering, open: open, reduceMotion: reduceMotion)
        Button(action: action) {
            // The room above the ground line holds the largest face, its hop and its badge.
            VStack(spacing: 0) {
                figure(living)
                    .frame(width: slot.width, height: QuickComposeStage.ground, alignment: .bottom)
                Text(chip.title)
                    .font(.system(size: QuickComposeModel.Chip.titleSize(chip.bot.tier), weight: selected ? .semibold : .medium))
                    .foregroundStyle(Color(theme.label(featured: slot.isFeatured, selected: selected, hovered: hovering)))
                    .lineLimit(1)
                    .truncationMode(.tail)
                    .frame(maxWidth: slot.pillWidth - 6)
                    .frame(height: QuickComposeStage.labelHeight)
                    .padding(.top, QuickComposeStage.labelGap)
            }
            .frame(width: slot.width)
            .background(alignment: .top) {
                if let capsule = theme.capsule(selected: selected, hovered: hovering) {
                    // Only the selection glides from Bot to Bot; the pointer's comes and goes in its place.
                    if selected {
                        shape(capsule)
                            .matchedGeometryEffect(id: "selection", in: selection)
                            .frame(width: slot.pillWidth, height: slot.pillHeight)
                            .padding(.top, slot.pillTop)
                    } else {
                        shape(capsule)
                            .frame(width: slot.pillWidth, height: slot.pillHeight)
                            .padding(.top, slot.pillTop)
                            .transition(.opacity)
                    }
                }
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(QuickComposePressStyle(reduceMotion: reduceMotion))
        .onHover { inside in
            withAnimation(springOrNil(reduceMotion, response: 0.22, damping: 0.62)) { hovering = inside }
        }
        // A popover that closes under the pointer never says the pointer left.
        .onChange(of: open) { _, open in
            if !open { hovering = false }
        }
        .help(helpText)
        .accessibilityLabel(helpText)
        .accessibilityHint(hint)
        .accessibilityAddTraits(selected ? .isSelected : [])
    }

    private func shape(_ capsule: QuickComposeTheme.Capsule) -> some View {
        let shape = RoundedRectangle(cornerRadius: 17, style: .continuous)
        return shape
            .fill(Color(capsule.fill))
            .overlay { if let edge = capsule.edge { shape.strokeBorder(Color(edge), lineWidth: 1) } }
    }

    private func figure(_ living: QuickComposeLiving) -> some View {
        let size = CGFloat(slot.face)
        let drop = appearance.drop(size: size), raised = (hovering || selected) && !reduceMotion
        // Already up under the pointer, so it only stretches there.
        let hop = hovering ? 0 : slot.hop(head: Double(appearance.head(size: size)))
        return ZStack {
            QuickComposeBody(appearance: appearance, size: size)
                .modifier(QuickComposeRhythm(living: living, seed: chip.id))
            if !appearance.showsImage {
                QuickComposeLiveEyes(live: faces, slug: chip.id, living: living, reach: appearance.shape.gazeReach, size: size,
                                     color: Color(quickCompose: appearance.eyes(dark: colorScheme == .dark)))
                    .offset(y: drop)
            }
        }
        // A picture has no eyes to close, so a napping one only dims.
        .opacity(appearance.showsImage && living.napping ? 0.75 : 1)
        .overlay(alignment: .bottomTrailing) {
            if slot.isFeatured { QuickComposeStar(size: size).offset(x: 2, y: 2) }
        }
        .scaleEffect(raised ? CGFloat(QuickComposeStage.raise) : 1, anchor: .bottom)
        .offset(y: hovering && !reduceMotion ? -CGFloat(QuickComposeStage.hoverLift) : 0)
        .modifier(QuickComposeHop(count: hops, height: CGFloat(hop)))
        .background(alignment: .bottom) {
            Ellipse()
                .fill(Color.black.opacity(colorScheme == .dark ? 0.32 : 0.12))
                .frame(width: size * 0.6, height: 5)
                .offset(y: 2.5)
        }
        .overlay(alignment: .top) {
            QuickComposeBadge(living: living)
                .fixedSize()
                .id(living.badge)
                .transition(.scale.combined(with: .opacity))
                .offset(x: size * 0.4, y: appearance.head(size: size) - 5)
                .animation(springOrNil(reduceMotion, response: 0.34, damping: 0.5), value: living.badge)
        }
        .accessibilityHidden(true)
    }

    private var helpText: String {
        var parts = [chip.title]
        if slot.isFeatured { parts.append("main Bot") }
        if chip.bot.pinned { parts.append("pinned") }
        // The chat on screen is being read, so its reply is not news.
        if let activity, let caption = activity.caption, !(selected && activity.isUnread) { parts.append(caption.lowercased()) }
        return parts.joined(separator: ", ")
    }
}

struct QuickComposePressStyle: ButtonStyle {
    let reduceMotion: Bool

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .scaleEffect(configuration.isPressed && !reduceMotion ? 0.93 : 1)
            .animation(reduceMotion ? nil : .spring(response: 0.2, dampingFraction: 0.7), value: configuration.isPressed)
    }
}

// MARK: Chat

@MainActor
struct QuickComposeChatArea: View {
    @ObservedObject var model: QuickComposeModel
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.quickComposeTheme) private var theme

    var body: some View {
        ZStack(alignment: .top) {
            content
                .id(model.selected ?? "")
                // The chat comes in from the side of the Bot it belongs to.
                .transition(.asymmetric(insertion: .offset(x: reduceMotion ? 0 : 12 * model.travel).combined(with: .opacity), removal: .opacity))
            // Closed, the line under the Bots says it.
            if model.drawer.expanded, let banner = model.banner {
                Text(banner)
                    .font(.system(size: 11, weight: .medium))
                    .foregroundStyle(Color(theme.secondary))
                    .padding(.horizontal, 10)
                    .padding(.vertical, 4)
                    .modifier(QuickComposeFloating())
                    .padding(.top, 6)
                    .transition(.move(edge: .top).combined(with: .opacity))
            }
        }
        .overlay(alignment: .bottom) { if model.drawer.expanded { footer.padding(.bottom, QuickComposeLayout.noticeStyle(height: Double(floatingRoom)).pill ? 8 : 0) } }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .clipped()
        .animation(reduceMotion ? nil : .easeOut(duration: 0.2), value: model.banner)
        .animation(springOrNil(reduceMotion, response: 0.24, damping: 0.88), value: model.selected)
        .animation(reduceMotion ? nil : .easeOut(duration: 0.2), value: model.notice)
        .animation(springOrNil(reduceMotion), value: model.following)
    }

    @ViewBuilder private var content: some View {
        switch model.chatState {
        case .messages:
            QuickComposeMessageList(model: model, slug: model.selected ?? "")
        case .loading, .loadingBots:
            VStack(spacing: 8) {
                ProgressView().controlSize(.small)
                Text(model.chatState == .loadingBots ? "Loading your Bots" : "Loading chat")
                    .font(.system(size: 11))
                    .foregroundStyle(Color(theme.secondary))
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        case .empty:
            if let chip = model.selectedChip {
                VStack(spacing: model.chatHeight < 70 ? 2 : 8) {
                    if model.chatHeight >= 130 {
                        QuickComposeStillFace(appearance: model.appearance(of: chip), size: 56)
                    }
                    Text("Say hi to \(chip.bot.name)")
                        .font(.system(size: model.chatHeight < 40 ? 11 : 14, weight: .semibold))
                        .lineLimit(1)
                    if model.chatHeight >= 70 {
                        Text("Messages you send here go to \(chip.bot.name)'s main chat.")
                            .font(.system(size: 12))
                            .foregroundStyle(Color(theme.secondary))
                            .multilineTextAlignment(.center)
                    }
                }
                .padding(.horizontal, 32)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        case .noServer:
            QuickComposeCalmState(symbol: "powersleep", title: "Threebot is not running", detail: "Choose a server to message your Bots.", action: "Choose Server", perform: model.onMenu)
        case .signedOut:
            QuickComposeCalmState(symbol: "lock", title: "Sign in to see your chats", detail: "Sign in once in the Threebot window.", action: "Open Threebot", perform: model.onOpen)
        case .noBots:
            QuickComposeCalmState(symbol: "sparkles", title: "No Bots on this server yet", detail: "Make one in the Threebot window.", action: "Open Threebot", perform: model.onOpen)
        case .botsFailed:
            QuickComposeCalmState(symbol: "wifi.exclamationmark", title: "Could not load your Bots", detail: "Check the connection, then open this again.", action: "Open Threebot", perform: model.onOpen)
        case .unavailable:
            QuickComposeCalmState(symbol: "clock.arrow.circlepath", title: "Chats show here with a newer Threebot", detail: "Update Threebot on this server, or read it in the window.", action: "Open Threebot", perform: model.onOpen)
        case .failed:
            QuickComposeCalmState(symbol: "exclamationmark.bubble", title: "Could not load this chat", detail: "It is still in the Threebot window.", action: "Open Threebot", perform: model.onOpen)
        }
    }

    private var floatingRoom: CGFloat { CGFloat(QuickComposeLayout.floatingRoom(chat: Double(model.chatHeight))) }

    @ViewBuilder private var footer: some View {
        if let notice = model.notice {
            QuickComposeNoticePill(notice: notice, height: floatingRoom, perform: { model.perform($0) })
                .transition(.move(edge: .bottom).combined(with: .opacity))
        } else if !model.following && model.chatState == .messages {
            Button(action: model.onJumpToLatest) {
                Label(model.unseen > 0 ? "\(model.unseen) new" : "Latest", systemImage: "arrow.down")
                    .font(.system(size: 11, weight: .semibold))
                    .padding(.horizontal, 10)
                    .padding(.vertical, 5)
                    .modifier(QuickComposeFloating(edge: true))
            }
            .buttonStyle(QuickComposePressStyle(reduceMotion: reduceMotion))
            .help("Jump to the newest message")
            .transition(.scale(scale: 0.85).combined(with: .opacity))
        }
    }
}

/// A line about a send, or about what is in the way, with a button when there is something to do: over
/// the end of the open chat, or right above the composer while the chat is closed.
@MainActor
struct QuickComposeNoticePill: View {
    /// The fonts drawn below, for measuring how high the closed popover must be.
    static let textFont = NSFont.systemFont(ofSize: 11, weight: .medium)
    static let actionFont = NSFont.systemFont(ofSize: 11, weight: .semibold)
    static let outerPadding: CGFloat = 16
    static let innerPadding: CGFloat = 12
    static let iconWidth: CGFloat = 14
    static let spacing: CGFloat = 6

    let notice: QuickComposeModel.Notice
    /// The room it has: two lines, one, or on a very short screen one line without the pill.
    let height: CGFloat
    let perform: (QuickComposeModel.Notice.Action) -> Void
    @Environment(\.quickComposeTheme) private var theme

    /// How wide the words may be before they wrap.
    static func room(for notice: QuickComposeModel.Notice) -> CGFloat {
        var room = CGFloat(QuickComposeStage.popoverWidth) - 2 * (outerPadding + innerPadding)
        if notice.tone != .problem { room -= iconWidth + spacing }
        // A little to spare: SwiftUI may draw the words a hair wider than AppKit measures them.
        if let action = notice.action { room -= width(action.rawValue, font: actionFont) + spacing }
        return room - 8
    }

    static func width(_ text: String, font: NSFont) -> CGFloat { (text as NSString).size(withAttributes: [.font: font]).width.rounded(.up) }

    @ViewBuilder var body: some View {
        let style = QuickComposeLayout.noticeStyle(height: Double(height))
        if style.pill {
            line(style.lines)
                .padding(.horizontal, Self.innerPadding)
                .padding(.vertical, 6)
                .modifier(QuickComposeFloating())
                .padding(.horizontal, Self.outerPadding)
        } else {
            line(1)
                .padding(.horizontal, Self.outerPadding + Self.innerPadding)
                .frame(height: height)
                .clipped()
        }
    }

    private func line(_ lines: Int) -> some View {
        HStack(spacing: Self.spacing) {
            if notice.tone == .success {
                Image(systemName: "checkmark.circle.fill").foregroundStyle(Color(nsColor: .systemGreen)).frame(width: Self.iconWidth)
            }
            Text(notice.text)
                .font(.system(size: 11, weight: .medium))
                .lineLimit(lines)
                .help(notice.text)
            if let action = notice.action {
                Button(action.rawValue) { perform(action) }
                    .buttonStyle(.link)
                    .font(.system(size: 11, weight: .semibold))
                    .fixedSize()
            }
        }
    }
}

@MainActor
struct QuickComposeCalmState: View {
    let symbol: String
    let title: String
    let detail: String
    let action: String?
    let perform: () -> Void
    @Environment(\.quickComposeTheme) private var theme

    var body: some View {
        VStack(spacing: 8) {
            Image(systemName: symbol)
                .font(.system(size: 26, weight: .light))
                .foregroundStyle(Color(theme.secondary))
            Text(title)
                .font(.system(size: 13, weight: .semibold))
                .multilineTextAlignment(.center)
            Text(detail)
                .font(.system(size: 11))
                .foregroundStyle(Color(theme.secondary))
                .multilineTextAlignment(.center)
            if let action {
                Button(action, action: perform)
                    .controlSize(.small)
                    .padding(.top, 2)
            }
        }
        .padding(.horizontal, 32)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
}

@MainActor
struct QuickComposeMessageList: View {
    @ObservedObject var model: QuickComposeModel
    /// The Bot this list was made for: a list on its way out must not speak for the next one.
    let slug: String
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    static let bottom = "quick-compose-bottom"
    @State private var list = UUID()
    /// The visible chat's height.
    @State private var viewport: CGFloat = 0

    var body: some View {
        let messages = model.history?.messages ?? []
        let bubbles = QuickComposeBubble.layout(messages, typing: model.showsTyping)
        let appearance = model.selectedChip.map { model.appearance(of: $0) }
        ScrollViewReader { proxy in
            ScrollView(.vertical) {
                LazyVStack(alignment: .leading, spacing: 0) {
                    if model.history?.more == true {
                        Button("Earlier messages are in the Threebot window", action: model.onOpen)
                            .buttonStyle(.link)
                            .font(.system(size: 11))
                            .frame(maxWidth: .infinity)
                            .padding(.bottom, 2)
                    }
                    ForEach(Array(zip(messages, bubbles)), id: \.0.id) { message, bubble in
                        QuickComposeMessageRow(message: message, bubble: bubble, face: appearance)
                            .padding(.top, QuickComposeMessageRow.space(above: bubble))
                            .background { rowGeometry(message.id) }
                            .onDisappear { model.chat.rows[message.id] = nil }
                            .id(message.id)
                            .transition(reduceMotion ? .opacity : .asymmetric(insertion: .move(edge: .bottom).combined(with: .opacity), removal: .opacity))
                    }
                    if model.showsTyping, let bubble = bubbles.last {
                        QuickComposeIncomingRow(bubble: bubble, face: appearance) {
                            QuickComposeTypingDots(moves: model.open && model.drawer.expanded && !reduceMotion)
                        }
                        .padding(.top, QuickComposeMessageRow.space(above: bubble))
                        .transition(.opacity)
                    }
                    // Says when the bottom is in view, and under which message. Reaching it follows again;
                    // only the person's own scrolling (the controller's to tell) stops following, never
                    // content growing.
                    end(newest: messages.last?.id)
                        .frame(height: 1)
                        .id(Self.bottom)
                }
                .padding(.horizontal, 18)
                .padding(.bottom, CGFloat(QuickComposeViewport.bottomPadding))
                .background { QuickComposeScrollProbe(onMoved: { model.onMoved(slug, $0, $1, $2) }, onFollow: { model.chat.follow($0, insteadOf: $1, slug: slug) }) }
                .animation(springOrNil(reduceMotion, response: 0.4, damping: 0.8), value: messages.map(\.id))
                .animation(reduceMotion ? nil : .easeOut(duration: 0.2), value: model.showsTyping)
            }
            .coordinateSpace(.named(QuickComposeSpace.chat))
            .background {
                GeometryReader { geometry in
                    Color.clear.onChange(of: geometry.frame(in: .named(QuickComposeSpace.panel)), initial: true) { _, frame in
                        model.chat.frame = frame
                        if viewport != frame.height { viewport = frame.height }
                    }
                }
            }
            .onAppear { arrive(proxy) }
            .onChange(of: model.arrivalTick) { _, _ in
                if model.arrival != nil, model.selected == slug { arrive(proxy) }
            }
            .onChange(of: model.scrollTick) { _, _ in
                if model.scrollAnimated && !reduceMotion {
                    withAnimation(.easeOut(duration: 0.25)) { proxy.scrollTo(Self.bottom, anchor: .bottom) }
                } else {
                    proxy.scrollTo(Self.bottom, anchor: .bottom)
                }
            }
        }
    }

    /// Opens where the person left this chat, or at its newest message.
    private func arrive(_ proxy: ScrollViewProxy) {
        guard let place = model.arrival else {
            proxy.scrollTo(Self.bottom, anchor: .bottom)
            return
        }
        let anchor = UnitPoint(x: 0, y: place.anchor)
        proxy.scrollTo(place.messageId, anchor: anchor)
        // Again once the rows around it have their real heights, which the lazy stack only guesses first.
        DispatchQueue.main.async {
            guard model.arrival == place, model.selected == slug else { return }
            proxy.scrollTo(place.messageId, anchor: anchor)
        }
    }

    /// Reports once a new message is laid out, also when that leaves the bottom where it was. The lazy
    /// stack may take the marker away when it is far off, which counts as out of view.
    private func end(newest: String?) -> some View {
        GeometryReader { geometry in
            let end = QuickComposeEnd(slug: slug, newest: newest, inView: geometry.frame(in: .named(QuickComposeSpace.chat)).minY < viewport)
            Color.clear
                .onChange(of: end, initial: true) { _, now in model.onEnd(now, list) }
                .onAppear { model.onEnd(end, list) }
                .onDisappear { model.onEnd(QuickComposeEnd(slug: slug, newest: newest, inView: false), list) }
        }
    }

    private func rowGeometry(_ id: String) -> some View {
        GeometryReader { geometry in
            Color.clear.onChange(of: geometry.frame(in: .named(QuickComposeSpace.chat)), initial: true) { _, frame in
                model.chat.rows[id] = QuickComposePlace.Row(id: id, top: frame.minY, height: frame.height)
            }
        }
    }
}

/// Lies behind the chat's messages and follows the scroll view AppKit has them in, for the ways to scroll
/// that send no wheel events, above all a dragged scroll bar.
@MainActor
private struct QuickComposeScrollProbe: NSViewRepresentable {
    let onMoved: (QuickComposeViewport?, QuickComposeViewport, Bool) -> Void
    /// The scroll view it follows now, and the one before.
    let onFollow: (NSScrollView?, NSScrollView?) -> Void

    func makeNSView(context: Context) -> ProbeView {
        // Told before it can get into a window, where it finds the scroll view.
        let view = ProbeView()
        view.onMoved = onMoved
        view.onFollow = onFollow
        return view
    }
    func updateNSView(_ view: ProbeView, context: Context) {
        view.onMoved = onMoved
        view.onFollow = onFollow
        view.attach()
    }
    static func dismantleNSView(_ view: ProbeView, coordinator: ()) { view.follow(nil) }

    @MainActor
    final class ProbeView: NSView {
        var onMoved: (QuickComposeViewport?, QuickComposeViewport, Bool) -> Void = { _, _, _ in }
        var onFollow: (NSScrollView?, NSScrollView?) -> Void = { _, _ in }
        private weak var scroll: NSScrollView?
        private var last: QuickComposeViewport?
        private var live = false

        override func hitTest(_ point: NSPoint) -> NSView? { nil }

        override func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            attach()
        }

        func attach() { follow(window == nil ? nil : enclosingScrollView) }

        /// The center lets go of this view with it; until then it hears one scroll view at most.
        func follow(_ next: NSScrollView?) {
            guard next !== scroll else { return }
            let center = NotificationCenter.default
            center.removeObserver(self)
            onFollow(next, scroll)
            scroll = next
            live = false
            last = viewport
            guard let next else { return }
            next.contentView.postsBoundsChangedNotifications = true
            center.addObserver(self, selector: #selector(moved), name: NSView.boundsDidChangeNotification, object: next.contentView)
            center.addObserver(self, selector: #selector(began), name: NSScrollView.willStartLiveScrollNotification, object: next)
            center.addObserver(self, selector: #selector(ended), name: NSScrollView.didEndLiveScrollNotification, object: next)
        }

        private var viewport: QuickComposeViewport? { scroll?.quickComposeViewport }

        @objc private func began(_ notification: Notification) { live = true }
        @objc private func ended(_ notification: Notification) { live = false }

        @objc private func moved(_ notification: Notification) {
            guard let now = viewport, now != last else { return }
            let before = last
            last = now
            onMoved(before, now, live)
        }
    }
}

private extension UnevenRoundedRectangle {
    init(_ corners: QuickComposeBubble.Corners) {
        self.init(topLeadingRadius: corners.topLeading, bottomLeadingRadius: corners.bottomLeading,
                  bottomTrailingRadius: corners.bottomTrailing, topTrailingRadius: corners.topTrailing, style: .continuous)
    }
}

/// What a bubble's words lie on: a soft raised card for a Bot, a crisp blue one for the person. The chat and
/// the newest message under the pointer have the same.
@MainActor
struct QuickComposeBubbleSurface: View {
    let role: QuickComposeChatMessage.Role
    let corners: QuickComposeBubble.Corners
    @Environment(\.quickComposeTheme) private var theme

    var body: some View {
        let shape = UnevenRoundedRectangle(corners), paint = theme.bubble(role)
        shape
            .fill(LinearGradient(colors: [Color(paint.top), Color(paint.bottom)], startPoint: .top, endPoint: .bottom))
            .shadow(color: paint.shadow.map { Color($0) } ?? .clear, radius: 1, y: 1)
            .overlay { if let edge = paint.edge { shape.strokeBorder(Color(edge), lineWidth: 1) } }
    }
}

/// A Bot's bubble, a soft raised card as in the Threebot window, with the Bot's small face at the
/// bottom left of the last one in a stack. The others keep the face's room free, so they line up.
@MainActor
struct QuickComposeIncomingRow<Content: View>: View {
    let bubble: QuickComposeBubble
    let face: QuickComposeAppearance?
    @ViewBuilder let content: Content

    var body: some View {
        HStack(alignment: .bottom, spacing: 8) {
            if bubble.showsMiniAvatar, let face {
                QuickComposeStillFace(appearance: face, size: QuickComposeMessageRow.faceSize)
            } else {
                Color.clear.frame(width: QuickComposeMessageRow.faceSize, height: 1)
            }
            content
                .padding(.horizontal, 14)
                .padding(.vertical, 9)
                .background { QuickComposeBubbleSurface(role: bubble.role, corners: bubble.corners) }
            Spacer(minLength: 20)
        }
    }
}

/// One message: the person's in a crisp blue bubble, the Bot's in a raised card beside its small face.
@MainActor
struct QuickComposeMessageRow: View {
    static let faceSize: CGFloat = 28

    let message: QuickComposeChatMessage
    let bubble: QuickComposeBubble
    /// The Bot's, shown where `bubble` says.
    let face: QuickComposeAppearance?
    @Environment(\.quickComposeTheme) private var theme

    private static let time: DateFormatter = {
        let formatter = DateFormatter()
        formatter.dateStyle = .medium
        formatter.timeStyle = .short
        formatter.doesRelativeDateFormatting = true
        return formatter
    }()

    /// Bubbles of one stack sit close together.
    static func space(above bubble: QuickComposeBubble) -> CGFloat { bubble.isFirstInGroup ? 14 : 5 }

    var body: some View {
        let paint = theme.bubble(message.role)
        Group {
            if message.role == .user {
                HStack(spacing: 0) {
                    Spacer(minLength: 54)
                    content(ink: Color(paint.ink), quiet: Color(paint.quiet), alignment: .trailing)
                        .tint(Color(paint.ink))
                        .padding(.horizontal, 14)
                        .padding(.vertical, 9)
                        .background { QuickComposeBubbleSurface(role: .user, corners: bubble.corners) }
                }
            } else {
                QuickComposeIncomingRow(bubble: bubble, face: face) {
                    content(ink: Color(paint.ink), quiet: Color(paint.quiet), alignment: .leading)
                        .tint(Color(theme.selectedLabel))
                }
            }
        }
        .help(message.at.map { Self.time.string(from: $0) } ?? "")
        .accessibilityElement(children: .combine)
        .accessibilityLabel(message.role == .user ? "You: \(message.text)" : message.text)
    }

    private func content(ink: Color, quiet: Color, alignment: HorizontalAlignment) -> some View {
        VStack(alignment: alignment, spacing: 4) {
            if !message.text.isEmpty {
                Text(QuickComposePreview.rendered(message.text))
                    .font(.system(size: 14))
                    .lineSpacing(2.5)
                    .foregroundStyle(ink)
                    .textSelection(.enabled)
                    .fixedSize(horizontal: false, vertical: true)
            }
            if message.attachments > 0 {
                Label(message.attachments == 1 ? "1 attachment" : "\(message.attachments) attachments", systemImage: "paperclip")
                    .font(.system(size: 12))
                    .foregroundStyle(quiet)
            }
        }
    }
}

/// Three dots in the Bot's next bubble while it works on a reply; still when nothing may move.
@MainActor
struct QuickComposeTypingDots: View {
    let moves: Bool
    @Environment(\.quickComposeTheme) private var theme

    var body: some View {
        QuickComposeDots(color: Color(theme.secondary), size: 6, moves: moves)
            // As high as one line of a reply.
            .frame(height: 17)
            .accessibilityElement()
            .accessibilityLabel("Working on a reply")
    }
}
