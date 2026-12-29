import Foundation

/// Which page notice owns each macOS request while avatars load.
///
/// A tagged notice reuses one request identifier, so a newer notice with the same tag replaces the
/// one macOS shows. The newer one may wait up to two seconds for its avatar, and in that gap the
/// earlier notice is still on screen: it stays the identifier's owner, so the page can still close
/// it and a click still reaches it. The newer notice is `pending` until it is handed to macOS, when it
/// becomes the owner and the earlier one is dropped (macOS replaces it). A third notice with the same
/// tag supersedes a pending one, whose avatar load is then cancelled. When the page that posted a
/// pending notice goes away, the notice is dropped. Generations tell an old load from a new one for
/// the same page id.
public struct NotificationTracker: Sendable {
    /// One notice's place in line: its page id and the generation it was shown with.
    public struct Ticket: Equatable, Hashable, Sendable {
        public let id: String
        public let generation: UInt64
    }

    public struct Shown: Equatable, Sendable {
        public let ticket: Ticket
        /// Page ids whose avatar loads to cancel: notices this one superseded before macOS had them.
        public let cancelled: [String]
    }

    public struct Closed: Equatable, Sendable {
        /// A page id whose avatar load to cancel.
        public var cancelled: String?
        /// The macOS request identifier to remove from pending and delivered notices.
        public var remove: String?
        /// Other page ids dropped from tracking alongside this close (e.g. an earlier owner whose
        /// pending replacement was closed), so WebKit's `shown` map stays in sync.
        public var dropped: [String]
        public static let none = Closed(cancelled: nil, remove: nil, dropped: [])
    }

    public struct BeginAdd: Equatable, Sendable {
        /// An earlier owner replaced by this ticket when it promotes to active, if any.
        public let replacedOwner: String?
    }

    private struct Slot {
        var owner: Ticket?
        var pending: Ticket?
        var isEmpty: Bool { owner == nil && pending == nil }
    }

    private var slots: [String: Slot] = [:]
    private var identifiers: [String: String] = [:]
    private var lastGeneration: UInt64 = 0

    public init() {}

    /// A page notice arrived for `identifier`. It is pending until `beginAdd`.
    public mutating func show(id: String, identifier: String) -> Shown {
        var cancelled: [String] = []
        if let previous = identifiers[id], previous != identifier, let load = close(id: id).cancelled {
            cancelled.append(load)
        }
        lastGeneration += 1
        let ticket = Ticket(id: id, generation: lastGeneration)
        var slot = slots[identifier] ?? Slot()
        if let pending = slot.pending, pending.id != id {
            if slot.owner?.id != pending.id { identifiers[pending.id] = nil }
            cancelled.append(pending.id)
        }
        slot.pending = ticket
        slots[identifier] = slot
        identifiers[id] = identifier
        return Shown(ticket: ticket, cancelled: cancelled)
    }

    /// Promotes a pending notice to owner if it was not closed, superseded or reset. Returns non-nil
    /// when it may go to macOS now, along with any earlier owner id it replaced.
    public mutating func beginAdd(_ ticket: Ticket) -> BeginAdd? {
        guard let identifier = identifiers[ticket.id], var slot = slots[identifier], slot.pending == ticket else { return nil }
        var replaced: String?
        if let owner = slot.owner, owner.id != ticket.id {
            identifiers[owner.id] = nil
            replaced = owner.id
        }
        slot.owner = ticket
        slot.pending = nil
        slots[identifier] = slot
        return BeginAdd(replacedOwner: replaced)
    }

    /// Whether `ticket` still owns its identifier: handed to macOS and not closed, clicked or replaced.
    public func isOwner(_ ticket: Ticket) -> Bool {
        guard let identifier = identifiers[ticket.id] else { return false }
        return slots[identifier]?.owner == ticket
    }

    /// macOS answered the add for `ticket`. Returns an identifier to remove again, or nil:
    /// - Failed while still the owner: the notice it replaced is still on screen with no page id
    ///   left to close it, so it goes.
    /// - Added after the page closed it: the close's removal may have run before macOS added it.
    public mutating func finishAdd(_ ticket: Ticket, identifier: String, succeeded: Bool) -> String? {
        let slot = slots[identifier]
        if slot?.owner == ticket {
            if succeeded { return nil }
            slots[identifier]?.owner = nil
            if slots[identifier]?.pending?.id != ticket.id, identifiers[ticket.id] == identifier { identifiers[ticket.id] = nil }
            if slots[identifier]?.isEmpty == true { slots[identifier] = nil }
            return identifier
        }
        return succeeded && slot?.owner == nil ? identifier : nil
    }

    /// The page closed a notice. Closing a pending notice also drops the one it
    /// was replacing, as it would have gone at once without an avatar to wait for.
    public mutating func close(id: String) -> Closed {
        guard let identifier = identifiers.removeValue(forKey: id), var slot = slots[identifier] else { return .none }
        var result = Closed(cancelled: nil, remove: identifier, dropped: [])
        if slot.pending?.id == id {
            slot.pending = nil
            result.cancelled = id
            if let owner = slot.owner, owner.id != id {
                identifiers[owner.id] = nil
                result.dropped.append(owner.id)
            }
            slot.owner = nil
        }
        if slot.owner?.id == id { slot.owner = nil }
        slots[identifier] = slot.isEmpty ? nil : slot
        return result
    }

    /// The user clicked a shown notice. Drops it and synchronously cancels any pending same-tag
    /// replacement so it cannot promote to owner while the page decides how to handle the click.
    public mutating func clicked(id: String) -> [String] {
        guard let identifier = identifiers.removeValue(forKey: id), var slot = slots[identifier] else { return [] }
        var cancelled: [String] = []
        if slot.owner?.id == id { slot.owner = nil }
        if let pending = slot.pending {
            if pending.id != id, slot.owner?.id != pending.id { identifiers[pending.id] = nil }
            cancelled.append(pending.id)
            slot.pending = nil
        }
        slots[identifier] = slot.isEmpty ? nil : slot
        return cancelled
    }

    /// Forgets every notice (the app switched servers). Returns the page ids whose loads to cancel.
    public mutating func removeAll() -> [String] {
        let loads = slots.values.compactMap(\.pending?.id)
        slots = [:]
        identifiers = [:]
        return loads.sorted()
    }

    /// The page id macOS shows (or is adding) for `identifier`.
    public func owner(of identifier: String) -> String? { slots[identifier]?.owner?.id }

    /// The page id waiting on its avatar for `identifier`.
    public func pending(of identifier: String) -> String? { slots[identifier]?.pending?.id }

    /// Whether a page id is still known: pending or owning a request.
    public func tracks(id: String) -> Bool { identifiers[id] != nil }
}
