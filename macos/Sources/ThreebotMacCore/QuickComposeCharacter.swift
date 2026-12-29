import Foundation

/// How a Bot looks and behaves in quick compose, with no UI: the outline and color its avatar has in
/// Threebot, what its face and badge say for a status, and where its eyes point.

/// A point in avatar or view space, y down.
public struct QuickComposePoint: Hashable, Sendable {
    public var x: Double
    public var y: Double

    public init(x: Double, y: Double) {
        self.x = x
        self.y = y
    }

    public static let zero = QuickComposePoint(x: 0, y: 0)
}

// MARK: Shape

/// Threebot's avatar outlines (server/character.mts SILHOUETTES): each is a radius per angle around
/// the center, where 1 is the round avatar's radius.
public enum QuickComposeShape: String, CaseIterable, Sendable {
    case ball, blob, pebble, squircle, tablet, capsule, hex, gem, wedge, drop, cloud, flower, clover, star, spark, heart, dome

    /// Older names Bots may still carry (shared/avatar-config.json shapeAliases).
    static let aliases: [String: QuickComposeShape] = [
        "sphere": .ball, "hexagon": .hex, "sparkle": .spark, "teardrop": .drop, "egg": .pebble, "bean": .pebble,
        "cylinder": .capsule, "crystal": .gem, "shield": .gem, "arch": .dome, "leaf": .drop,
    ]

    /// The shape Threebot draws for a stored name: an unknown one is a blob there too.
    public init(name: String?) {
        let name = name ?? ""
        self = QuickComposeShape(rawValue: name) ?? Self.aliases[name] ?? .blob
    }

    /// Points around the outline, as the page's engine draws it.
    static let pointCount = 96
    /// The page's eye measures, in units of the round avatar's radius (114.27 in its view box).
    public static let unit = 114.27

    func radius(at angle: Double) -> Double {
        switch self {
        case .ball: return 1
        case .blob: return 0.94 + 0.05 * sin(2 * angle + 0.6) + 0.03 * sin(3 * angle + 1.4)
        case .pebble: return Self.superellipse(angle, 2.4, 1, 0.82)
        case .squircle: return Self.superellipse(angle, 4.4, 0.9, 0.9)
        case .tablet: return Self.superellipse(angle, 4.2, 0.72, 1)
        case .capsule: return Self.superellipse(angle, 2.9, 0.62, 1)
        case .hex: return Self.polygon(angle, 6, 0, 0.14)
        case .gem: return Self.polygon(angle, 4, 0, 0.12)
        case .wedge: return Self.polygon(angle, 3, -Double.pi / 2, 0.16)
        case .drop:
            let up = 0.46 * pow((1 - sin(angle)) / 2, 9)
            return 0.72 + 0.26 * pow((1 + sin(angle)) / 2, 0.7) + up
        case .cloud: return Self.lobes(angle, 6, 0.15, Double.pi / 6, 0.7)
        case .flower: return Self.lobes(angle, 6, 0.26, Double.pi, 1)
        case .clover: return Self.lobes(angle, 4, 0.3, 0, 0.8)
        case .star: return Self.lobes(angle, 5, 0.4, Double.pi / 2, 1.3)
        case .spark: return Self.lobes(angle, 4, 0.46, 0, 1.3)
        case .heart:
            // Measured from the top: a notch, two lobes, then in to a soft point.
            let x = abs(atan2(cos(angle), -sin(angle))) / Double.pi
            if x < 0.3 { return 0.6 + 0.42 * pow(max(sin((x / 0.3) * (Double.pi / 2)), 0), 0.8) }
            let side = 0.3 * pow(max(sin(((x - 0.3) / 0.7) * Double.pi), 0), 0.8)
            return 1.02 - side + 0.12 * max(0, (x - 0.86) / 0.14)
        case .dome: return sin(angle) < 0 ? 0.98 : Self.superellipse(angle, 5, 0.98, 0.84)
        }
    }

    private static func superellipse(_ angle: Double, _ n: Double, _ ax: Double, _ ay: Double) -> Double {
        let c = abs(cos(angle)) / ax, s = abs(sin(angle)) / ay
        return 1 / pow(pow(c, n) + pow(s, n), 1 / n)
    }

