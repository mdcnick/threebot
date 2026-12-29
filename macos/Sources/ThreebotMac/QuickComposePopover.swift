import AppKit
import CryptoKit
import SwiftUI
import WebKit
#if SWIFT_PACKAGE
import ThreebotCore
import ThreebotMacCore
#endif

/// The composer's text view, with a placeholder drawn where the first line goes.
///
/// One view shows every Bot's draft in turn, so it has an undo history of its own, not its window's, which
/// ends with the draft it is about: Undo never brings back another Bot's words, or a signed out account's.
final class ComposerTextView: NSTextView {
    private let edits = UndoManager()
    override var undoManager: UndoManager? { edits }

    // The Edit menu's Undo and Redo reach the window otherwise, which only knows its own history.
    @objc func undo(_ sender: Any?) { if isEditable, edits.canUndo { edits.undo() } }
    @objc func redo(_ sender: Any?) { if isEditable, edits.canRedo { edits.redo() } }

    override func validateUserInterfaceItem(_ item: NSValidatedUserInterfaceItem) -> Bool {
        switch item.action {
        case #selector(undo(_:)): return isEditable && edits.canUndo
        case #selector(redo(_:)): return isEditable && edits.canRedo
        default: return super.validateUserInterfaceItem(item)
        }
    }

    /// Puts another draft, or none, in place of what is here. Every change but the person's own goes through it.
    func show(_ draft: String) {
        string = draft
        // Else what is typed next would be added to an edit that is gone.
        breakUndoCoalescing()
        edits.removeAllActions()
    }

    var placeholder = "" { didSet { needsDisplay = true } }
    var onFocus: ((Bool) -> Void)?

    override func becomeFirstResponder() -> Bool {
        let took = super.becomeFirstResponder()
        if took { onFocus?(true) }
        return took
    }

    override func resignFirstResponder() -> Bool {
        let gave = super.resignFirstResponder()
        if gave { onFocus?(false) }
        return gave
    }

    override func didChangeText() {
        super.didChangeText()
        needsDisplay = true
    }

    override func draw(_ dirtyRect: NSRect) {
        super.draw(dirtyRect)
        guard string.isEmpty, !placeholder.isEmpty else { return }
        let attributes: [NSAttributedString.Key: Any] = [
            .foregroundColor: NSColor.quickCompose { $0.secondary },
            .font: font ?? NSFont.systemFont(ofSize: NSFont.systemFontSize),
        ]
        // On the baseline the first typed letter gets, so nothing moves when typing starts.
        let drawn = font ?? NSFont.systemFont(ofSize: NSFont.systemFontSize)
        let baseline = layoutManager?.defaultBaselineOffset(for: drawn) ?? drawn.ascender
        let origin = NSPoint(x: textContainerInset.width + (textContainer?.lineFragmentPadding ?? 0), y: textContainerInset.height + baseline - drawn.ascender)
        (placeholder as NSString).draw(at: origin, withAttributes: attributes)
    }
}

/// Tints the popover's own caret and border like the Bots' part below them: the same thin tint over
/// the same glass, so no edge shows where the arrow meets the content, or the same solid color under
/// Reduce Transparency. It sits under the content and paints only outside it. Only before macOS 26:
/// there the frame is Liquid Glass, and anything painted on it hides the glass and its rim.
private final class QuickComposeFrameTint: NSView {
    weak var content: NSView?

    override func hitTest(_ point: NSPoint) -> NSView? { nil }

    override func draw(_ dirtyRect: NSRect) {
        let path = NSBezierPath(rect: bounds)
        if let content { path.appendRect(convert(content.bounds, from: content)) }
        path.windingRule = .evenOdd
        NSColor.quickCompose { $0.header }.setFill()
        path.fill()
    }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        needsDisplay = true
    }
}

/// SwiftUI drawing behind AppKit controls: it takes no clicks.
private final class QuickComposeSurfaceView<Content: View>: NSHostingView<Content> {
    override func hitTest(_ point: NSPoint) -> NSView? { nil }
}

/// An icon exactly in the middle of its frame: a button style's own alignment insets, which differ between
/// macOS versions, never move it.
private final class QuickComposeIconControl: NSButton {
    override var alignmentRectInsets: NSEdgeInsets { NSEdgeInsetsZero }
}

/// A fill and an edge on the pill's outline, drawn by its own layer: no safe area, no inset and no other
/// view's clip comes between it and the view's bounds. It takes no clicks.
private final class QuickComposePillShape: NSView {
    private var fill = NSColor.clear
    private var edge = NSColor.clear
    private var edgeWidth: CGFloat = 0

    override init(frame: NSRect) {
        super.init(frame: frame)
        wantsLayer = true
        layerContentsRedrawPolicy = .onSetNeedsDisplay
        translatesAutoresizingMaskIntoConstraints = false
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("init(coder:) is not used") }

    override var wantsUpdateLayer: Bool { true }
    override func hitTest(_ point: NSPoint) -> NSView? { nil }

    func paint(fill: NSColor = .clear, edge: NSColor = .clear, width: Double = 0, fades: Bool) {
        self.fill = fill
        self.edge = edge
        edgeWidth = CGFloat(width)
        if fades, let layer {
            let fade = CATransition()
            fade.type = .fade
            fade.duration = 0.15
            fade.timingFunction = CAMediaTimingFunction(name: .easeOut)
            layer.add(fade, forKey: "paint")
        }
        needsDisplay = true
    }

    /// The view's appearance is the current one here, so the colors are read for it.
    override func updateLayer() {
        guard let layer else { return }
        layer.cornerRadius = CGFloat(QuickComposeComposer.radius)
        layer.cornerCurve = .continuous
        layer.backgroundColor = fill.cgColor
        layer.borderColor = edge.cgColor
        layer.borderWidth = edgeWidth
    }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        needsDisplay = true
    }
}

/// The composer's pill: Liquid Glass on macOS 26, the system's material before it, one solid shape under
/// Reduce Transparency. The glass or material, the fill and the ring are siblings pinned to this view's four
/// edges with one radius, so none can sit higher or lower than another. The ring is over the glass, not in
/// it, where the glass would clip it.
///
/// The composer is the glass's content rather than in front of it, so AppKit keeps the words legible as
/// the glass adapts to what is behind it. Its frame is this view's too, whatever it is in.
private final class QuickComposePillView: NSView {
    var focused = false { didSet { if focused != oldValue { paint(fades: !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion) } } }
    private let composer: NSView
    private let base = QuickComposePillShape(frame: .zero)
    private let ring = QuickComposePillShape(frame: .zero)
    /// The NSGlassEffectView, or the material where there is none.
    private var backdrop: NSView?
    private var seats: [NSLayoutConstraint] = []
    private var surface = QuickComposeSurface.solid

    init(around composer: NSView) {
        self.composer = composer
        super.init(frame: .zero)
        translatesAutoresizingMaskIntoConstraints = false
        composer.translatesAutoresizingMaskIntoConstraints = false
        let backdrop = Self.makeBackdrop()
        backdrop.translatesAutoresizingMaskIntoConstraints = false
        self.backdrop = backdrop
        for view in [backdrop, base, ring] {
            addSubview(view)
            NSLayoutConstraint.activate(edges(of: view))
        }
        refresh()
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("init(coder:) is not used") }

    private static func makeBackdrop() -> NSView {
        #if compiler(>=6.2)
        if #available(macOS 26.0, *) {
            let glass = NSGlassEffectView()
            glass.style = .regular
            glass.cornerRadius = CGFloat(QuickComposeComposer.radius)
            return glass
        }
        #endif
        let material = QuickComposeSurfaceView(rootView: RoundedRectangle(cornerRadius: CGFloat(QuickComposeComposer.radius), style: .continuous)
            .fill(.ultraThinMaterial).accessibilityHidden(true))
        material.sizingOptions = []
        material.safeAreaRegions = []
        return material
    }

    private func edges(of view: NSView) -> [NSLayoutConstraint] {
        [view.leadingAnchor.constraint(equalTo: leadingAnchor), view.trailingAnchor.constraint(equalTo: trailingAnchor),
         view.topAnchor.constraint(equalTo: topAnchor), view.bottomAnchor.constraint(equalTo: bottomAnchor)]
    }

    /// For the setting of Reduce Transparency as it is now.
    func refresh() {
        let responder = (window?.firstResponder as? NSView).flatMap { $0.isDescendant(of: composer) ? $0 : nil }
        surface = QuickComposeSurface(liquidGlass: QuickComposeGlass.isAvailable, reduceTransparency: NSWorkspace.shared.accessibilityDisplayShouldReduceTransparency)
        backdrop?.isHidden = surface == .solid
        seatComposer(restoring: responder)
        paint(fades: false)
    }

    /// In the glass, or between the fill and the ring. The keyboard stays where it was.
    private func seatComposer(restoring responder: NSView?) {
        let inGlass = surface == .glass
        guard composer.superview == nil || inGlass == (composer.superview === self) else { return }
        NSLayoutConstraint.deactivate(seats)
        #if compiler(>=6.2)
        if #available(macOS 26.0, *), let glass = backdrop as? NSGlassEffectView { glass.contentView = inGlass ? composer : nil }
        #endif
        if !inGlass { addSubview(composer, positioned: .below, relativeTo: ring) }
        // The glass sizes its content by itself; this holds it there should it ever inset it.
        seats = composer.isDescendant(of: self) ? edges(of: composer) : []
        NSLayoutConstraint.activate(seats)
        if let responder { window?.makeFirstResponder(responder) }
    }

    private func paint(fades: Bool) {
        let surface = self.surface, focused = self.focused
        func color(_ part: @escaping (QuickComposePill) -> QuickComposeTone) -> NSColor {
            .quickCompose { part(QuickComposePill(surface: surface, focused: focused, theme: $0)) }
        }
        #if compiler(>=6.2)
        if #available(macOS 26.0, *), let glass = backdrop as? NSGlassEffectView { glass.tintColor = surface == .glass ? color(\.tint) : nil }
        #endif
        base.paint(fill: color(\.fill), fades: false)
        ring.paint(edge: color(\.edge), width: QuickComposePill.edgeWidth(focused: focused), fades: fades)
    }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        paint(fades: false)
    }
}

