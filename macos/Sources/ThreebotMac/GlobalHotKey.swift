import AppKit
import Carbon

/// The four bytes `TBQC` that mark this app's hot key events.
private let hotKeySignature: OSType = 0x5442_5143

/// One system-wide shortcut through Carbon's `RegisterEventHotKey`. macOS delivers only the
/// registered combination to the app, so it needs no Accessibility access, no input monitoring and
/// no entitlement. Registration fails when another app holds the combination or macOS refuses it
/// (macOS 15 refuses Option or Option-Shift alone); `register` then returns false, and the shortcut
/// registered before stays.
@MainActor
final class GlobalHotKey {
    /// The Carbon handles, in a plain object whose own deinit releases them when this one goes
    /// away: a main actor deinit cannot touch them, and this needs nothing past Swift 5.9.
    private final class Handles {
        var hotKey: EventHotKeyRef?
        var handler: EventHandlerRef?

        func release() {
            if let hotKey { UnregisterEventHotKey(hotKey) }
            hotKey = nil
            if let handler { RemoveEventHandler(handler) }
            handler = nil
        }

        deinit { release() }
    }

    private let handles = Handles()
    var onPress: (@MainActor () -> Void)?

    func register(keyCode: UInt32, modifiers: UInt32) -> Bool {
        guard installHandler() else { return false }
        var ref: EventHotKeyRef?
        let status = RegisterEventHotKey(keyCode, modifiers, EventHotKeyID(signature: hotKeySignature, id: 1),
                                         GetApplicationEventTarget(), 0, &ref)
        guard status == noErr, let ref else { return false }
        // Only now: between the two there is always one that works.
        if let before = handles.hotKey { UnregisterEventHotKey(before) }
        handles.hotKey = ref
        return true
    }

    /// Releases the shortcut and the event handler; `register` installs the handler again.
    func unregister() { handles.release() }

    private func fire() { onPress?() }

    private func installHandler() -> Bool {
        if handles.handler != nil { return true }
        var pressed = EventTypeSpec(eventClass: OSType(kEventClassKeyboard), eventKind: UInt32(kEventHotKeyPressed))
        // Unretained: unregister, or the handles going away with this object, removes the handler first.
        let context = Unmanaged.passUnretained(self).toOpaque()
        let status = InstallEventHandler(GetApplicationEventTarget(), { _, event, context in
            guard let event, let context else { return OSStatus(eventNotHandledErr) }
            var id = EventHotKeyID()
            let read = GetEventParameter(event, EventParamName(kEventParamDirectObject), EventParamType(typeEventHotKeyID),
                                         nil, MemoryLayout<EventHotKeyID>.size, nil, &id)
            guard read == noErr, id.signature == hotKeySignature else { return OSStatus(eventNotHandledErr) }
            let owner = Unmanaged<GlobalHotKey>.fromOpaque(context).takeUnretainedValue()
            // The application event target dispatches on the main thread.
            MainActor.assumeIsolated { owner.fire() }
            return noErr
        }, 1, &pressed, context, &handles.handler)
        return status == noErr
    }
}