    private static func polygon(_ angle: Double, _ sides: Double, _ rotation: Double, _ softness: Double) -> Double {
        let step = 2 * Double.pi / sides
        let turned = (angle - rotation).truncatingRemainder(dividingBy: step)
        let local = (turned + step).truncatingRemainder(dividingBy: step) - step / 2
        let edge = cos(Double.pi / sides) / cos(local)
        return edge + (1 - edge) * softness
    }

    private static func lobes(_ angle: Double, _ count: Double, _ depth: Double, _ phase: Double, _ sharpness: Double) -> Double {
        1 - depth + depth * pow(max((1 + cos(count * angle + phase)) / 2, 0), sharpness)
    }

    private static let outlines: [QuickComposeShape: [QuickComposePoint]] = {
        var out: [QuickComposeShape: [QuickComposePoint]] = [:]
        for shape in QuickComposeShape.allCases {
            out[shape] = (0..<pointCount).map { index in
                let angle = Double(index) / Double(pointCount) * 2 * Double.pi
                let radius = shape.radius(at: angle)
                return QuickComposePoint(x: cos(angle) * radius, y: sin(angle) * radius)
            }
        }
        return out
    }()

    /// The outline around 0, y down. Joined through its midpoints it is the page's own curve.
    public var outline: [QuickComposePoint] { Self.outlines[self] ?? [] }

    /// The outline's lowest and highest point, so every Bot can stand with its feet on one line and
    /// carry its badge at its own head height.
    public var foot: Double { outline.map(\.y).max() ?? 1 }
    public var head: Double { outline.map(\.y).min() ?? -1 }

    /// How far the eyes may travel: less where the body is too narrow to hold them.
    public var gazeReach: Double { self == .wedge ? 0.6 : 1 }
}

// MARK: Look

extension QuickComposeColor {
    /// The palette names a Bot's color may use, as shared/avatar-color.mts merges them. Black is
    /// left out: Threebot shows it black on light and white on dark.
    static let named: [String: QuickComposeColor] = [
        "white": .init(hex: 0xF2F2F0), "brown": .init(hex: 0x936439), "red": .init(hex: 0xFF263C), "orange": .init(hex: 0xFF6700),
        "amber": .init(hex: 0xFFAF38), "yellow": .init(hex: 0xFF9800), "green": .init(hex: 0x00C972), "teal": .init(hex: 0x1CC3B0),
        "cyan": .init(hex: 0x00BCA6), "blue": .init(hex: 0x1084FE), "purple": .init(hex: 0xA97EFE), "violet": .init(hex: 0x9159FE),
        "pink": .init(hex: 0xFF5EB1), "magenta": .init(hex: 0xFF309B), "gray": .init(hex: 0x777777),
    ]

    public init(hex: UInt32) {
        self.init(red: Double((hex >> 16) & 0xFF) / 255, green: Double((hex >> 8) & 0xFF) / 255, blue: Double(hex & 0xFF) / 255)
    }

    /// WCAG relative luminance, 0 to 1.
    var luminance: Double {
        func linear(_ value: Double) -> Double { value <= 0.04045 ? value / 12.92 : pow((value + 0.055) / 1.055, 2.4) }
        return 0.2126 * linear(red) + 0.7152 * linear(green) + 0.0722 * linear(blue)
    }

    /// WCAG contrast ratio, 1 to 21.
    public func contrast(with other: QuickComposeColor) -> Double {
        (max(luminance, other.luminance) + 0.05) / (min(luminance, other.luminance) + 0.05)
    }
}

/// What a Bot looks like, read from the fields `/api/bots` gives: a drawn shape, Threebot's own
/// night sky, or a picture or object only the gateway can draw (its avatar.png).
public struct QuickComposeLook: Hashable, Sendable {
    public enum Form: Hashable, Sendable {
        case drawn(QuickComposeShape)
        /// `t3`, Threebot's default: a round night sky with white eyes.
        case nightSky
        /// An uploaded picture, shown in a circle.
        case picture
        /// An object avatar (`object:<id>`), shown as the gateway draws it.
        case object
    }

