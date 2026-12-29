import Foundation

/// The page draws the Mac window's title strip, and WebKit takes every press there. This script
/// asks the app to move the window when a press on an empty part of that strip turns into a drag.
public enum WindowDrag {
    /// The script message handler, in a content world the page's own scripts can't reach.
    public static let handlerName = "threebotWindow"

    public enum Action: String {
        case drag
        case doubleClick
    }

    /// What the script asks for, and the press it asks about: where it was in CSS pixels, its click count,
    /// and when it happened in milliseconds since 1970.
    public struct Request: Equatable {
        public let action: Action
        public let x: Double
        public let y: Double
        public let clicks: Int
        public let at: Double

        public init?(message: Any) {
            guard let body = message as? [String: Any],
                  let action = (body["action"] as? String).flatMap(Action.init(rawValue:)),
                  let x = body["x"] as? Double, let y = body["y"] as? Double, let clicks = body["clicks"] as? Int,
                  let at = body["at"] as? Double else { return nil }
            self.action = action
            self.x = x
            self.y = y
            self.clicks = clicks
            self.at = at
        }
    }

    /// Whether a frame's origin, as WebKit reports it, is the gateway's. A default port may be 0.
    public static func isGateway(scheme: String, host: String, port: Int, gateway: URL) -> Bool {
        func bare(_ host: String) -> String { host.trimmingCharacters(in: CharacterSet(charactersIn: "[]")).lowercased() }
        guard let gatewayScheme = gateway.scheme?.lowercased(), let gatewayHost = gateway.host else { return false }
        let standard = gatewayScheme == "https" ? 443 : 80
        return scheme.lowercased() == gatewayScheme && bare(host) == bare(gatewayHost)
            && (port == 0 ? standard : port) == (gateway.port ?? standard)
    }

    /// Works on any gateway version: it needs no markup from the page. A click never starts a drag,
    /// and controls, popovers, scroll bars, selectable text and the page's own drags stay the page's.
    /// Like the desktop flag, it does nothing on another site's sign-in page.
    public static func script(gateway: URL) -> String {
        """
        (() => {
          try {
            if (window.location.origin !== new URL(\(DesktopShell.jsString(gateway.absoluteString))).origin) return;
          } catch { return; }
          // STRIP is .chat-header's height in web/src/styles/theme-grokbot.css (other themes may differ); TITLE is a standard macOS title bar's.
          const STRIP = 52, TITLE = 28, SCROLL_BAR = 16, SLOP = 3;
          const CONTROLS = "a,button,input,textarea,select,option,label,summary,img,video,audio,canvas,iframe,embed,object," +
            "[contenteditable]:not([contenteditable=false]),[draggable=true],[tabindex]:not([tabindex^='-'])," +
            "[role=button],[role=link],[role=tab],[role=checkbox],[role=radio],[role=switch],[role=slider]," +
            "[role=separator],[role=combobox],[role=textbox],[role=option],[role=menuitem]";
          const OVERLAYS = "dialog,[popover],[data-popover],[role=dialog],[role=alertdialog],[role=menu],[role=listbox],[role=tooltip]";
          let press = null, presses = 0, swallowClick = false;

          const contains = (box, x, y) => x >= box.left && x <= box.right && y >= box.top && y <= box.bottom;
          // Text can be selected unless it has scrolled under a header, which lets presses through to it.
          const overText = (x, y) => {
            if ([...document.querySelectorAll("header")].some((header) => contains(header.getBoundingClientRect(), x, y))) return false;
            const node = document.caretRangeFromPoint?.(x, y)?.startContainer;
            if (node?.nodeType !== 3 || getComputedStyle(node.parentElement).webkitUserSelect === "none") return false;
            const text = document.createRange();
            text.selectNodeContents(node);
            return [...text.getClientRects()].some((box) => contains(box, x, y));
          };
          const isTitleStrip = (event) => {
            const { clientX: x, clientY: y } = event;
            if (!event.isTrusted || event.button !== 0 || event.ctrlKey || event.defaultPrevented || y >= STRIP) return false;
            const path = event.composedPath().filter((node) => node.nodeType === 1);
            if (!path.length || !["auto", "default"].includes(getComputedStyle(path[0]).cursor)) return false;
            for (const element of path) {
              if (element.matches(CONTROLS)) return false;
              const box = element.getBoundingClientRect();
              // A dialog that fills the window has the title strip inside it; a smaller one floats over it.
              if (element.matches(OVERLAYS) && (box.top > 0 || box.width < window.innerWidth)) return false;
              const style = getComputedStyle(element);
              if (style.touchAction === "none") return false;
              const scrolls = (overflow, content, size) => /auto|scroll/.test(overflow) && content > size;
              if (scrolls(style.overflowY, element.scrollHeight, element.clientHeight) && x >= box.right - SCROLL_BAR) return false;
              if (scrolls(style.overflowX, element.scrollWidth, element.clientWidth) && y >= box.bottom - SCROLL_BAR) return false;
            }
            // The height of a standard title bar always moves the window.
            return y < TITLE || !overText(x, y);
          };
          // Resolves to whether the app did it.
          const ask = (action, { x, y, clicks, at }) =>
            window.webkit.messageHandlers.\(handlerName).postMessage({ action, x, y, clicks, at }).catch(() => false);
          // `at` is when the mouse did it, however late the page gets to run.
          const point = (event) => ({
            x: event.clientX, y: event.clientY, clicks: event.detail, at: Date.now() - (performance.now() - event.timeStamp)
          });
          const clearSelection = () => {
            const selection = window.getSelection();
            if (selection?.type === "Range") selection.removeAllRanges();
          };

          window.addEventListener("mousedown", () => { presses += 1; press = null; swallowClick = false; }, true);
          window.addEventListener("mousedown", (event) => {
            if (isTitleStrip(event)) press = { ...point(event), asked: false, moved: false };
          });
          window.addEventListener("mousemove", (event) => {
            if (!press || press.asked || !event.isTrusted) return;
            if (!(event.buttons & 1)) { press = null; return; }
            if (Math.hypot(event.clientX - press.x, event.clientY - press.y) < SLOP) return;
            const asking = press;
            asking.asked = true;
            ask("\(Action.drag.rawValue)", asking).then((moved) => {
              // A late answer says nothing about a newer press.
              if (moved !== true || press !== asking) return;
              asking.moved = true;
              // The first few points can select nearby text before the window takes over.
              clearSelection();
            });
          }, true);
          window.addEventListener("mouseup", () => {
            const moved = press?.moved === true;
            press = null;
            if (!moved) return;
            clearSelection();
            // Letting go after moving the window is not a click. That click would come right now, or never.
            swallowClick = true;
            setTimeout(() => { swallowClick = false; }, 0);
          }, true);
          window.addEventListener("keydown", () => { swallowClick = false; }, true);
          window.addEventListener("click", (event) => {
            // A click from the keyboard has a detail of 0.
            if (!swallowClick || event.detail === 0) return;
            swallowClick = false;
            event.preventDefault();
            event.stopImmediatePropagation();
          }, true);
          window.addEventListener("dblclick", (event) => {
            if (!isTitleStrip(event)) return;
            const asked = presses;
            ask("\(Action.doubleClick.rawValue)", point(event)).then((done) => { if (done === true && presses === asked) clearSelection(); });
          });
        })();
        """
    }
}

