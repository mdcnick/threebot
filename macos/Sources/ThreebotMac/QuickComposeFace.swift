import AppKit
import SwiftUI
#if SWIFT_PACKAGE
import ThreebotMacCore
#endif

/// The Bots' faces in quick compose: the same outlines, colors and eyes their avatars have in
/// Threebot, drawn as vectors, with an uploaded picture or object avatar shown as the gateway draws it.

// MARK: Colors

enum QuickComposeGlass {
    /// AppKit draws popovers in Liquid Glass: macOS 26 or later, in an app built with its SDK (Xcode 26,
    /// Swift 6.2). An older Xcode still builds the app, with the look macOS 14 and 15 have.
    static let isAvailable: Bool = {
        #if compiler(>=6.2)
        if #available(macOS 26.0, *) { return true }
        #endif
        return false
    }()
}

extension QuickComposeTheme {
    /// The theme for this Mac.
    static func current(dark: Bool, reduceTransparency: Bool) -> QuickComposeTheme {
        theme(dark: dark, reduceTransparency: reduceTransparency, liquidGlass: QuickComposeGlass.isAvailable)
    }
}

extension Color {
    init(quickCompose color: QuickComposeColor, opacity: Double = 1) {
        self.init(.sRGB, red: color.red, green: color.green, blue: color.blue, opacity: opacity)
    }

    init(_ tone: QuickComposeTone) { self.init(quickCompose: tone.color, opacity: tone.alpha) }
}

extension NSColor {
    convenience init(quickCompose tone: QuickComposeTone) {
        self.init(srgbRed: tone.color.red, green: tone.color.green, blue: tone.color.blue, alpha: tone.alpha)
    }

    /// A theme color that follows the appearance of the view it is drawn in, and Reduce Transparency.
    static func quickCompose(_ tone: @escaping (QuickComposeTheme) -> QuickComposeTone) -> NSColor {
        NSColor(name: nil) { appearance in
            let dark = appearance.bestMatch(from: [.aqua, .darkAqua]) == .darkAqua
            let opaque = NSWorkspace.shared.accessibilityDisplayShouldReduceTransparency
            return NSColor(quickCompose: tone(QuickComposeTheme.current(dark: dark, reduceTransparency: opaque)))
        }
    }
}

private struct QuickComposeThemeKey: EnvironmentKey {
    static let defaultValue = QuickComposeTheme.light
}

extension EnvironmentValues {
    var quickComposeTheme: QuickComposeTheme {
        get { self[QuickComposeThemeKey.self] }
        set { self[QuickComposeThemeKey.self] = newValue }
    }
}

/// The coordinate spaces the faces, the caret and the chat measure themselves in.
enum QuickComposeSpace {
    static let panel = "quick-compose-panel"
    static let row = "quick-compose-row"
    static let chat = "quick-compose-chat"
}

// MARK: Live state

/// What the eyes follow while the popover is open. Apart from the panel's model, so a moving pointer
/// redraws only the eyes.
@MainActor
final class QuickComposeLiveFaces: ObservableObject {
    /// The pointer, or the text caret after a keystroke, in the panel's space. Nil looks ahead.
    @Published var target: QuickComposePoint?
    /// The Bot blinking right now.
    @Published var blinking: String?
    /// Where a busy Bot looks, -1 left to 1 right.
    @Published var glance = 0.0

    func rest() {
        target = nil
        blinking = nil
        glance = 0
    }
}

// MARK: Body

/// A drawn avatar outline. The frame is the round avatar's; other shapes keep their size against it.
struct QuickComposeOutline: Shape {
    let shape: QuickComposeShape

    func path(in rect: CGRect) -> Path {
        let radius = min(rect.width, rect.height) / 2
        let points = shape.outline.map { CGPoint(x: rect.midX + $0.x * radius, y: rect.midY + $0.y * radius) }
        var path = Path()
        guard points.count > 2 else { return path }
        for index in points.indices {
            let point = points[index], next = points[(index + 1) % points.count]
            let middle = CGPoint(x: (point.x + next.x) / 2, y: (point.y + next.y) / 2)
            if index == 0 { path.move(to: middle) } else { path.addQuadCurve(to: middle, control: point) }
        }
        // The page leaves its first corner straight; closing through it keeps the curve smooth.
        let first = CGPoint(x: (points[0].x + points[1].x) / 2, y: (points[0].y + points[1].y) / 2)
        path.addQuadCurve(to: first, control: points[0])
        path.closeSubpath()
        return path
    }
}