    public let form: Form
    /// The Bot's own color. Nil when the gateway named none.
    public let color: QuickComposeColor?
    /// Stored as "black": black on a light popover, white on a dark one.
    public let adaptiveBlack: Bool
    /// Stands in for a picture or object until its image is here, or when it cannot load.
    public let standIn: QuickComposeShape
    /// Names the gateway's image for this look, so a replaced picture is fetched again. Nil when the
    /// Bot is drawn here.
    public let imageVersion: String?

    /// `picture` is the address of the uploaded picture as the gateway stores it, new for each upload.
    public init(shape: String? = nil, color: String? = nil, picture: String? = nil) {
        let object = shape?.hasPrefix("object:") == true
        standIn = object || shape == "t3" ? .ball : QuickComposeShape(name: shape)
        if picture != nil {
            form = .picture
        } else if object {
            form = .object
        } else if shape == "t3" {
            form = .nightSky
        } else {
            form = .drawn(standIn)
        }
        imageVersion = picture.map(Self.version) ?? (object ? Self.version("\(shape ?? "") \(color ?? "")") : nil)
        adaptiveBlack = color == "black"
        if form == .nightSky {
            self.color = QuickComposeColor.named["purple"]
        } else if let color, !adaptiveBlack {
            // Threebot shows a color it does not know as teal.
            self.color = QuickComposeColor.named[color] ?? QuickComposeColor.parse(color) ?? QuickComposeColor.named["teal"]
        } else {
            self.color = nil
        }
    }

    /// FNV-1a as 16 hex characters: short, the same on every launch, and valid as the avatar's `?v=`.
    private static func version(_ text: String) -> String {
        let hash = text.utf8.reduce(UInt64(0xCBF2_9CE4_8422_2325)) { ($0 ^ UInt64($1)) &* 0x100_0000_01B3 }
        let digits = String(hash, radix: 16)
        return String(repeating: "0", count: 16 - digits.count) + digits
    }

    /// Only these need the gateway's image; everything else is drawn here.
    public var usesImage: Bool { form == .picture || form == .object }

    /// The outline to stand and badge the Bot by.
    public var shape: QuickComposeShape {
        switch form {
        case .drawn(let shape): return shape
        case .nightSky, .picture, .object: return .ball
        }
    }

    /// The body color now: the listed one, else a stable placeholder.
    public func fill(dark: Bool, seed: String) -> QuickComposeColor {
        if form == .nightSky, let color { return color }
        if adaptiveBlack { return QuickComposeColor(hex: dark ? 0xFFFFFF : 0x000000) }
        return color ?? QuickComposeColor.placeholder(seed: seed)
    }

    static let lightEyes = QuickComposeColor(hex: 0xECEAF5)
    static let darkEyes = QuickComposeColor(hex: 0x29263A)
    /// Below this the eyes would vanish into the body.
    static let readableEyes = 1.4

    /// Eyes in the popover's own tone, as if cut out of the body, unless the body is that tone too.
    public func eyes(on fill: QuickComposeColor, dark: Bool) -> QuickComposeColor {
        if form == .nightSky { return QuickComposeColor(hex: 0xFFFFFF) }
        let (wanted, other) = dark ? (Self.darkEyes, Self.lightEyes) : (Self.lightEyes, Self.darkEyes)
        return wanted.contrast(with: fill) >= Self.readableEyes ? wanted : other
    }

    /// Whether the body needs an outline to stand off the surface behind it.
    public static func needsEdge(_ fill: QuickComposeColor, on surface: QuickComposeColor) -> Bool { fill.contrast(with: surface) < 1.6 }
}

// MARK: Behavior

/// What a Bot does on the ground line for its status. Everything that moves is off while the popover
/// is closed and under Reduce Motion; the badge and the open or closed eyes still say the status.
public struct QuickComposeLiving: Equatable, Sendable {
    public enum Eyes: Equatable, Sendable {
        /// Looks at the pointer, then at the text caret while the person types.
        case contact
        /// Busy: looks around.
        case glancing
        case open
        /// Napping.
        case closed
    }