/// The popover's window on the SwiftUI panel, which hangs from its top at one height for good and is cut off
/// at its bottom. So a slide of the popover's height never resizes the panel: SwiftUI has nothing to lay out
/// or draw again on the way, and the Bots stay as they are on screen.
private final class QuickComposePanelClip: NSView {
    override var isFlipped: Bool { true }

    init(_ panel: NSView) {
        super.init(frame: .zero)
        clipsToBounds = true
        translatesAutoresizingMaskIntoConstraints = false
        panel.translatesAutoresizingMaskIntoConstraints = false
        addSubview(panel)
        NSLayoutConstraint.activate([
            panel.topAnchor.constraint(equalTo: topAnchor),
            panel.leadingAnchor.constraint(equalTo: leadingAnchor),
            panel.trailingAnchor.constraint(equalTo: trailingAnchor),
            panel.heightAnchor.constraint(equalToConstant: CGFloat(QuickComposeLayout.openHeight)),
        ])
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("init(coder:) is not used") }
}

/// Measured from the top, as the root view is.
private final class QuickComposeMaterialView: NSVisualEffectView {
    override var isFlipped: Bool { true }
}

/// The popover's content, the same on every macOS. Command-1 to Command-9 pick the Bots in the row's
/// order. Its tracking area says where the pointer is while the popover's window is key: no permission,
/// and nothing at all once the view leaves the window.
///
/// `stageHeight` is the popover's height on its way from one to another. AppKit animates it like any of a
/// view's own properties, and each step sets the popover and its content to the same height.
///
/// It is measured from the top, where the popover hangs: with AppKit's usual origin at the bottom, all in it
/// would be off by the change of height until the next layout.
///
/// It draws nothing itself. From macOS 26 the popover's frame, arrow included, is Liquid Glass, which
/// shows only through content that leaves it clear; before that `makeStage` fills it with the frosted
/// popover material.
final class QuickComposeRootView: NSView {
    var onNumber: ((Int) -> Bool)?
    /// The pointer in window coordinates, nil when it leaves the popover.
    var onPointer: ((NSPoint?) -> Void)?
    /// A key pressed in the popover's window, before anything in it hears of it. True when it was taken.
    var onKey: ((NSEvent) -> Bool)?
    var onHeight: ((CGFloat) -> Void)?
    @objc dynamic var stageHeight: CGFloat = 0 {
        didSet { if stageHeight != oldValue { onHeight?(stageHeight) } }
    }
    private var pointerArea: NSTrackingArea?
    /// SwiftUI's own views keep the Tab key for themselves once they have the keyboard, so it is read
    /// before it gets to them. It goes as the view leaves the window.
    private var keyMonitor: EventMonitor?
    private weak var frameTint: QuickComposeFrameTint?

    override var isFlipped: Bool { true }

    /// The view the content goes into: this one on Liquid Glass, else the material, which fills it.
    func makeStage() -> NSView {
        guard !QuickComposeGlass.isAvailable else { return self }
        let material = QuickComposeMaterialView(frame: bounds)
        material.material = .popover
        material.blendingMode = .behindWindow
        material.state = .active
        material.autoresizingMask = [.width, .height]
        addSubview(material)
        return material
    }

    override class func defaultAnimation(forKey key: NSAnimatablePropertyKey) -> Any? {
        // Its duration and curve are the animation group's.
        if key == "stageHeight" { return CABasicAnimation() }
        return super.defaultAnimation(forKey: key)
    }

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        guard pointerArea == nil else { return }
        let area = NSTrackingArea(rect: .zero, options: [.mouseMoved, .mouseEnteredAndExited, .activeInKeyWindow, .inVisibleRect], owner: self, userInfo: nil)
        addTrackingArea(area)
        pointerArea = area
    }

    override func mouseMoved(with event: NSEvent) {
        super.mouseMoved(with: event)
        onPointer?(event.locationInWindow)
    }

    override func mouseExited(with event: NSEvent) {
        super.mouseExited(with: event)
        onPointer?(nil)
    }

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        keyMonitor?.remove()
        keyMonitor = window == nil ? nil : EventMonitor(NSEvent.addLocalMonitorForEvents(matching: .keyDown) { [weak self] event in
            guard let self, let window = self.window, event.window === window, self.onKey?(event) == true else { return event }
            return nil
        })
        frameTint?.removeFromSuperview()
        guard !QuickComposeGlass.isAvailable, let content = window?.contentView, let frameView = content.superview else { return }
        let tint = QuickComposeFrameTint(frame: frameView.bounds)
        tint.autoresizingMask = [.width, .height]
        tint.content = content
        frameView.addSubview(tint, positioned: .below, relativeTo: content)
        frameTint = tint
    }

    override func performKeyEquivalent(with event: NSEvent) -> Bool {
        if event.modifierFlags.intersection(.deviceIndependentFlagsMask) == .command,
           let characters = event.charactersIgnoringModifiers, let digit = Int(characters), (1...9).contains(digit),
           onNumber?(digit) == true {
            return true
        }
        return super.performKeyEquivalent(with: event)
    }
}

/// A local event monitor in a plain object whose own deinit removes it: a main actor deinit cannot
/// touch it, and a controller freed without a teardown still leaves no monitor behind.
private final class EventMonitor {
    private var token: Any?

    init(_ token: Any?) { self.token = token }

    func remove() {
        if let token { NSEvent.removeMonitor(token) }
        token = nil
    }

    deinit { remove() }
}

/// The menu bar's quick compose popover: every Bot standing on one ground line across the top, a
/// composer, and between them the chosen Bot's recent chat once it is opened. It holds nothing beyond
/// one gateway's Bots, avatars, drafts and chats, drops all of it when the server changes, and asks the
/// page for live chat only while the popover is open, its chat shown or not.
///
/// Nothing holds it in a cycle: the popover holds it as content only while shown, every closure
/// and task it starts holds it weakly, and the scroll monitor removes itself with it.
@MainActor
final class QuickComposeController: NSViewController, NSTextViewDelegate, NSPopoverDelegate {
    private weak var app: AppDelegate?
    private let popover = NSPopover()
    private let model = QuickComposeModel()
    /// Every change of `state` goes through it, so the menu bar hears of each Bot read here.
    let store = QuickComposeStore()
    private(set) var state: QuickComposeState {
        get { store.state }
        set { store.state = newValue }
    }
    /// The image version being fetched for each Bot.
    private var avatarLoads: [String: String] = [:]
    /// Avatars that failed on this list; tried again after the list refreshes.
    private var avatarFailed: Set<String> = []
    private var sending = false
    /// Why the Bot list is not showing, until a good load clears it.
    private var botsProblem: QuickComposeModel.ChatState?
    /// The last refusal of a watch, for the chat area when it has nothing to show yet.
    private var watchRefusal: QuickComposeOutcome?
    /// The server's T3 is too old to show chats here. Asked again on every opening and page load.
    private var historyUnavailable = false
    /// Chats and sends. Closed with the popover, so a closed one holds no socket.
    private let t3: QuickComposeT3Client
    private var pace = QuickComposeWatchPace()
    private var watchTask: Task<Void, Never>?
    private var noticeTask: Task<Void, Never>?
    /// Watches the person's own wheel and trackpad scrolling over the chat while the popover is open.
    private var scrollMonitor: EventMonitor?
    /// Blinks and glances while the popover is open; none runs while it is closed or under Reduce Motion.
    private var livelyTask: Task<Void, Never>?
    private weak var hostingView: NSView?
    private var sendReady = false
    /// When the popover last closed: a click on the menu bar icon closes a transient popover on
    /// mouse down, and the same click's mouse up must not open it again.
    private var closedAt: Date?
    /// The gateway epoch the popover was shown for. A close that lands after the gateway changed
    /// must not write the old draft into the new state.
    private var shownEpoch: UInt64?
    /// Set while the gateway state is being dropped, so the close it triggers keeps nothing.
    private var droppingState = false
    /// Torn down for good (Stop Hosting): the popover no longer holds this controller.
    private var tornDown = false

    private let scrollView = NSScrollView()
    private let textView = ComposerTextView(frame: NSRect(x: 0, y: 0, width: 300, height: QuickComposeComposer.row))
    private var composerHeight: NSLayoutConstraint!
    /// What the draft wants for its text box, and what the popover gives it. `composerHeight` is headed for
    /// the latter, and in between while it animates.
    private var composerWanted = CGFloat(QuickComposeComposer.row)
    private var composerBox = CGFloat(QuickComposeComposer.row)
    /// From the moment the popover is on screen until it starts to close; `isShown` lasts through the
    /// closing animation, when nothing may start any more.
    private var showing = false
    private var root: QuickComposeRootView!
    private var rootHeight: NSLayoutConstraint!
    /// Where the popover's height is headed, `root.stageHeight` being where it is.
    private var glide = QuickComposeGlide(at: 0)
    /// Counts the slides, so the end of one that was turned around says nothing about the next.
    private var slideCount = 0
    /// Waits out an equal-height fade-in on short screens before marking replies read.
    private var revealTask: Task<Void, Never>?
    /// Tells the scrolls that open the chat, close it or close the popover from the rest.
    private var scrollSteps = QuickComposeScrollSteps()
    /// What the popover hangs from, for its screen's height.
    private weak var anchor: NSView?
    private var pill: QuickComposePillView!
    private var sendButton: NSButton!
    private var plusButton: NSButton!