/// Threebot's own avatar (server/avatar-t3.mts) as a still: a night sky over three banks of cloud.
struct QuickComposeNightSky: View {
    private struct Bank {
        let base: UInt32
        let tip: UInt32
        let middle: UInt32
        /// x, y and radius in the avatar's units, back to front.
        let puffs: [(x: Double, y: Double, r: Double)]
    }

    private static let banks = [
        Bank(base: 0x29296C, tip: 0x36357F, middle: 0x2F2E76,
             puffs: [(126, 158, 15), (150, 146, 18), (101, 148, 17), (177, 122, 22), (75, 126, 21), (205, 100, 24), (46, 98, 24), (232, 84, 22), (16, 76, 24)]),
        Bank(base: 0x413499, tip: 0x5C4EC0, middle: 0x4C3FAA,
             puffs: [(128, 178, 17), (150, 172, 20), (105, 170, 20), (178, 152, 27), (83, 151, 28), (212, 130, 33), (47, 124, 33), (8, 108, 38), (247, 112, 26)]),
        Bank(base: 0x6048BF, tip: 0x927AE5, middle: 0x7661D3,
             puffs: [(136, 224, 20), (110, 216, 24), (164, 208, 30), (76, 200, 30), (203, 174, 36), (2, 166, 52), (241, 151, 30)]),
    ]
    private static let stars: [(x: Double, y: Double, r: Double)] = [(59, 47, 9.5), (100, 22, 6.5), (174, 27, 3.8), (197, 76, 3.2), (29, 92, 3)]

    private static func color(_ hex: UInt32, _ opacity: Double = 1) -> Color { Color(quickCompose: QuickComposeColor(hex: hex), opacity: opacity) }

    var body: some View {
        Canvas { context, size in
            let side = 2 * QuickComposeShape.unit
            let scale = min(size.width, size.height) / side
            context.scaleBy(x: scale, y: scale)
            let disc = Path(ellipseIn: CGRect(x: 0, y: 0, width: side, height: side))
            context.clip(to: disc)
            context.fill(disc, with: .linearGradient(
                Gradient(colors: [Self.color(0x07152F), Self.color(0x151443), Self.color(0x32155B)]),
                startPoint: CGPoint(x: side * 0.08, y: 0), endPoint: CGPoint(x: side * 0.86, y: side)))
            context.fill(disc, with: .radialGradient(
                Gradient(colors: [Self.color(0x5165D8, 0.42), Self.color(0x283075, 0.16), Self.color(0x111635, 0)]),
                center: CGPoint(x: side * 0.68, y: side * 0.21), startRadius: 0, endRadius: side * 0.68))
            for star in Self.stars {
                var path = Path()
                path.move(to: CGPoint(x: star.x, y: star.y - star.r))
                path.addQuadCurve(to: CGPoint(x: star.x + star.r, y: star.y), control: CGPoint(x: star.x + 0.3, y: star.y - 0.3))
                path.addQuadCurve(to: CGPoint(x: star.x, y: star.y + star.r), control: CGPoint(x: star.x + 0.3, y: star.y + 0.3))
                path.addQuadCurve(to: CGPoint(x: star.x - star.r, y: star.y), control: CGPoint(x: star.x - 0.3, y: star.y + 0.3))
                path.addQuadCurve(to: CGPoint(x: star.x, y: star.y - star.r), control: CGPoint(x: star.x - 0.3, y: star.y - 0.3))
                context.fill(path, with: .color(Self.color(0xF4F6FF)))
            }
            for bank in Self.banks {
                let ridge = bank.puffs.sorted { $0.x < $1.x }
                var mass = Path()
                mass.move(to: CGPoint(x: -40, y: 270))
                mass.addLine(to: CGPoint(x: -40, y: ridge[0].y))
                for puff in ridge { mass.addLine(to: CGPoint(x: puff.x, y: puff.y)) }
                mass.addLine(to: CGPoint(x: 270, y: ridge[ridge.count - 1].y))
                mass.addLine(to: CGPoint(x: 270, y: 270))
                mass.closeSubpath()
                context.fill(mass, with: .color(Self.color(bank.base)))
                let crest = Gradient(stops: [
                    .init(color: Self.color(bank.tip), location: 0), .init(color: Self.color(bank.middle), location: 0.2),
                    .init(color: Self.color(bank.base), location: 0.56),
                ])
                for puff in bank.puffs {
                    context.fill(Path(ellipseIn: CGRect(x: puff.x - puff.r, y: puff.y - puff.r, width: puff.r * 2, height: puff.r * 2)),
                                 with: .linearGradient(crest, startPoint: CGPoint(x: puff.x, y: puff.y - puff.r), endPoint: CGPoint(x: puff.x, y: puff.y + puff.r)))
                }
            }
        }
    }
}

