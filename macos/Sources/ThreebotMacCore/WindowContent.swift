import AppKit

public enum WindowContent {
    /// Shows one view in a window. The window keeps its own content view and this one follows its
    /// size, so a swapped-in view can't hold the window at one size once the loading screen's
    /// constraints turn on Auto Layout.
    @MainActor
    public static func show(_ view: NSView, in window: NSWindow) {
        guard let content = window.contentView else { return }
        for shown in content.subviews where shown !== view { shown.removeFromSuperview() }
        view.frame = content.bounds
        view.autoresizingMask = [.width, .height]
        if view.superview !== content { content.addSubview(view) }
    }
}