    /// `page` is where chats and sends go, the app's own page unless a test stands in for it.
    init(app: AppDelegate, page: QuickComposeT3Page? = nil) {
        self.app = app
        t3 = QuickComposeT3Client(page: page ?? app)
        super.init(nibName: nil, bundle: nil)
        popover.behavior = .transient
        popover.animates = !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
        // The popover takes this controller as content only while shown (see attach and
        // popoverDidClose), so the two never hold each other while it is closed.
        popover.delegate = self
        store.onRead = { [weak self] slug, news in
            self?.t3.visit(slug: slug, news: news)
            self?.app?.menuBarRead(slug)
        }
        model.onPress = { [weak self] place in self?.press(place) }
        model.onOpen = { [weak self] in self?.openInApp() }
        model.onMenu = { [weak self] in self?.showMenu() }
        model.onJumpToLatest = { [weak self] in self?.jumpToLatest() }
        model.onToggleChat = { [weak self] in self?.toggleChat() }
        // Both may come while SwiftUI updates the view, which must not publish (`track`).
        model.onEnd = { [weak self] end, list in self?.chatDrew(end, in: list) }
        model.onMoved = { [weak self] slug, last, now, live in self?.chatMoved(slug: slug, from: last, to: now, live: live) }
        // SwiftUI follows Reduce Transparency and Reduce Motion by itself. The composer's words and buttons
        // are AppKit's, and on Liquid Glass their colors depend on it; the blinks are this controller's. The
        // center lets go of this controller with it.
        NSWorkspace.shared.notificationCenter.addObserver(self, selector: #selector(displayOptionsChanged),
                                                          name: NSWorkspace.accessibilityDisplayOptionsDidChangeNotification, object: nil)
    }

    /// Fresh colors, so none stays as it was resolved for the setting before, and the blinks stopped or
    /// started again.
    @objc private func displayOptionsChanged(_ notification: Notification) {
        guard isViewLoaded else { return }
        popover.animates = !reduceMotion
        syncUpkeep()
        let canSend = sendReady
        // Reduce Motion ends a slide under way.
        fitPopover()
        pill.refresh()
        plusButton.contentTintColor = .quickCompose { $0.secondary }
        sendButton.contentTintColor = .quickCompose { canSend ? $0.send : $0.secondary }
        // The draft's color is the same either way; the placeholder's is not.
        textView.needsDisplay = true
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("init(coder:) is not used") }

    var isShown: Bool { popover.isShown }

    private var reduceMotion: Bool { NSWorkspace.shared.accessibilityDisplayShouldReduceMotion }

    // MARK: Layout