/// What the user's mouse really did in the web view. The page can only ask, and its messages arrive
/// late: each press moves the window at most once, while it is held, and only when asked about that press.
public struct WindowPress {
    /// A press in the web view's own points, from its top left, and when it happened in milliseconds since 1970.
    public struct Point: Equatable {
        let x: Double, y: Double, clicks: Int, at: Double

        public init(x: Double, y: Double, clicks: Int, at: Double) {
            self.x = x
            self.y = y
            self.clicks = clicks
            self.at = at
        }

        /// The page's coordinates and times may be rounded. A request about an earlier press has an
        /// earlier time, even at the same point.
        func matches(_ request: WindowDrag.Request, zoom: Double) -> Bool {
            request.at >= at - 10 && request.clicks == clicks && abs(request.x * zoom - x) <= 2 && abs(request.y * zoom - y) <= 2
        }
    }

    private enum State: Equatable {
        case idle
        case down(Point)
        case moving
        case released
        case doubleClicked(Point, at: TimeInterval)
    }

    private var state = State.idle

    public init() {}

    /// The window took this press, and the page hasn't been told that it ended.
    public var owesRelease: Bool { state == .moving }

    /// True when the page must get the release of an earlier press before it hears about this one.
    public mutating func mouseDown(_ point: Point) -> Bool {
        let owed = owesRelease
        state = .down(point)
        return owed
    }

    public enum ReleaseStep {
        case send, wait, stop
    }

    /// What to do about the owed release. WebKit reads the real buttons, so it waits until all of them are
    /// up. The limit only keeps a missed change from polling forever.
    public func releaseStep(buttons: Int, waited: TimeInterval) -> ReleaseStep {
        guard owesRelease else { return .stop }
        if buttons == 0 { return .send }
        return waited < 600 ? .wait : .stop
    }

    /// How long until the next look at the buttons: every frame for the first second, then rarely.
    public static func releaseInterval(waited: TimeInterval) -> TimeInterval {
        waited < 1 ? 1.0 / 60 : 0.25
    }

    /// False when the page already got a release for this press.
    public mutating func mouseUp(at time: TimeInterval) -> Bool {
        let forward = state != .released
        if case .down(let point) = state, point.clicks == 2 { state = .doubleClicked(point, at: time) } else { state = .idle }
        return forward
    }

    public mutating func takeDrag(_ request: WindowDrag.Request, zoom: Double, buttonDown: Bool) -> Bool {
        guard case .down(let point) = state, buttonDown, point.matches(request, zoom: zoom) else { return false }
        state = .moving
        return true
    }

    /// Call only once a stand-in release really exists, so a real one is never dropped for nothing.
    public mutating func sentRelease() {
        if state == .moving { state = .released }
    }

    public mutating func takeDoubleClick(_ request: WindowDrag.Request, zoom: Double, at time: TimeInterval) -> Bool {
        guard case .doubleClicked(let point, let clicked) = state, time - clicked < 1, point.matches(request, zoom: zoom) else { return false }
        state = .idle
        return true
    }
}

/// System Settings → Desktop & Dock → "Double-click a window's title bar to".
public enum TitleBarDoubleClick {
    case zoom, minimize, nothing

    /// `setting` is AppleActionOnDoubleClick. It is missing until the user changes it, and Fill has
    /// no public call, so both zoom.
    public init(setting: String?) {
        switch setting {
        case "Minimize": self = .minimize
        case "None": self = .nothing
        default: self = .zoom
        }
    }
}