/// How a Bot's avatar is drawn right now: its look and the gateway's image.
struct QuickComposeAppearance {
    let slug: String
    let look: QuickComposeLook
    let image: NSImage?

    /// The gateway's image is what shows, eyes included.
    var showsImage: Bool { look.usesImage && image != nil }
    var shape: QuickComposeShape { look.usesImage && image == nil ? look.standIn : look.shape }
    func fill(dark: Bool) -> QuickComposeColor { look.fill(dark: dark, seed: slug) }
    func eyes(dark: Bool) -> QuickComposeColor { look.eyes(on: fill(dark: dark), dark: dark) }

    /// How far a drawn body moves down so its lowest point stands on the bottom of its frame.
    func drop(size: CGFloat) -> CGFloat { showsImage ? 0 : (1 - shape.foot) * size / 2 }
    /// The top of the head from the top of the frame.
    func head(size: CGFloat) -> CGFloat { showsImage ? 0 : (1 + shape.head) * size / 2 + drop(size: size) }
}

/// A Bot's body without its eyes.
struct QuickComposeBody: View {
    let appearance: QuickComposeAppearance
    let size: CGFloat
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.quickComposeTheme) private var theme

    var body: some View {
        Group {
            if appearance.showsImage, let image = appearance.image {
                if appearance.look.form == .picture {
                    Image(nsImage: image).resizable().interpolation(.high).aspectRatio(contentMode: .fill)
                        .frame(width: size, height: size)
                        .clipShape(Circle())
                } else {
                    // The gateway's drawing keeps a tenth of its size free around the avatar.
                    Image(nsImage: image).resizable().interpolation(.high).aspectRatio(contentMode: .fit)
                        .frame(width: size * 1.1, height: size * 1.1)
                }
            } else if appearance.look.form == .nightSky {
                QuickComposeNightSky()
            } else {
                let fill = appearance.fill(dark: colorScheme == .dark)
                QuickComposeOutline(shape: appearance.shape)
                    .fill(Color(quickCompose: fill))
                    .overlay {
                        if QuickComposeLook.needsEdge(fill, on: theme.header.color) {
                            QuickComposeOutline(shape: appearance.shape).stroke(Color(theme.secondary).opacity(0.6), lineWidth: 1)
                        }
                    }
                    .offset(y: appearance.drop(size: size))
            }
        }
        .frame(width: size, height: size)
    }
}

// MARK: Eyes

/// Two eyes as Threebot draws them: soft bars, shut to a line for a nap or a blink.
struct QuickComposeEyePair: View {
    let size: CGFloat
    let color: Color
    var closed = false
    var blinking = false
    /// In the avatar's own units.
    var shift = QuickComposePoint.zero