    override func loadView() {
        let root = QuickComposeRootView()
        root.onNumber = { [weak self] digit in self?.pick(index: digit - 1) ?? false }
        root.onPointer = { [weak self] point in
            self?.look(at: point)
            self?.hover(at: point)
        }
        root.onKey = { [weak self] event in self?.keyPressed(event) ?? false }

        let hosting = NSHostingView(rootView: QuickComposePanel(model: model))
        hosting.sizingOptions = []
        // The panel is laid out by its own numbers from the very top.
        hosting.safeAreaRegions = []
        hostingView = hosting

        textView.delegate = self
        textView.isRichText = false
        textView.importsGraphics = false
        textView.allowsUndo = true
        textView.drawsBackground = false
        textView.font = .systemFont(ofSize: 14)
        textView.textColor = .quickCompose { $0.text }
        textView.onFocus = { [weak self] focused in self?.editorFocused(focused) }
        textView.textContainerInset = NSSize(width: 0, height: QuickComposeComposer.inset(line: textLine))
        textView.isVerticallyResizable = true
        textView.isHorizontallyResizable = false
        textView.autoresizingMask = [.width]
        textView.minSize = NSSize(width: 0, height: QuickComposeComposer.row)
        textView.maxSize = NSSize(width: CGFloat.greatestFiniteMagnitude, height: CGFloat.greatestFiniteMagnitude)
        textView.textContainer?.widthTracksTextView = true
        textView.textContainer?.containerSize = NSSize(width: 300, height: CGFloat.greatestFiniteMagnitude)
        textView.setAccessibilityLabel("Message")
        scrollView.documentView = textView
        scrollView.drawsBackground = false
        scrollView.borderType = .noBorder
        scrollView.hasVerticalScroller = true
        scrollView.autohidesScrollers = true
        // Nothing but `textContainerInset` places the first line.
        scrollView.automaticallyAdjustsContentInsets = false
        scrollView.contentInsets = NSEdgeInsetsZero
        scrollView.setContentHuggingPriority(.init(1), for: .horizontal)
        composerHeight = scrollView.heightAnchor.constraint(equalToConstant: QuickComposeComposer.row)
        composerHeight.isActive = true

        plusButton = iconButton("plus.circle", "Attach files in the full chat", #selector(attachInApp))
        plusButton.symbolConfiguration = .init(pointSize: 17, weight: .regular)
        sendButton = iconButton("arrow.up.circle.fill", "Send (Return)", #selector(send))
        sendButton.symbolConfiguration = .init(pointSize: 22, weight: .medium)
        sendButton.wantsLayer = true
        // The text box is as high as the pill leaves it. The buttons stand on the same bottom line, so with one
        // line of text all three share the pill's middle, and with more they keep to the last one.
        let composer = NSView(), padding = CGFloat(QuickComposeComposer.padding)
        let parts: [NSView] = [plusButton, scrollView, sendButton]
        for part in parts {
            part.translatesAutoresizingMaskIntoConstraints = false
            composer.addSubview(part)
            part.bottomAnchor.constraint(equalTo: composer.bottomAnchor, constant: -padding).isActive = true
        }
        NSLayoutConstraint.activate([
            scrollView.topAnchor.constraint(equalTo: composer.topAnchor, constant: padding),
            plusButton.leadingAnchor.constraint(equalTo: composer.leadingAnchor, constant: padding),
            scrollView.leadingAnchor.constraint(equalTo: plusButton.trailingAnchor, constant: padding),
            sendButton.leadingAnchor.constraint(equalTo: scrollView.trailingAnchor, constant: padding),
            sendButton.trailingAnchor.constraint(equalTo: composer.trailingAnchor, constant: -padding),
        ])

        let pill = QuickComposePillView(around: composer), clip = QuickComposePanelClip(hosting)
        self.pill = pill
        let stage = root.makeStage()
        stage.addSubview(clip)
        stage.addSubview(pill)
        // Not required, so the popover's own frame never fights the layout while it opens.
        let width = root.widthAnchor.constraint(equalToConstant: QuickComposeStage.popoverWidth)
        let height = CGFloat(layout.height)
        rootHeight = root.heightAnchor.constraint(equalToConstant: height)
        root.stageHeight = height
        root.onHeight = { [weak self] height in self?.stand(at: height) }
        glide = QuickComposeGlide(at: Double(height))
        self.root = root
        width.priority = .init(999)
        rootHeight.priority = .init(999)
        // The panel fills the popover and more, so its surface runs on under the composer, which floats over
        // the room the panel leaves for it (fitPopover).
        NSLayoutConstraint.activate([
            width, rootHeight,
            clip.topAnchor.constraint(equalTo: root.topAnchor),
            clip.leadingAnchor.constraint(equalTo: root.leadingAnchor),
            clip.trailingAnchor.constraint(equalTo: root.trailingAnchor),
            clip.bottomAnchor.constraint(equalTo: root.bottomAnchor),
            pill.leadingAnchor.constraint(equalTo: root.leadingAnchor, constant: QuickComposeComposer.margin),
            pill.trailingAnchor.constraint(equalTo: root.trailingAnchor, constant: -QuickComposeComposer.margin),
            pill.bottomAnchor.constraint(equalTo: root.bottomAnchor, constant: -QuickComposeComposer.margin),
        ])
        view = root
    }

    private func iconButton(_ symbol: String, _ label: String, _ action: Selector) -> NSButton {
        let image = NSImage(systemSymbolName: symbol, accessibilityDescription: label) ?? NSImage()
        let button = QuickComposeIconControl(image: image, target: self, action: action)
        button.isBordered = false
        button.imagePosition = .imageOnly
        button.contentTintColor = .quickCompose { $0.secondary }
        button.toolTip = label
        button.setAccessibilityLabel(label)
        button.widthAnchor.constraint(equalToConstant: QuickComposeComposer.row).isActive = true
        button.heightAnchor.constraint(equalToConstant: QuickComposeComposer.row).isActive = true
        return button
    }

    /// One line of the draft's font, as the text view lays it out.
    private var textLine: Double {
        let font = textView.font ?? .systemFont(ofSize: 14)
        return Double((textView.layoutManager ?? NSLayoutManager()).defaultLineHeight(for: font))
    }

    // MARK: Showing

    func toggle(from anchor: NSView) {
        if popover.isShown {
            close()
        } else if let closedAt, Date().timeIntervalSince(closedAt) < 0.3 {
            self.closedAt = nil
        } else {
            show(from: anchor)
        }
    }

    func show(from anchor: NSView) {
        guard !tornDown else { return }
        self.anchor = anchor
        _ = view
        gatewayChanged()
        if !state.bots.isEmpty {
            state.holdDrafts()
            textView.show("")
            dropLocalState()
        }
        // The chat is closed and starts at its newest message again; drafts stay.
        state.opened()
        historyUnavailable = false
        refreshAll()
        shownEpoch = state.epoch
        scrollSteps.opened(at: ProcessInfo.processInfo.systemUptime)
        // The text view needs a key window, so the app comes forward when the shortcut is pressed elsewhere.
        NSApp.activate()
        popover.animates = !reduceMotion
        if popover.contentViewController !== self { popover.contentViewController = self }
        // After the view controller: assigning it resets the content size.
        popover.contentSize = NSSize(width: QuickComposeStage.popoverWidth, height: Double(rootHeight.constant))
        // An empty rectangle is all of the anchor, also once the icon gets wider or narrower.
        popover.show(relativeTo: .zero, of: anchor, preferredEdge: .minY)
        view.window?.makeFirstResponder(textView)
        showing = popover.isShown
        syncUpkeep()
        requestScroll(animated: false)
        // Every time: a session that ended while the popover was closed is noticed now.
        loadBots()
        startWatching()
    }

    func close() {
        if popover.isShown { popover.performClose(nil) }
    }

    // MARK: Height

    /// What the popover's height should be now.
    private var layout: QuickComposeLayout {
        let screen = (anchor?.window?.screen ?? NSScreen.main)?.visibleFrame.height
        let notice = model.closedNotice.map {
            QuickComposeLayout.noticeHeight(text: Double(QuickComposeNoticePill.width($0.text, font: QuickComposeNoticePill.textFont)),
                                            room: Double(QuickComposeNoticePill.room(for: $0)))
        }
        return QuickComposeLayout(expanded: state.drawer.expanded, available: screen.map { Double($0) } ?? .infinity,
                                  composer: Double(composerWanted), notice: notice ?? 0)
    }

    /// Makes the popover as high as what it shows: the chat opened or closed, a notice came or went, or
    /// the draft wrapped. It hangs from the menu bar, so only its bottom edge moves, on the same curve as
    /// what SwiftUI fades in or out meanwhile (QuickComposeGlide).
    private func fitPopover(duration: Double = QuickComposeGlide.duration, animated: Bool = true) {
        guard isViewLoaded else { return }
        let moves = animated && !reduceMotion && popover.isShown
        let curve = QuickComposeGlide.curve
        let slide = moves ? Animation.timingCurve(curve.x1, curve.y1, curve.x2, curve.y2, duration: duration) : nil
        if model.selectedUnread != state.selectedUnread { model.selectedUnread = state.selectedUnread }
        // The words on the button change without a change of height.
        let opened = model.drawer.expanded != state.drawer.expanded
        if model.drawer != state.drawer {
            withAnimation(opened ? slide : nil) { model.drawer = state.drawer }
        }
        let layout = self.layout, chatHeight = CGFloat(layout.chatHeight), height = CGFloat(layout.height)
        // While the popover itself slides, the composer in it only moves along.
        let slides = glide.isUnderWay(at: Double(root.stageHeight))
        setComposer(CGFloat(layout.composer), duration: moves && !opened && !slides && state.drawer.expanded ? duration : nil)
        // One that goes keeps its room while it fades.
        if layout.notice > 0, model.noticeHeight != CGFloat(layout.notice) { model.noticeHeight = CGFloat(layout.notice) }
        if model.chatHeight != chatHeight {
            withAnimation(slide) { model.chatHeight = chatHeight }
            // A taller composer covers the end of the chat: keep the newest message above it.
            if state.scroll.following { requestScroll(animated: false) }
        }
        // One that is closing keeps its size; the next opening fits it again.
        guard showing || !popover.isShown else { return }
        if !state.drawer.revealing {
            revealTask?.cancel()
            revealTask = nil
        }
        switch glide.move(to: layout.height, from: Double(root.stageHeight), duration: duration, animated: animated, still: reduceMotion || !popover.isShown) {
        case .none:
            if state.drawer.revealing && moves {
                if opened || revealTask == nil {
                    revealTask?.cancel()
                    let wait = UInt64((max(duration, 0) * 1_000_000_000).rounded())
                    revealTask = Task { [weak self] in
                        try? await Task.sleep(nanoseconds: wait)
                        guard !Task.isCancelled else { return }
                        self?.revealTask = nil
                        self?.noteRevealed()
                    }
                }
            } else {
                revealTask?.cancel()
                revealTask = nil
                noteRevealed()
            }
        case .jump:
            revealTask?.cancel()
            revealTask = nil
            setHeight(height)
            noteRevealed()
        case .slide(let duration):
            revealTask?.cancel()
            revealTask = nil
            slideHeight(to: height, duration: duration)
        }
    }

    /// The open chat counts as seen only once the popover has got all the way to its height and fade.
    private func noteRevealed() {
        guard state.drawer.revealing, showing, revealTask == nil, !glide.isUnderWay(at: Double(root.stageHeight)) else { return }
        state.revealed()
    }

    /// From where it is now, a slide under way included: AppKit has one animation of the property at a
    /// time, and the new one takes the old one's place.
    private func slideHeight(to height: CGFloat, duration: Double) {
        let curve = QuickComposeGlide.curve
        slideCount += 1
        let slide = slideCount
        NSAnimationContext.runAnimationGroup({ context in
            context.duration = duration
            context.timingFunction = CAMediaTimingFunction(controlPoints: Float(curve.x1), Float(curve.y1), Float(curve.x2), Float(curve.y2))
            root.animator().stageHeight = height
        }, completionHandler: { [weak self] in
            // AppKit ends an animation on the thread it was started on.
            MainActor.assumeIsolated { self?.slideEnded(slide, at: height) }
        })
    }

    /// Also comes for a slide another one took the place of, and after the popover started to close.
    private func slideEnded(_ slide: Int, at height: CGFloat) {
        guard slide == slideCount, showing else { return }
        root.stageHeight = height
        noteRevealed()
    }

    /// At once. A slide under way goes on after a plain change of the property, so one of no length takes
    /// its place first.
    private func setHeight(_ height: CGFloat) {
        slideHeight(to: height, duration: 0)
        root.stageHeight = height
    }

    /// One step: the popover and the content's own constraint get the same height together, so neither
    /// pulls at the other. NSPopover's own animation stays off for it, as this is the animation.
    private func stand(at height: CGFloat) {
        let scale = view.window?.backingScaleFactor ?? 2, height = (height * scale).rounded() / scale
        rootHeight.constant = height
        // Shown afresh, `show` sizes it once it has its content.
        guard popover.isShown else { return }
        popover.animates = false
        popover.contentSize = NSSize(width: CGFloat(QuickComposeStage.popoverWidth), height: height)
        // The composer goes down with the edge in the same step.
        view.layoutSubtreeIfNeeded()
        // As it closes later.
        popover.animates = !reduceMotion
    }

    /// `duration` is nil for at once. Closed, the popover itself grows with the draft: both at once, so
    /// neither runs over the other.
    private func setComposer(_ height: CGFloat, duration: Double?) {
        guard composerBox != height else { return }
        composerBox = height
        guard let duration else {
            // As in `setHeight`.
            NSAnimationContext.runAnimationGroup { context in
                context.duration = 0
                composerHeight.animator().constant = height
            }
            composerHeight.constant = height
            return
        }
        NSAnimationContext.runAnimationGroup { context in
            context.duration = duration
            context.allowsImplicitAnimation = true
            composerHeight.animator().constant = height
            view.layoutSubtreeIfNeeded()
        }
    }

    /// A click outside the composer (QuickComposePress).
    private func press(_ place: QuickComposePress) {
        switch place.result(selected: state.selected) {
        case .toggleChat: toggleChat()
        case .pick(let slug): pick(slug)
        case .nothing: break
        }
    }

    /// The button under the Bots, and every click that does the same. The person keeps typing where they
    /// were.
    private func toggleChat() {
        defer { view.window?.makeFirstResponder(textView) }
        setChat(open: !state.drawer.expanded)
    }

    private func setChat(open: Bool) {
        guard state.setDrawer(expanded: open, leaving: readingPlace(state.selected), revealing: true) else { return }
        // The clock of the events' own times.
        scrollSteps.changed(expanded: open, at: ProcessInfo.processInfo.systemUptime)
        syncScroll()
        fitPopover()
        // Unseen until now, it may not have scrolled as far as it was asked to.
        if open, state.scroll.following { requestScroll(animated: false) }
    }

    /// Where the person is in the open chat of `slug`. A closed one stays where they left it.
    private func readingPlace(_ slug: String?) -> QuickComposePlace? {
        guard state.drawer.expanded, let slug else { return nil }
        return model.chat.place(in: state.histories[slug])
    }

    // Will, not did: the closing animation is still running when the click's mouse up arrives.
    func popoverWillClose(_ notification: Notification) {
        closedAt = Date()
        // It closes as high as it is, and the pointer is over nothing any more, which nobody else says.
        if glide.isUnderWay(at: Double(root.stageHeight)) {
            glide.hold(at: Double(root.stageHeight))
            setHeight(root.stageHeight)
        }
        model.hovering = false
        revealTask?.cancel()
        revealTask = nil
        // A closed popover asks the page for nothing: the page lets the chat's stream go at once.
        showing = false
        state.close()
        stopWatching()
        syncUpkeep()
        let epoch = shownEpoch
        shownEpoch = nil
        // Keeps the draft only for the gateway it was typed on, never during a reset or teardown.
        guard !droppingState, !tornDown, let epoch, state.isCurrent(epoch: epoch) else { return }
        state.draft = textView.string
    }

    /// Closed: the popover lets go of this controller until it shows again.
    func popoverDidClose(_ notification: Notification) {
        guard !popover.isShown, popover.contentViewController === self else { return }
        scrollSteps.endOpening()
        popover.contentViewController = nil
    }

    // MARK: Gateway

    /// Rebinds to the app's current gateway. A different one (or none) drops the list, the
    /// avatars, the drafts, the chats and the status, and closes the popover if it showed the old one.
    func gatewayChanged() {
        guard state.bind(origin: app?.quickComposeOriginHash) else { return }
        dropGatewayState()
    }

    /// Another server is about to become the app's. While the old page can still be asked, its chat watch
    /// and sockets are let go and everything of that gateway is dropped; `gatewayChanged` then binds to
    /// the new one.
    func gatewayWillChange(to next: URL) {
        guard !tornDown, state.leaves(for: NotificationParity.originHash(for: next)) else { return }
        reset()
    }

    /// Stop Hosting: everything goes, even if the gateway address stays the same.
    func reset() {
        state.reset()
        dropGatewayState()
    }

    /// Stop Hosting: resets, closes the popover and lets go of it so the controller can be freed.
    /// The app makes a new controller the next time quick compose opens.
    func tearDown() {
        guard !tornDown else { return }
        reset()
        showing = false
        syncUpkeep()
        tornDown = true
        popover.animates = false
        popover.close()
        popover.delegate = nil
        popover.contentViewController = nil
    }

    private func dropGatewayState() {
        droppingState = true
        defer { droppingState = false }
        shownEpoch = nil
        stopWatching()
        // The editor is emptied before the popover closes, so nothing on the closing path can copy
        // the old gateway's draft into the state that was just reset.
        if isViewLoaded { textView.show("") }
        close()
        dropLocalState()
        guard isViewLoaded else { return }
        refreshAll()
    }

    /// The main window's page is another document now, or is on its way out of the account. A closed
    /// popover watches nothing, so this is how it learns of a sign-out: what it kept goes before it
    /// can be shown again. After a plain reload only unsent drafts wait, out of sight, for the next
    /// opening to confirm the sign-in.
    func pageLoaded(_ load: QuickComposePageLoad) {
        guard !tornDown else { return }
        // Typed before there was a Bot to keep it for; the list that comes gives it one.
        var loose = ""
        switch load {
        case .leftAccount:
            stopWatching()
            state.signOut()
        case .reloaded:
            // An open popover hides its chat too until the list says who is signed in; what was typed
            // comes back with it.
            if let shownEpoch, state.isCurrent(epoch: shownEpoch) {
                if state.selected == nil { loose = textView.string } else { state.draft = textView.string }
            }
            stopWatching()
            state.pageReloaded()
        }
        if isViewLoaded { textView.show("") }
        dropLocalState()
        guard isViewLoaded else { return }
        refreshAll()
        if !loose.isEmpty {
            textView.show(loose)
            fitComposer()
        }
        guard popover.isShown else { return }
        shownEpoch = state.epoch
        loadBots()
    }

    /// The page has finished loading: an open popover asks it afresh rather than after what is left of a wait.
    func pageReady() {
        guard !tornDown else { return }
        historyUnavailable = false
        guard popover.isShown else { return }
        if state.bots.isEmpty { loadBots() }
        // Not stopWatching: this opening goes on, and with it a send on its way.
        t3.closeChat()
        pace = QuickComposeWatchPace()
        watchTask?.cancel()
        watchTask = nil
        refreshChat()
        startWatching()
    }

    /// Re-read only the list. A message that was refused still needs another press of Send.
    private func checkSignIn() {
        guard state.beginSessionCheck() else { signedOut(); return }
        stopWatching()
        if isViewLoaded { textView.show("") }
        dropLocalState()
        if popover.isShown { shownEpoch = state.epoch }
        refreshAll()
        loadBots()
    }

    /// The page signed out: everything of that account goes (Bots and names, avatars, drafts,
    /// chats, presence, unconfirmed send ids), the watch stops, and answers still on their way are
    /// refused. The popover stays open on the sign-in state if it was showing.
    func signedOut() {
        leavePreviousSession()
        botsProblem = .signedOut
        if isViewLoaded { refreshChat() }
    }

    /// What the controller holds beside `state` for one gateway and account.
    private func dropLocalState() {
        avatarLoads.removeAll()
        avatarFailed.removeAll()
        sending = false
        botsProblem = nil
        watchRefusal = nil
        historyUnavailable = false
        noticeTask?.cancel()
        revealTask?.cancel()
        revealTask = nil
        model.avatars = [:]
        model.presence = [:]
        model.hops = [:]
        model.faces.rest()
        model.chat.rows = [:]
        model.chat.list = nil
        model.history = nil
        model.banner = nil
        model.notice = nil
        syncScroll()
    }

    // MARK: Bots

    /// The roster belongs to another sign-in. Clear everything from its predecessor before
    /// applying the new list, without telling the person to sign in again.
    private func leavePreviousSession() {
        stopWatching()
        state.signOut()
        app?.menuBarSignedOut()
        if isViewLoaded { textView.show("") }
        dropLocalState()
        if popover.isShown { shownEpoch = state.epoch }
        refreshAll()
    }

    private func loadBots(retryChange: Bool = true) {
        guard let app else { return }
        guard state.origin != nil else {
            refreshChat()
            return
        }
        let ticket = state.beginLoad()
        Task { [weak self] in
            let beforeRequest = await app.quickComposeSessionKey()
            guard self?.state.isCurrent(ticket) == true else { return }
            let answer = await app.quickComposeBots()
            let afterRequest: Data?
            if case .signedOut = answer { afterRequest = nil }
            else { afterRequest = await app.quickComposeSessionKey() }
            guard let self else { return }
            let action = self.state.listAction(for: answer, ticket: ticket, before: beforeRequest, after: afterRequest)
            switch action {
            case .ignore: return
            case .retry:
                self.leavePreviousSession()
                if retryChange { self.loadBots(retryChange: false) }
                else { self.botsProblem = .botsFailed; self.refreshChat() }
            case .replace, .update:
                guard case .bots(let listed) = answer else { return }
                if action == .replace { self.leavePreviousSession() }
                let currentTicket = action == .replace ? self.state.beginLoad() : ticket
                let bots = listed.filter { !$0.hidden }.map(\.bot)
                let before = self.state.selected
                let images = self.state.imageVersions
                let place = self.readingPlace(self.state.selected)
                guard self.state.apply(bots: bots, ticket: currentTicket, leaving: place, sessionKey: afterRequest) else { return }
                // Avatars of Bots no longer listed go, so the cache never outgrows the list, and so do
                // replaced pictures.
                let current = self.state.imageVersions
                self.model.avatars = self.model.avatars.filter { current[$0.key] != nil && current[$0.key] == images[$0.key] }
                self.avatarLoads = self.avatarLoads.filter { current[$0.key] == $0.value }
                self.avatarFailed.removeAll()
                self.botsProblem = bots.isEmpty ? .noBots : nil
                if self.state.selected != before {
                    self.model.travel = 0
                    // Typed before there was a Bot to keep it for: it belongs to the one that opens.
                    if before == nil { self.state.draft += self.textView.string }
                    self.textView.show(self.state.draft)
                    self.restartWatching()
                } else {
                    self.startWatching()
                }
                self.refreshAll()
            case .checkSignIn:
                self.checkSignIn()
            case .unavailable:
                // A list already shown stays usable; the chat area says why only when there is none.
                guard self.state.bots.isEmpty else {
                    // A watch that stopped to have the list read again goes on, after its wait.
                    self.startWatching()
                    return
                }
                self.botsProblem = .botsFailed
                self.refreshChat()
            }
        }
    }

    /// Only a picture or an object avatar needs the gateway's image; the popover draws the rest.
    private func loadAvatar(for bot: QuickComposeBot) {
        guard let version = bot.look.imageVersion, let app, model.avatars[bot.slug] == nil, avatarLoads[bot.slug] == nil,
              !avatarFailed.contains(bot.slug) else { return }
        avatarLoads[bot.slug] = version
        let epoch = state.epoch
        Task { [weak self] in
            let image = await app.quickComposeAvatar(slug: bot.slug, version: version)
            // A Bot the list dropped meanwhile gets no avatar back, nor does another gateway or
            // account, nor a Bot whose picture was replaced while the old one loaded.
            guard let self, self.state.acceptsAvatar(slug: bot.slug, version: version, epoch: epoch) else { return }
            self.avatarLoads[bot.slug] = nil
            guard let image else {
                self.avatarFailed.insert(bot.slug)
                return
            }
            self.model.avatars[bot.slug] = image
        }
    }

    /// Tab and the arrow keys: the Bot beside the chosen one, around the ends of the row. With no other Bot
    /// the key does nothing, but the composer still has the keyboard after it.
    private func cycle(_ step: QuickComposeCycle.Step) {
        if let next = QuickComposeCycle.next(step, from: state.selected, in: state.bots.map(\.slug)) {
            pick(next)
        } else {
            view.window?.makeFirstResponder(textView)
        }
    }

    /// An arrow key, for the Bots only while there is nothing typed. Returns false to leave it to the text.
    private func arrow(_ step: QuickComposeCycle.Step, _ flags: NSEvent.ModifierFlags?) -> Bool {
        let modified = flags?.isDisjoint(with: [.shift, .control, .option, .command]) == false
        guard QuickComposeCycle.arrowsSwitch(draft: textView.string, composing: textView.hasMarkedText(), modified: modified) else { return false }
        cycle(step)
        return true
    }

    /// A key while something else in the popover has the keyboard (words selected in the chat, a button),
    /// or while the composer takes none because a message is going out. Otherwise the text view hears it
    /// first, and with it the input method (`textView(_:doCommandBy:)`). A key taken here goes no further, so
    /// no press ever counts in both places.
    private func keyPressed(_ event: NSEvent) -> Bool {
        guard showing, view.window?.firstResponder !== textView || !textView.isEditable else { return false }
        if let key = QuickComposeDrawerKey(rawValue: event.keyCode) { return drawerKey(key, event) }
        guard let key = QuickComposeCycle.Key(rawValue: event.keyCode) else { return false }
        switch key {
        case .tab:
            cycle(event.modifierFlags.contains(.shift) ? .backward : .forward)
            return true
        case .left: return arrow(.backward, event.modifierFlags)
        case .right: return arrow(.forward, event.modifierFlags)
        }
    }

    /// Up, Down and Escape (QuickComposeDrawerKey). Returns false to leave the key to the text.
    private func drawerKey(_ key: QuickComposeDrawerKey, _ event: NSEvent?) -> Bool {
        let modified = event?.modifierFlags.isDisjoint(with: [.shift, .control, .option, .command]) == false
        // AppKit raises when anything but a key event is asked whether it repeats.
        let repeated = event?.type == .keyDown && event?.isARepeat == true
        switch key.action(expanded: state.drawer.expanded, draft: textView.string, composing: textView.hasMarkedText(), modified: modified, repeated: repeated) {
        case .expand, .collapse: toggleChat()
        case .close: close()
        case .nothing: break
        case .text: return false
        }
        return true
    }

    /// Command-1 to Command-9: the Bot at that place in the row.
    private func pick(index: Int) -> Bool {
        guard state.bots.indices.contains(index) else { return false }
        pick(state.bots[index].slug)
        return true
    }

    /// The person picks a Bot: its own draft and chat come up, the chat where they left it, and the
    /// page moves its watch there.
    private func pick(_ slug: String) {
        defer { view.window?.makeFirstResponder(textView) }
        guard slug != state.selected else {
            model.revealTick += 1
            return
        }
        state.draft = textView.string
        let travel = model.stage.travel(from: state.selected, to: slug)
        guard state.select(slug, leaving: readingPlace(state.selected)) else { return }
        scrollSteps.endOpening()
        model.travel = travel
        textView.show(state.draft)
        setNotice(nil)
        watchRefusal = nil
        refreshAll()
        restartWatching()
    }

    // MARK: Live chat

    /// Asks T3 for the selected Bot's chat over and over while the popover is open. Each ask waits in the
    /// page until something changes, so an idle chat costs one quiet call per 20 s.
    private func startWatching() {
        guard showing, watchTask == nil, !historyUnavailable, let slug = state.selected else { return }
        let epoch = state.epoch, t3 = self.t3
        // Nothing for a new opening or another Bot. After T3 refused this Bot and the list still has it, the
        // loop waits here, so the two never ask each other in circles.
        let firstWait = pace.delay
        // The loop holds the controller only between awaits, never while the page or a wait goes on.
        watchTask = Task { [weak self] in
            var wait = firstWait
            while !Task.isCancelled {
                if wait > 0 { try? await Task.sleep(nanoseconds: UInt64(wait * 1_000_000_000)) }
                guard !Task.isCancelled, let since = self?.state.version(of: slug) else { return }
                let reply = await t3.watch(slug: slug, since: since)
                guard !Task.isCancelled, let delay = self?.watched(reply, slug: slug, epoch: epoch) else { return }
                wait = delay
            }
        }
    }

    /// Takes one watch answer. Returns the wait before the next ask, or nil when the loop ends.
    private func watched(_ reply: QuickComposeWatchReply, slug: String, epoch: UInt64) -> TimeInterval? {
        guard state.isCurrent(epoch: epoch) else { return nil }
        // Before `take`, which may start the next loop.
        let keepGoing = pace.record(reply)
        if !keepGoing { watchTask = nil }
        take(reply, slug: slug, epoch: epoch)
        return keepGoing ? pace.delay : nil
    }

    /// Another Bot: the open link moves there, if it reaches that Bot's machine.
    private func restartWatching() {
        watchTask?.cancel()
        watchTask = nil
        pace = QuickComposeWatchPace()
        startWatching()
    }

    /// Lets the chat go, and a send that has not gone out yet: the draft and its id stay, so sending
    /// again never delivers it twice.
    private func stopWatching() {
        watchTask?.cancel()
        watchTask = nil
        pace = QuickComposeWatchPace()
        t3.close()
    }

    private func take(_ reply: QuickComposeWatchReply, slug: String, epoch: UInt64) {
        model.banner = QuickComposeWatchPace.banner(for: reply)
        switch reply {
        case .snapshot(let history, let presence, let news):
            watchRefusal = nil
            let before = state.statuses
            let reading = readingPlace(slug)
            guard let change = state.apply(history: history, presence: presence, news: news, epoch: epoch, reading: reading) else { return }
            // Read from the copy kept here before this link was there to say so.
            if state.drawer.expanded, let news = state.readHere[slug] { t3.visit(slug: slug, news: news) }
            // The first answer after the popover opened may put the Bots that wait before the quiet ones.
            if model.chips.map(\.id) != state.bots.map(\.slug) { syncRow() }
            model.presence = state.statuses
            for slug in QuickComposeLiving.hops(from: before, to: state.statuses, selected: state.selected, reduceMotion: reduceMotion) {
                model.hops[slug, default: 0] += 1
            }
            guard history.slug == state.selected else { return }
            let wasTyping = model.showsTyping
            let jump = state.scrolled(.history(change))
            refreshChat()
            let typingJump = !wasTyping && model.showsTyping && state.scrolled(.typingAppeared)
            if jump || typingJump { requestScroll(animated: change != .reset) }
        case .unchanged, .closed:
            break
        case .refused(let outcome):
            watchRefusal = outcome
            if outcome == .signedOut {
                checkSignIn()
                return
            } else if outcome == .unsupported {
                historyUnavailable = true
                model.banner = nil
            } else if outcome == .unknownBot {
                loadBots()
            }
            refreshChat()
        }
    }

    private func requestScroll(animated: Bool) {
        model.scrollAnimated = animated && !reduceMotion
        model.scrollTick &+= 1
    }

    /// The chat drew its end, or that came into view or left it, for any reason (the app's own scrolling,
    /// content growing under a streaming reply, or the person). A chat still fading out after a switch
    /// says nothing about the one on screen, nor does an earlier list of the same Bot's.
    private func chatDrew(_ end: QuickComposeEnd, in list: UUID) {
        if end.inView || model.chat.list == nil { model.chat.list = list }
        guard model.chat.list == list else { return }
        track { $0.showed(end) }
    }

    /// The chat moved in its scroll view, by anyone (QuickComposeState.moved).
    private func chatMoved(slug: String, from last: QuickComposeViewport?, to now: QuickComposeViewport, live: Bool) {
        guard slug == state.selected else { return }
        track { $0.moved(from: last, to: now, live: live) }
    }

    /// The state changes at once, so a reply that comes next already finds it so. Only what SwiftUI shows
    /// of it waits: this may run while SwiftUI is laying out the chat.
    private func track(_ change: (inout QuickComposeState) -> Void) {
        let scroll = state.scroll, arrival = state.arrival
        change(&state)
        guard state.scroll != scroll || state.arrival != arrival else { return }
        DispatchQueue.main.async { [weak self] in self?.syncScroll() }
    }

    /// Only the person's own scrolling stops following: here their wheel or trackpad over the chat, and
    /// every other way in `chatMoved`. It also opens the chat, closes it and closes the popover
    /// (QuickComposeScrollSteps).
    private func startScrollMonitor() {
        guard scrollMonitor == nil else { return }
        scrollMonitor = EventMonitor(NSEvent.addLocalMonitorForEvents(matching: .scrollWheel) { [weak self] event in
            self?.userScrolled(event) == false ? nil : event
        })
    }

    private func stopScrollMonitor() {
        scrollMonitor?.remove()
        scrollMonitor = nil
    }

    /// Comes before the event scrolls anything, so what is under the pointer is as it was. Returns false for
    /// an event that must not scroll anything either.
    private func userScrolled(_ event: NSEvent) -> Bool {
        guard isViewLoaded, showing, event.window === view.window else { return true }
        let place = scrollPlace(event), y = Double(event.scrollingDeltaY), inverted = event.isDirectionInvertedFromDevice
        // AppKit gives the delta in content terms, however the fingers went for it: positive moves toward the
        // top, the older messages.
        let older = y > 0, phase = scrollPhase(event)
        switch scrollSteps.take(x: Double(event.scrollingDeltaX), y: y, inverted: inverted, precise: event.hasPreciseScrollingDeltas,
                                phase: phase, place: place, expanded: state.drawer.expanded, at: event.timestamp) {
        case .expand:
            setChat(open: true)
            return false
        case .collapse:
            // Closed by going on past its newest message, it is at that and not left scrolled up.
            if case .chat = place, !older { state.scrolled(.userScrolled(towardOlder: false)) }
            setChat(open: false)
            // Words selected in the chat may have had the keyboard.
            view.window?.makeFirstResponder(textView)
            return true
        case .dismiss:
            // Closing takes the scroll monitor away, which is still at work here.
            DispatchQueue.main.async { [weak self] in self?.close() }
            return true
        case nil:
            break
        }
        // The pull that opened the chat goes no further than that. Only the composer, if it began there, hears
        // that it ended.
        if scrollSteps.consumed {
            if scrollSteps.endDraft { scrollView.scrollWheel(with: event) }
            return false
        }
        guard case .chat(let viewport) = place, abs(event.scrollingDeltaY) > abs(event.scrollingDeltaX) else { return true }
        // There are no older ones to go to in a chat all in view, which goes on following.
        if older, viewport?.alwaysShowsEnd == true { return true }
        state.scrolled(.userScrolled(towardOlder: older))
        syncScroll()
        return true
    }

    private func scrollPhase(_ event: NSEvent) -> QuickComposeScrollSteps.Phase {
        if !event.momentumPhase.isEmpty { return .momentum }
        if event.phase.isEmpty { return .wheel }
        if event.phase.contains(.began) { return .began }
        if event.phase.contains(.mayBegin) { return .touched }
        return event.phase.isDisjoint(with: [.ended, .cancelled]) ? .moved : .ended
    }

    /// Which of the popover's three scroll views the pointer is over, if any: the composer's, the Bots' or the
    /// chat's.
    private func scrollPlace(_ event: NSEvent) -> QuickComposeScrollSteps.Place {
        if scrollView.bounds.contains(scrollView.convert(event.locationInWindow, from: nil)) {
            return .draft(scrolls: textView.frame.height > scrollView.contentSize.height + 1)
        }
        guard let point = panelPoint(event.locationInWindow) else { return .chrome }
        if (0..<QuickComposeStage.rowHeight).contains(Double(point.y)), Double(point.x) < QuickComposeStage.railWidth {
            return .bots(scrolls: model.stage.scrolls)
        }
        // A closed chat is laid out too, out of sight.
        guard state.drawer.expanded, model.chatState == .messages, model.chat.frame.contains(point) else { return .chrome }
        return .chat(model.chat.viewport(of: state.selected))
    }

    /// A point of the popover's window in the SwiftUI panel's space: from its top left, y down.
    private func panelPoint(_ windowPoint: NSPoint) -> CGPoint? {
        guard let hosting = hostingView else { return nil }
        let point = hosting.convert(windowPoint, from: nil)
        return hosting.isFlipped ? point : CGPoint(x: point.x, y: hosting.bounds.height - point.y)
    }

    private func jumpToLatest() {
        if state.scrolled(.opened) { requestScroll(animated: true) }
        syncScroll()
    }

    private func syncScroll() {
        let scroll = state.scroll
        if model.arrival != state.arrival { model.arrival = state.arrival }
        if model.arrivalTick != state.replacements { model.arrivalTick = state.replacements }
        if model.following != scroll.following { model.following = scroll.following }
        if model.unseen != scroll.unseen { model.unseen = scroll.unseen }
    }

    // MARK: Faces

    /// The eyes follow the pointer, wherever it is over the popover.
    private func look(at windowPoint: NSPoint?) {
        guard model.open, !reduceMotion else { return }
        if let windowPoint, let point = panelPoint(windowPoint) {
            model.faces.target = QuickComposePoint(x: point.x, y: point.y)
        } else {
            model.faces.target = nil
        }
    }

    /// The pointer over the Bots or the line under them brings up the newest message there, while the chat
    /// is closed (QuickComposePeek).
    private func hover(at windowPoint: NSPoint?) {
        let over = showing && windowPoint.flatMap { panelPoint($0) }.map { QuickComposePeek.isOver(y: Double($0.y)) } == true
        if model.hovering != over { model.hovering = over }
    }

    /// After a keystroke they follow the text caret, until the pointer moves again.
    private func lookAtTextCaret() {
        guard model.open, !reduceMotion, let window = view.window else { return }
        let caret = textView.firstRect(forCharacterRange: NSRange(location: textView.selectedRange().location, length: 0), actualRange: nil)
        guard caret.origin.x.isFinite, caret.origin.y.isFinite, caret != .zero else { return }
        look(at: window.convertPoint(fromScreen: caret.origin))
    }

    private func editorFocused(_ focused: Bool) {
        pill?.focused = focused
    }

    /// Starts and stops what runs beside the watch (QuickComposeUpkeep). Called whenever the popover shows
    /// or closes, the Bots come or go (a sign-out included), and Reduce Motion changes.
    private func syncUpkeep() {
        let upkeep = QuickComposeUpkeep(shown: showing, hasBots: !state.bots.isEmpty, reduceMotion: reduceMotion)
        if upkeep.scrollMonitor { startScrollMonitor() } else { stopScrollMonitor() }
        if model.open != upkeep.faces { model.open = upkeep.faces }
        if upkeep.blinks { startLively() } else { stopLively() }
    }

    /// Blinks and glances, one Bot at a time. The task holds the controller only for each beat.
    private func startLively() {
        guard livelyTask == nil else { return }
        livelyTask = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(nanoseconds: UInt64.random(in: 1_300_000_000...3_000_000_000))
                guard !Task.isCancelled, let self else { return }
                self.beat()
                try? await Task.sleep(nanoseconds: 130_000_000)
                guard !Task.isCancelled else { return }
                self.model.faces.blinking = nil
            }
        }
    }

