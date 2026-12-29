import Foundation

/// One JavaScript dialog's answer, given exactly once. WebKit raises an exception when it lets go of
/// a completion handler nobody called, so a dialog that goes away without a tap answers as cancelled.
@MainActor
public final class ScriptDialog {
    private var onCancel: (@MainActor () -> Void)?
    private var isPresenting = false
    private var afterPresenting: (@MainActor () -> Void)?

    public init(onCancel: @escaping @MainActor () -> Void) {
        self.onCancel = onCancel
    }

    public func answer(_ reply: () -> Void) {
        guard onCancel != nil else { return }
        onCancel = nil
        reply()
    }

    public func cancel() {
        let current = onCancel
        onCancel = nil
        current?()
    }

    /// The dialog's alert starts to animate in.
    public func willPresent() {
        isPresenting = true
    }

    /// The dialog's alert is fully on screen: what waited for that runs now.
    public func didPresent() {
        isPresenting = false
        let action = afterPresenting
        afterPresenting = nil
        action?()
    }

    /// Runs `action` now, or after the alert has animated in: UIKit can ignore a dismissal before that.
    public func whenPresented(_ action: @escaping @MainActor () -> Void) {
        if isPresenting { afterPresenting = action } else { action() }
    }

    deinit {
        guard let current = onCancel else { return }
        if Thread.isMainThread {
            MainActor.assumeIsolated { current() }
        } else {
            Task { @MainActor in current() }
        }
    }
}