    var body: some View {
        let unit = size / (2 * QuickComposeShape.unit)
        let gap = closed ? 35.0 : 30.0, rise = closed ? 14.0 : -8.0
        let width = closed ? 42.0 : 22.0, height = closed ? 8.0 : blinking ? 6.0 : 60.0
        ZStack {
            ForEach([-1.0, 1.0], id: \.self) { side in
                Capsule()
                    .fill(color)
                    .frame(width: width * unit, height: height * unit)
                    .offset(x: (side * gap + shift.x) * unit, y: (rise + shift.y) * unit)
            }
        }
        .frame(width: size, height: size)
    }
}

/// The eyes on the ground line: they follow the pointer, look around while busy, and blink.
@MainActor
struct QuickComposeLiveEyes: View {
    @ObservedObject var live: QuickComposeLiveFaces
    let slug: String
    let living: QuickComposeLiving
    let reach: Double
    let size: CGFloat
    let color: Color

    var body: some View {
        GeometryReader { geometry in
            let shift = gaze(from: geometry.frame(in: .named(QuickComposeSpace.panel)))
            let blinking = living.blinks && live.blinking == slug
            QuickComposeEyePair(size: size, color: color, closed: living.napping, blinking: blinking, shift: shift)
                .animation(living.moves ? .easeOut(duration: 0.22) : nil, value: shift)
                .animation(living.moves ? .easeInOut(duration: 0.08) : nil, value: blinking)
                .animation(living.moves ? .easeInOut(duration: 0.2) : nil, value: living.napping)
        }
        .frame(width: size, height: size)
    }

    private func gaze(from frame: CGRect) -> QuickComposePoint {
        if living.tracksPointer {
            return QuickComposeGaze.offset(from: QuickComposePoint(x: frame.midX, y: frame.midY), to: live.target, reach: reach)
        }
        if living.looksAround { return QuickComposePoint(x: live.glance * QuickComposeGaze.reachX * reach, y: -2) }
        return .zero
    }
}

/// A small still face: beside a reply, and over an empty chat.
struct QuickComposeStillFace: View {
    let appearance: QuickComposeAppearance
    let size: CGFloat
    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        ZStack {
            QuickComposeBody(appearance: appearance, size: size)
            if !appearance.showsImage {
                QuickComposeEyePair(size: size, color: Color(quickCompose: appearance.eyes(dark: colorScheme == .dark)))
                    .offset(y: appearance.drop(size: size))
            }
        }
        .frame(width: size, height: size)
        .accessibilityHidden(true)
    }
}

// MARK: Badges

/// Three dots that light up in turn, or hold still when nothing may move.
@MainActor
struct QuickComposeDots: View {
    let color: Color
    let size: CGFloat
    let moves: Bool

    var body: some View {
        // Two views, so a loop started while motion was allowed ends with it.
        if moves { QuickComposeMovingDots(color: color, size: size) } else { row { _ in 0.75 } }
    }

    private func row(_ opacity: @escaping (Int) -> Double) -> some View {
        HStack(spacing: size * 0.7) {
            ForEach(0..<3, id: \.self) { index in
                Circle().fill(color).frame(width: size, height: size).opacity(opacity(index))
            }
        }
    }
}

@MainActor
private struct QuickComposeMovingDots: View {
    let color: Color
    let size: CGFloat
    @State private var lit = false

    var body: some View {
        HStack(spacing: size * 0.7) {
            ForEach(0..<3, id: \.self) { index in
                Circle()
                    .fill(color)
                    .frame(width: size, height: size)
                    .opacity(lit ? 1 : 0.4)
                    .offset(y: lit ? -size * 0.3 : size * 0.2)
                    .animation(.easeInOut(duration: 0.55).repeatForever().delay(Double(index) * 0.16), value: lit)
            }
        }
        .onAppear { lit = true }
    }
}