    private func beat() {
        let awake = state.bots.filter {
            QuickComposeLiving(activity: state.statuses[$0.slug], selected: $0.slug == state.selected, reduceMotion: false).blinks
        }
        model.faces.blinking = awake.randomElement()?.slug
        model.faces.glance = Double.random(in: -1...1)
    }

    private func stopLively() {
        livelyTask?.cancel()
        livelyTask = nil
        model.faces.rest()
    }

    // MARK: Sending

    @objc private func send() {
        guard !sending, let bot = state.selectedBot else { return }
        switch QuickComposeMessage.check(textView.string) {
        case .empty:
            return
        case .tooLong:
            setNotice(QuickComposeNotice(text: "Too long for a quick note. Open Threebot to send it.", action: .openApp))
            return
        case .ready(let text):
            sending = true
            refreshControls()
            // An earlier failure is not this message's, a retry of the same draft included.
            clearProblem()
            // The chat opens for the reply, unless this server has none to show here.
            if !historyUnavailable { setChat(open: true) }
            let epoch = state.epoch
            // The same draft to the same Bot keeps its id until it is confirmed, so a retry after a
            // lost answer reaches the server as the same message and is not delivered twice.
            let firstId = state.messageId(slug: bot.slug, text: text)
            // Where that id may be already. Another machine's T3 would take it for a new message.
            let target = state.pendingSend(slug: bot.slug, text: text)?.target
            let t3 = self.t3
            // Now, not once the page has answered: the popover may be closed or the account gone by then.
            let session = t3.session
            Task { [weak self] in
                var messageId = firstId
                let outcome = await t3.send(slug: bot.slug, text: text, messageId: messageId, target: target, session: session, track: { id, target in
                    if let self, self.state.isCurrent(epoch: epoch) { self.state.trackSend(messageId: id, to: target) }
                }, replace: { next in
                    if let self, self.state.isCurrent(epoch: epoch) { self.state.replaceSend(messageId: firstId, with: next) }
                    messageId = next
                })
                guard let self, self.state.isCurrent(epoch: epoch) else { return }
                self.sending = false
                if outcome == .signedOut {
                    self.checkSignIn()
                    return
                }
                // The notice says so: Send is theirs to press again, and is a new message then.
                if outcome == .moved { self.state.abandonSend(messageId: messageId) }
                if outcome == .done {
                    self.state.confirmSend(messageId: messageId)
                    self.state.clearDraft(for: bot.slug)
                    if self.state.selected == bot.slug {
                        self.textView.show("")
                        self.state.draft = ""
                        self.fitComposer()
                        // The bubble arriving in the chat says it was sent; the line says so only without one.
                        if self.state.scrolled(.sent) { self.requestScroll(animated: true) }
                        self.syncScroll()
                    } else {
                        // Its chat opens on the message just sent, not where it was left before.
                        self.state.forgetPlace(of: bot.slug)
                    }
                }
                self.setNotice(.after(outcome, botName: bot.name, showsInChat: !self.historyUnavailable && self.watchTask != nil, current: self.model.notice))
                self.refreshControls()
            }
        }
    }