    public enum Badge: Equatable, Sendable { case none, thought, unread, needsYou, failed }

    public let eyes: Eyes
    public let badge: Badge
    /// Motion is allowed: the popover is open and Reduce Motion is off.
    public let moves: Bool

    public init(eyes: Eyes, badge: Badge, moves: Bool) {
        self.eyes = eyes
        self.badge = badge
        self.moves = moves
    }

    /// `activity` is nil until T3 has said anything about the Bot: awake, no badge.
    public init(activity: QuickComposeActivity?, selected: Bool, hovered: Bool = false, open: Bool = true, reduceMotion: Bool) {
        moves = open && !reduceMotion
        switch activity {
        case .working: badge = .thought
        case .waiting: badge = .needsYou
        case .failed: badge = .failed
        // The chat on screen is being read: no unread dot for it.
        case .unread: badge = selected ? .none : .unread
        case .idle, .done, .new, nil: badge = .none
        }
        if selected || hovered {
            eyes = .contact
        } else {
            switch activity {
            case .working: eyes = .glancing
            case .idle, .done: eyes = .closed
            case .waiting, .failed, .unread, .new, nil: eyes = .open
            }
        }
    }

    /// A face that only shows who is speaking: beside a reply, or over an empty chat.
    public static let still = QuickComposeLiving(eyes: .open, badge: .none, moves: false)

    public var napping: Bool { eyes == .closed }
    public var tracksPointer: Bool { moves && eyes == .contact }
    public var looksAround: Bool { moves && eyes == .glancing }
    public var blinks: Bool { moves && eyes != .closed }
    public var pulsesThought: Bool { moves && badge == .thought }

    /// A slow loop of the body: how long one round takes, and how much it stretches.
    public struct Rhythm: Equatable, Sendable {
        public let period: TimeInterval
        public let stretch: Double
    }

    /// The most any rhythm stretches a Bot.
    static let fullStretch = 0.03

    /// A napping Bot breathes slowly and a working one bounces a little; the others stand still.
    public var rhythm: Rhythm? {
        guard moves else { return nil }
        if badge == .thought { return Rhythm(period: 1.3, stretch: Self.fullStretch) }
        return napping ? Rhythm(period: 4.2, stretch: 0.025) : nil
    }

    /// How tall the body is at `time`, 1 at rest. `seed` puts each Bot at its own point of the loop.
    public func stretch(at time: TimeInterval, seed: String = "") -> Double {
        guard let rhythm else { return 1 }
        let start = Double(seed.unicodeScalars.reduce(0) { ($0 &* 31 &+ Int($1.value)) % 97 }) / 97
        return 1 + rhythm.stretch * (1 - cos(2 * Double.pi * (time / rhythm.period + start))) / 2
    }

    /// The Bots that hop once for a new reply: known before, unread only now, and not the one being
    /// read. The presence kept from the last opening counts, so a reply that came while the popover
    /// was closed hops as it opens.
    public static func hops(from old: [String: QuickComposeActivity], to new: [String: QuickComposeActivity], selected: String?, reduceMotion: Bool) -> Set<String> {
        guard !reduceMotion else { return [] }
        return Set(new.compactMap { slug, activity in
            guard slug != selected, activity.isUnread, let before = old[slug], !before.isUnread else { return nil }
            return slug
        })
    }
}

/// How far the eyes move toward a point, in the avatar's own units.
public enum QuickComposeGaze {
    public static let reachX = 16.0
    public static let reachY = 13.0
    /// How far away, in points, the eyes are halfway to their limit.
    static let softness = 60.0

    /// Toward `target` from the face's center, never past the reach and still with no target.
    public static func offset(from center: QuickComposePoint, to target: QuickComposePoint?, reach: Double = 1) -> QuickComposePoint {
        guard let target else { return .zero }
        let dx = target.x - center.x, dy = target.y - center.y
        let distance = (dx * dx + dy * dy).squareRoot()
        guard distance.isFinite, distance > 0 else { return .zero }
        let pull = 1 / (distance + softness)
        return QuickComposePoint(x: dx * pull * reachX * reach, y: dy * pull * reachY * reach)
    }
}