/// What floats by a Bot's head: a thought bubble while it works, a dot for a new reply, a question
/// or a failure, and a small z while it naps.
@MainActor
struct QuickComposeBadge: View {
    let living: QuickComposeLiving
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.quickComposeTheme) private var theme

    var body: some View {
        switch living.badge {
        case .thought:
            QuickComposeDots(color: Color(QuickComposeTheme.working), size: 3.5, moves: living.pulsesThought)
                .frame(width: 26, height: 15)
                .background(Capsule().fill(bubble))
                .overlay(alignment: .bottomLeading) { Circle().fill(bubble).frame(width: 4, height: 4).offset(x: 1, y: 4) }
                .shadow(color: .black.opacity(0.22), radius: 2, y: 1)
        case .unread:
            dot(Color(QuickComposeTheme.unread))
        case .needsYou:
            symbol("questionmark", Color(nsColor: .systemOrange))
        case .failed:
            symbol("exclamationmark", Color(nsColor: .systemRed))
        case .none:
            if living.napping {
                HStack(alignment: .top, spacing: 0) {
                    Text("z").font(.system(size: 10, weight: .bold, design: .rounded)).padding(.top, 3)
                    Text("z").font(.system(size: 7, weight: .bold, design: .rounded))
                }
                .foregroundStyle(Color(theme.secondary))
            }
        }
    }

    private var bubble: Color { colorScheme == .dark ? Color(quickCompose: QuickComposeColor(hex: 0x3A415A)) : .white }

    private func dot(_ color: Color) -> some View {
        Circle().fill(color).frame(width: 11, height: 11)
            .overlay(Circle().strokeBorder(Color(theme.opaque.header), lineWidth: 1.5).padding(-1.5))
    }

    private func symbol(_ name: String, _ color: Color) -> some View {
        Image(systemName: name)
            .font(.system(size: 8, weight: .heavy))
            .foregroundStyle(Color.white)
            .frame(width: 14, height: 14)
            .background(Circle().fill(color))
            .overlay(Circle().strokeBorder(Color(theme.opaque.header), lineWidth: 1.5).padding(-1.5))
    }
}

/// The main Bot's star at its face's lower right, as Threebot's sidebar has it (Avatar.tsx): a third of
/// the avatar wide.
@MainActor
struct QuickComposeStar: View {
    let size: CGFloat
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.quickComposeTheme) private var theme

    var body: some View {
        let colors = QuickComposeTheme.star(dark: colorScheme == .dark), side = max(12, size * 0.32)
        Image(systemName: "star.fill")
            .font(.system(size: max(7, size * 0.17), weight: .bold))
            .foregroundStyle(Color(colors.ink))
            .frame(width: side, height: side)
            .background(Circle().fill(Color(colors.disc)))
            .overlay(Circle().strokeBorder(Color(theme.opaque.header), lineWidth: 2).padding(-2))
    }
}

// MARK: Rhythm

/// The slow breath of a napping Bot and the small bounce of a working one. Paused, with no frame drawn
/// for it, whenever the Bot has neither: Reduce Motion, a closed popover, any other status.
struct QuickComposeRhythm: ViewModifier {
    let living: QuickComposeLiving
    let seed: String

    func body(content: Content) -> some View {
        TimelineView(.animation(minimumInterval: 1.0 / 24, paused: living.rhythm == nil)) { context in
            let stretch = living.stretch(at: context.date.timeIntervalSinceReferenceDate, seed: seed)
            content.scaleEffect(x: 1 - (stretch - 1) / 2, y: stretch, anchor: .bottom)
        }
    }
}

// MARK: Hop

/// One small jump when a Bot has a new reply: up, stretched, and down on a loose spring. `count`
/// only grows for a hop (QuickComposeLiving.hops), which Reduce Motion never allows.
struct QuickComposeHop: ViewModifier {
    let count: Int
    let height: CGFloat

    private struct Pose {
        var lift: CGFloat = 0
    }

    func body(content: Content) -> some View {
        content.keyframeAnimator(initialValue: Pose(), trigger: count) { view, pose in
            view
                .scaleEffect(x: 1 - 0.06 * pose.lift, y: 1 + CGFloat(QuickComposeStage.hopStretch) * pose.lift, anchor: .bottom)
                .offset(y: -height * pose.lift)
        } keyframes: { _ in
            KeyframeTrack(\Pose.lift) {
                CubicKeyframe(1, duration: 0.12)
                SpringKeyframe(0, duration: 0.5, spring: Spring(response: 0.34, dampingRatio: 0.5))
            }
        }
    }
}