    @objc private func openInApp() {
        let slug = state.selected
        close()
        app?.quickComposeOpen(slug: slug)
    }

    /// Files go through the full composer, which uploads them; the draft stays here meanwhile.
    @objc private func attachInApp() { openInApp() }

    @objc private func showMenu() {
        close()
        app?.showStatusMenu()
    }

    // MARK: Text

    func textDidChange(_ notification: Notification) {
        state.draft = textView.string
        if !sending { clearProblem() }
        fitComposer()
        refreshControls()
        lookAtTextCaret()
    }

    func textView(_ textView: NSTextView, doCommandBy selector: Selector) -> Bool {
        switch selector {
        case #selector(NSResponder.insertNewline(_:)):
            if textView.hasMarkedText() { return false }
            if NSApp.currentEvent?.modifierFlags.contains(.shift) == true {
                textView.insertNewlineIgnoringFieldEditor(nil)
            } else if NSApp.currentEvent?.type != .keyDown || NSApp.currentEvent?.isARepeat != true {
                // A key held down answers no question a send came back with.
                send()
            }
            return true
        case #selector(NSResponder.cancelOperation(_:)):
            return drawerKey(.escape, NSApp.currentEvent)
        case #selector(NSResponder.moveUp(_:)):
            return drawerKey(.up, NSApp.currentEvent)
        case #selector(NSResponder.moveDown(_:)):
            return drawerKey(.down, NSApp.currentEvent)
        // Tab, also with Option or Control, never writes a tab here nor takes the keyboard elsewhere.
        case #selector(NSResponder.insertTab(_:)), #selector(NSResponder.insertTabIgnoringFieldEditor(_:)), #selector(NSWindow.selectNextKeyView(_:)):
            // An input method's own Tab never gets here; one it lets through leaves its letters alone.
            if !textView.hasMarkedText() { cycle(.forward) }
            return true
        case #selector(NSResponder.insertBacktab(_:)), #selector(NSWindow.selectPreviousKeyView(_:)):
            if !textView.hasMarkedText() { cycle(.backward) }
            return true
        case #selector(NSResponder.moveLeft(_:)):
            return arrow(.backward, NSApp.currentEvent?.modifierFlags)
        case #selector(NSResponder.moveRight(_:)):
            return arrow(.forward, NSApp.currentEvent?.modifierFlags)
        default:
            return false
        }
    }

    private func fitComposer() {
        guard let manager = textView.layoutManager, let container = textView.textContainer else { return }
        manager.ensureLayout(for: container)
        let height = CGFloat(QuickComposeComposer.height(used: Double(manager.usedRect(for: container).height), line: textLine))
        composerWanted = height
        fitPopover(duration: 0.12, animated: state.drawer.expanded)
    }

    // MARK: Refresh

    private func clearProblem() {
        let left = QuickComposeNotice.withoutProblem(model.notice)
        if left != model.notice { setNotice(left) }
    }

    private func setNotice(_ notice: QuickComposeNotice?) {
        noticeTask?.cancel()
        noticeTask = nil
        if model.notice != notice { model.notice = notice }
        fitPopover()
        guard notice?.tone == .success else { return }
        noticeTask = Task { [weak self] in
            try? await Task.sleep(nanoseconds: 2_200_000_000)
            guard !Task.isCancelled else { return }
            self?.model.notice = nil
            self?.fitPopover()
        }
    }

    private func refreshAll() {
        guard isViewLoaded else { return }
        syncUpkeep()
        syncRow()
        // Before the selection: the new chat's list reads where to open as it appears.
        syncScroll()
        if model.selected != state.selected { model.selected = state.selected }
        if model.presence != state.statuses { model.presence = state.statuses }
        let hint = app?.activeShortcut?.displayName
        if model.hint != hint { model.hint = hint }
        textView.placeholder = state.selectedBot.map { "Message \($0.name)" } ?? "Message"
        if textView.string != state.draft { textView.show(state.draft) }
        for bot in state.bots { loadAvatar(for: bot) }
        refreshChat()
        fitComposer()
        refreshControls()
    }

    /// The Bots in their row. Whether they all fit does not depend on their order, which depends on that.
    private func syncRow() {
        state.arrange(crowded: QuickComposeModel.stage(of: rowChips).scrolls)
        let chips = rowChips
        if model.chips != chips { model.chips = chips }
    }

    private var rowChips: [QuickComposeModel.Chip] {
        zip(state.bots, QuickComposeBot.menuTitles(state.bots)).map { QuickComposeModel.Chip(bot: $0, title: $1) }
    }

    /// What the chat area shows, from the most basic problem down to the chat itself.
    private func refreshChat() {
        let history = state.selectedHistory
        if model.history != history { model.history = history }
        let chat: QuickComposeModel.ChatState
        if state.origin == nil {
            chat = .noServer
        } else if let botsProblem {
            chat = botsProblem
        } else if state.bots.isEmpty {
            chat = .loadingBots
        } else if historyUnavailable {
            chat = .unavailable
        } else if let history {
            switch history.phase {
            case .loading: chat = .loading
            case .empty: chat = .empty
            case .failed: chat = .failed
            case .ready: chat = .messages
            }
        } else {
            chat = watchRefusal == .signedOut ? .signedOut : .loading
        }
        if model.chatState != chat { model.chatState = chat }
        let busy = state.selected.flatMap { state.presence[$0] }?.isBusy == true
        let streaming = history?.messages.last.map { $0.role == .bot && $0.streaming } ?? false
        let typing = busy && !streaming && chat == .messages
        if model.showsTyping != typing { model.showsTyping = typing }
        syncScroll()
        fitPopover()
    }

    private func refreshControls() {
        guard isViewLoaded else { return }
        let ready: Bool
        if case .ready = QuickComposeMessage.check(textView.string) { ready = true } else { ready = false }
        let canSend = ready && !sending && state.selectedBot != nil
        sendButton.isEnabled = canSend
        textView.isEditable = !sending && !state.awaitingDrafts
        plusButton.isEnabled = state.selectedBot != nil
        guard canSend != sendReady else { return }
        sendReady = canSend
        sendButton.contentTintColor = .quickCompose { canSend ? $0.send : $0.secondary }
        // A small lift when the draft becomes sendable, none under Reduce Motion.
        guard canSend, !reduceMotion, popover.isShown else { return }
        sendButton.alphaValue = 0.55
        NSAnimationContext.runAnimationGroup { context in
            context.duration = 0.18
            context.timingFunction = CAMediaTimingFunction(name: .easeOut)
            sendButton.animator().alphaValue = 1
        }
    }
}

// MARK: App glue

extension AppDelegate: QuickComposeT3Page {
    /// The current gateway's origin hash, or nil while none is up (before launch, or after Stop Hosting).
    var quickComposeOriginHash: String? {
        guard gatewayReady, !hostingStopped else { return nil }
        return NotificationParity.originHash(for: gateway)
    }

    func installQuickCompose(menu: NSMenu) {
        let shortcuts = NSMenu()
        for preset in QuickComposeHotKey.presets {
            let item = shortcuts.addItem(withTitle: preset.displayName, action: #selector(chooseShortcut(_:)), keyEquivalent: "")
            item.representedObject = preset.storageValue
            item.target = self
        }
        shortcuts.addItem(.separator())
        let off = shortcuts.addItem(withTitle: "Off", action: #selector(chooseShortcut(_:)), keyEquivalent: "")
        off.representedObject = QuickComposeShortcutSetting.off
        off.target = self
        let compose = menu.addItem(withTitle: "Quick Compose", action: #selector(toggleQuickCompose), keyEquivalent: "")
        compose.target = self
        let shortcut = menu.addItem(withTitle: "Global Shortcut", action: nil, keyEquivalent: "")
        shortcut.submenu = shortcuts
        menu.addItem(.separator())
        hotKey.onPress = { [weak self] in self?.toggleQuickCompose() }
        applyShortcut()
    }

    /// Registers the saved shortcut. Returns false when macOS or another app refused it.
    @discardableResult
    func applyShortcut() -> Bool {
        let wanted = QuickComposeShortcutSetting.resolve(stored: UserDefaults.standard.string(forKey: QuickComposeShortcutSetting.defaultsKey))
        guard let wanted else {
            hotKey.unregister()
            activeShortcut = nil
            return true
        }
        return use(wanted)
    }

    /// Refused, the shortcut before it goes on working.
    private func use(_ wanted: QuickComposeHotKey) -> Bool {
        guard wanted != activeShortcut else { return true }
        guard hotKey.register(keyCode: wanted.keyCode, modifiers: wanted.modifiers) else { return false }
        activeShortcut = wanted
        return true
    }

    /// Changes to the shortcut stored as `value`, and keeps the choice only once macOS took it. Returns false
    /// when macOS or another app refused it, with everything as it was.
    func changeShortcut(to value: String, in defaults: UserDefaults = .standard) -> Bool {
        if let wanted = QuickComposeShortcutSetting.resolve(stored: value) {
            guard use(wanted) else { return false }
        } else {
            hotKey.unregister()
            activeShortcut = nil
        }
        defaults.set(value, forKey: QuickComposeShortcutSetting.defaultsKey)
        return true
    }

    @objc func chooseShortcut(_ sender: NSMenuItem) {
        guard let value = sender.representedObject as? String else { return }
        if !changeShortcut(to: value) {
            let alert = NSAlert()
            alert.messageText = "That shortcut is in use"
            alert.informativeText = "macOS or another app already uses \(QuickComposeHotKey.parse(value)?.displayName ?? "it"). Choose another one."
            alert.runModal()
        }
    }

    @objc func statusItemClicked(_ sender: NSStatusBarButton) {
        let event = NSApp.currentEvent
        if event?.type == .rightMouseUp || event?.modifierFlags.contains(.control) == true {
            showStatusMenu()
        } else {
            toggleQuickCompose()
        }
    }

    @objc func toggleQuickCompose() {
        guard let button = statusItem?.button else { return }
        let controller = quickCompose ?? QuickComposeController(app: self)
        quickCompose = controller
        controller.toggle(from: button)
    }

    /// The status item's menu, opened in place: the item has no menu of its own, so a left click
    /// reaches the popover.
    func showStatusMenu() {
        guard let statusItem, let statusMenu else { return }
        quickCompose?.close()
        statusItem.menu = statusMenu
        statusItem.button?.performClick(nil)
        statusItem.menu = nil
    }

    /// The signed-in page's own origin while quick compose may ask it: never a sign-in page, a stopped host,
    /// or a server on its way in or out. Its scripts check it again in the page.
    private var quickComposePageOrigin: String? {
        guard gatewayReady, !hostingStopped, !busy, !signingIn, let page = webView.url, isSameOrigin(page) else { return nil }
        return QuickComposePage.origin(for: gateway)
    }

    /// Kept for as long as the app runs: WebKit drops a script world nobody holds, and with it the open links.
    private static let quickComposeWorld = WKContentWorld.world(name: QuickComposeT3Script.world)

    /// Only the app's own loopback host has a known identity without a sign-in cookie.
    /// On other servers a missing session cannot establish continuity after a refusal.
    fileprivate func quickComposeSessionKey() async -> Data? {
        guard let origin = quickComposePageOrigin, let url = URL(string: origin + "/api/bots") else { return nil }
        let cookies = await webView.configuration.websiteDataStore.httpCookieStore.allCookies()
        guard quickComposePageOrigin == origin else { return nil }
        let signIn = cookies.filter { $0.name == "bot_session" || $0.name == "CF_Authorization" }
        let header = GatewayCookies.header(for: url, from: signIn)
        let local = remote == nil && host.running && ["localhost", "127.0.0.1", "[::1]"].contains(url.host ?? "")
        guard header != nil || local else { return nil }
        return Data(SHA256.hash(data: Data((origin + "\n" + (header ?? "local")).utf8)))
    }

    func quickComposeBots() async -> QuickComposeBotList {
        guard !signingIn else { return .signedOut }
        guard let origin = quickComposePageOrigin else { return .failed }
        return await withCheckedContinuation { continuation in
            webView.callAsyncJavaScript(QuickComposeBotList.script, arguments: ["origin": origin], in: nil, in: Self.quickComposeWorld) { result in
                continuation.resume(returning: QuickComposeBotList(try? result.get()))
            }
        }
    }

    func runT3(_ arguments: [String: String]) async -> QuickComposeT3Reply? {
        guard let origin = quickComposePageOrigin else { return QuickComposeT3Reply(ok: false, reason: "notReady") }
        let values = arguments.merging(["origin": origin]) { $1 }
        return await withCheckedContinuation { continuation in
            webView.callAsyncJavaScript(QuickComposeT3Script.source, arguments: values, in: nil, in: Self.quickComposeWorld) { result in
                continuation.resume(returning: QuickComposeT3Reply(try? result.get()))
            }
        }
    }

    func tellT3(_ arguments: [String: String]) {
        // Without an origin the script still closes, and does nothing else.
        let values = arguments.merging(["origin": quickComposePageOrigin ?? ""]) { $1 }
        webView.callAsyncJavaScript(QuickComposeT3Script.source, arguments: values, in: nil, in: Self.quickComposeWorld, completionHandler: nil)
    }

    /// The Bot's avatar through the notification avatar cache, which is kept per gateway and version.
    func quickComposeAvatar(slug: String, version: String) async -> NSImage? {
        guard let url = NotificationParity.avatarURL(slug: slug, version: version, gateway: gateway), isSameOrigin(url),
              let originHash = NotificationParity.originHash(for: url) else { return nil }
        let cookieStore = webView.configuration.websiteDataStore.httpCookieStore
        let png = await notificationAvatars.png(slug: slug, version: version, url: url, originHash: originHash) { @MainActor in
            GatewayCookies.header(for: url, from: await cookieStore.allCookies())
        }
        return png.flatMap { NSImage(data: $0) }
    }

    /// Brings the window forward on the Bot, in place if the page can.
    func quickComposeOpen(slug: String?) {
        openApp()
        guard let slug, QuickComposeBotList.isLinkable(slug), let origin = quickComposePageOrigin,
              let target = URL(string: "/?bot=\(slug)", relativeTo: gateway)?.absoluteURL else { return }
        Task {
            // The page's own world: its listener takes no event from another one.
            let opened = try? await webView.callAsyncJavaScript(QuickComposePage.openScript, arguments: ["origin": origin, "url": target.absoluteString],
                                                               in: nil, contentWorld: .page)
            guard opened as? Bool != true, quickComposePageOrigin == origin else { return }
            webView.load(URLRequest(url: target))
        }
    }
}
