import AVFoundation
import PhotosUI
import ThreebotCore
import UIKit
import UniformTypeIdentifiers
import WebKit

/// Opens Apple's native pickers directly when the trusted gateway main frame asks for attachments,
/// skipping WebKit's extra Photo Library / Camera / Files action sheet:
/// - `photos`: `PHPickerViewController` (Photos + Videos, capped multi-select)
/// - `files`: `UIDocumentPickerViewController` (iOS Files app, capped multi-select)
/// - `camera`: `UIImagePickerController` (iOS Camera with Photo + Video modes)
@MainActor
final class PhotoPickerBridge: NSObject,
                               PHPickerViewControllerDelegate,
                               UIDocumentPickerDelegate,
                               UIImagePickerControllerDelegate,
                               UINavigationControllerDelegate,
                               UIAdaptivePresentationControllerDelegate {
    static let photoHandlerName = "threebotPhotoPicker"
    static let attachmentHandlerName = "threebotAttachmentPicker"

    /// Per-file and aggregate raw-byte ceilings. The total matches the 25 MB per-message attachment
    /// cap in `server/rooms.mts` and keeps base64 IPC (Swift, WebKit and JS copies) small on older iPhones.
    private nonisolated static let maxFileBytes = 25 * 1024 * 1024
    private nonisolated static let maxTotalBytes = 25 * 1024 * 1024
    private nonisolated static let maxSelectionCount = 10
    private nonisolated static let maxCameraVideoSeconds: TimeInterval = 60
    /// A picked item that has not loaded by then (a stalled iCloud photo, video or file) is cancelled
    /// and reported as failed, so one item can never hold the picker busy.
    private nonisolated static let itemLoadTimeout: TimeInterval = 30

    private struct EncodedAttachment: Sendable {
        let name: String
        let type: String
        let data: String
        let rawBytes: Int

        var dictionary: [String: String] {
            ["name": name, "type": type, "data": data]
        }
    }

    private enum SkipReason: String, Sendable {
        case tooLarge = "too_large"
        case budget = "budget"
        case loadFailed = "load_failed"
    }

    private struct LoadBatchResult: Sendable {
        let files: [EncodedAttachment]
        let skippedByReason: [SkipReason: Int]

        init(files: [EncodedAttachment], skippedByReason: [SkipReason: Int] = [:]) {
            self.files = files
            self.skippedByReason = skippedByReason.filter { $0.value > 0 }
        }

        init(files: [EncodedAttachment], skipped: Int, reason: SkipReason?) {
            self.files = files
            if skipped > 0, let reason {
                self.skippedByReason = [reason: skipped]
            } else {
                self.skippedByReason = [:]
            }
        }

        var skipped: Int {
            skippedByReason.values.reduce(0, +)
        }

        var singleReason: SkipReason? {
            skippedByReason.count == 1 ? skippedByReason.keys.first : nil
        }

        func payload(structured: Bool) -> Any {
            let dicts = files.map(\.dictionary)
            guard structured else { return dicts }
            let totalSkipped = skipped
            var out: [String: Any] = ["files": dicts, "skipped": totalSkipped]
            if totalSkipped > 0 {
                if let reason = singleReason {
                    out["reason"] = reason.rawValue
                }
                var counts: [String: Int] = [:]
                for (reason, count) in skippedByReason where count > 0 {
                    counts[reason.rawValue] = count
                }
                out["skippedByReason"] = counts
            }
            return out
        }
    }

    private enum EncodeAttempt: Sendable {
        case ok(EncodedAttachment)
        case tooLarge
        case failed
    }

    /// Thread-safe one-shot reply guard so a JS promise can never resolve twice or hang on teardown.
    private final class OnceReply {
        private let lock = NSLock()
        private var handler: (@MainActor @Sendable (Any?, String?) -> Void)?
        let structured: Bool

        init(structured: Bool, handler: @escaping @MainActor @Sendable (Any?, String?) -> Void) {
            self.structured = structured
            self.handler = handler
        }

        @MainActor
        func resolve(payload: Any?, error: String?) {
            lock.lock()
            let current = handler
            handler = nil
            lock.unlock()
            current?(payload, error)
        }

        @MainActor
        func resolve(_ batch: LoadBatchResult) {
            resolve(payload: batch.payload(structured: structured), error: nil)
        }

        deinit {
            lock.lock()
            let current = handler
            handler = nil
            lock.unlock()
            guard let current else { return }
            let structured = self.structured
            if Thread.isMainThread {
                MainActor.assumeIsolated {
                    current(structured ? ["files": [], "skipped": 0] : [], nil)
                }
            } else {
                Task { @MainActor in
                    current(structured ? ["files": [], "skipped": 0] : [], nil)
                }
            }
        }
    }

    /// One deadline-bound load: the first of completion, timeout or task cancellation resolves the
    /// continuation exactly once, and a timeout or cancellation also cancels the underlying work
    /// (the item provider's `Progress` or the file coordinator).
    private final class OneShotLoad: @unchecked Sendable {
        private let lock = NSLock()
        private var continuation: CheckedContinuation<EncodeAttempt, Never>?
        private var cancelWork: (@Sendable () -> Void)?
        private var resolved = false
        private var abandoned = false

        /// Returns false (and resolves `.failed` at once) when the load was cancelled before it began.
        func begin(_ continuation: CheckedContinuation<EncodeAttempt, Never>) -> Bool {
            lock.lock()
            guard !resolved else {
                lock.unlock()
                continuation.resume(returning: .failed)
                return false
            }
            self.continuation = continuation
            lock.unlock()
            return true
        }

        func onAbandon(_ cancel: @escaping @Sendable () -> Void) {
            lock.lock()
            if abandoned {
                lock.unlock()
                cancel()
                return
            }
            if !resolved { cancelWork = cancel }
            lock.unlock()
        }

        func complete(_ result: EncodeAttempt) {
            resolve(result, abandon: false)
        }

        func abandon() {
            resolve(.failed, abandon: true)
        }

        var isAbandoned: Bool {
            lock.lock()
            defer { lock.unlock() }
            return abandoned
        }

        private func resolve(_ result: EncodeAttempt, abandon: Bool) {
            lock.lock()
            guard !resolved else {
                lock.unlock()
                return
            }
            resolved = true
            abandoned = abandon
            let pending = continuation
            let cancel = abandon ? cancelWork : nil
            continuation = nil
            cancelWork = nil
            lock.unlock()
            cancel?()
            pending?.resume(returning: result)
        }
    }

    /// Carries a thread-safe Foundation object (`Progress`, `NSFileCoordinator`) into a cancel handler.
    private struct UncheckedSendable<Value>: @unchecked Sendable {
        let value: Value
    }

    @MainActor
    private final class ActiveRequest {
        let id = UUID()
        let pickerId: ObjectIdentifier
        weak var picker: UIViewController?
        let reply: OnceReply
        var finishing = false
        var cancelled = false
        var loadTask: Task<Void, Never>?

        init(pickerId: ObjectIdentifier, picker: UIViewController, reply: OnceReply) {
            self.pickerId = pickerId
            self.picker = picker
            self.reply = reply
        }
    }

    private weak var controller: WebController?
    private var activeRequest: ActiveRequest?

    init(controller: WebController) {
        self.controller = controller
    }

    /// Ends any open request when the page goes away (navigation, web content process exit or
    /// teardown): cancels in-flight loads, dismisses a picker still on screen, and answers the
    /// pending reply with an empty result so the request can never strand the bridge as busy.
    func cancelActiveRequest() {
        guard let request = activeRequest else { return }
        activeRequest = nil
        request.cancelled = true
        request.finishing = true
        request.loadTask?.cancel()
        request.loadTask = nil
        if let picker = request.picker, picker.presentingViewController != nil, !picker.isBeingDismissed {
            picker.dismiss(animated: false)
        }
        request.reply.resolve(LoadBatchResult(files: []))
    }

    func handle(message: WKScriptMessage, replyHandler: @escaping @MainActor @Sendable (Any?, String?) -> Void) {
        let structured = message.name == Self.attachmentHandlerName
        guard let controller,
              controller.allowsNativePhotoPicker(for: message.frameInfo, in: message.webView),
              let presenter = controller.topPresenter,
              presenter.viewIfLoaded?.window != nil else {
            replyHandler(nil, "picker_unavailable")
            return
        }

        // Reject overlapping requests while a picker is presented, dismissing, or encoding
        // results so a second request cannot bypass busy state or reply out of order.
        if let existing = activeRequest,
           existing.finishing
            || existing.picker?.presentingViewController != nil
            || existing.picker?.isBeingDismissed == true {
            replyHandler(nil, "picker_busy")
            return
        }
        // UIKit drops a presentation (without calling its completion) while the presenter is
        // mid-transition or already presenting, which would strand the JS promise.
        guard presenter.presentedViewController == nil,
              !presenter.isBeingDismissed,
              !presenter.isBeingPresented else {
            replyHandler(nil, "picker_busy")
            return
        }
        // Resolve any stale request whose picker was torn down unexpectedly without a callback.
        if let stale = activeRequest {
            activeRequest = nil
            stale.loadTask?.cancel()
            stale.reply.resolve(LoadBatchResult(files: []))
        }

        let body = message.body as? [String: Any]
        let kind = (body?["kind"] as? String)?.lowercased() ?? "photos"
        let allowMultiple = (body?["multiple"] as? Bool) ?? true

        let picker: UIViewController
        switch kind {
        case "files":
            // Open in place (no up-front copy into the sandbox) so oversized files are rejected from
            // their metadata before any bytes are read. The originals are never moved or deleted.
            let docPicker = UIDocumentPickerViewController(forOpeningContentTypes: [.item], asCopy: false)
            docPicker.allowsMultipleSelection = allowMultiple
            docPicker.delegate = self
            docPicker.modalPresentationStyle = .automatic
            docPicker.presentationController?.delegate = self
            picker = docPicker

        case "camera":
            guard UIImagePickerController.isSourceTypeAvailable(.camera) else {
                replyHandler(nil, "camera_unavailable")
                return
            }
            // A denied or restricted camera would open a black capture screen: say so instead.
            // `.notDetermined` falls through so the picker shows the system prompt.
            switch AVCaptureDevice.authorizationStatus(for: .video) {
            case .denied, .restricted:
                replyHandler(nil, "camera_denied")
                return
            default:
                break
            }
            let camPicker = UIImagePickerController()
            camPicker.sourceType = .camera
            let available = Set(UIImagePickerController.availableMediaTypes(for: .camera) ?? [])
            let wanted = [UTType.image.identifier, UTType.movie.identifier].filter { available.contains($0) }
            camPicker.mediaTypes = wanted.isEmpty ? [UTType.image.identifier] : wanted
            camPicker.videoQuality = .typeMedium
            camPicker.videoMaximumDuration = Self.maxCameraVideoSeconds
            camPicker.delegate = self
            camPicker.modalPresentationStyle = .fullScreen
            camPicker.presentationController?.delegate = self
            picker = camPicker

        default:
            var configuration = PHPickerConfiguration()
            configuration.filter = .any(of: [.images, .videos])
            configuration.selectionLimit = allowMultiple ? Self.maxSelectionCount : 1
            configuration.preferredAssetRepresentationMode = .compatible
            let photoPicker = PHPickerViewController(configuration: configuration)
            photoPicker.delegate = self
            photoPicker.modalPresentationStyle = .automatic
            photoPicker.presentationController?.delegate = self
            picker = photoPicker
        }

        let request = ActiveRequest(
            pickerId: ObjectIdentifier(picker),
            picker: picker,
            reply: OnceReply(structured: structured, handler: replyHandler)
        )
        activeRequest = request

        presenter.present(picker, animated: true) { [weak self, weak picker] in
            guard let self, let picker else { return }
            if picker.presentingViewController == nil {
                if let failed = self.beginFinishing(for: picker) {
                    self.finish(failed, payload: nil, error: "picker_present_failed")
                }
            }
        }
    }

    // MARK: Swipe-down dismissal

    func presentationControllerDidDismiss(_ presentationController: UIPresentationController) {
        guard let request = beginFinishing(for: presentationController.presentedViewController) else { return }
        finish(request, batch: LoadBatchResult(files: []))
    }

    // MARK: PHPickerViewControllerDelegate

    func picker(_ picker: PHPickerViewController, didFinishPicking results: [PHPickerResult]) {
        guard let request = beginFinishing(for: picker) else {
            picker.dismiss(animated: true)
            return
        }
        let providers = results.map(\.itemProvider)
        dismiss(picker) { [weak self] in
            guard let self else { return }
            guard !providers.isEmpty else {
                self.finish(request, batch: LoadBatchResult(files: []))
                return
            }
            guard !request.cancelled else { return }
            request.loadTask = Task { @MainActor in
                let batch = await Self.loadProvidersSequentially(providers: providers)
                self.finish(request, batch: batch)
            }
        }
    }

    // MARK: UIDocumentPickerDelegate

    func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) {
        // Opened in place (`asCopy: false`): these URLs are the person's own files, never delete them.
        guard let request = beginFinishing(for: controller) else { return }
        guard !urls.isEmpty else {
            finish(request, batch: LoadBatchResult(files: []))
            return
        }

        request.loadTask = Task { @MainActor in
            let batch = await Self.loadPickedFilesSequentially(urls: urls)
            self.finish(request, batch: batch)
        }
    }

    func documentPickerWasCancelled(_ controller: UIDocumentPickerViewController) {
        guard let request = beginFinishing(for: controller) else { return }
        finish(request, batch: LoadBatchResult(files: []))
    }

    // MARK: UIImagePickerControllerDelegate

    func imagePickerController(_ picker: UIImagePickerController,
                               didFinishPickingMediaWithInfo info: [UIImagePickerController.InfoKey: Any]) {
        guard let request = beginFinishing(for: picker) else {
            picker.dismiss(animated: true)
            if let mediaURL = info[.mediaURL] as? URL {
                try? FileManager.default.removeItem(at: mediaURL)
            }
            return
        }
        let mediaURL = info[.mediaURL] as? URL
        let image = info[.originalImage] as? UIImage

        dismiss(picker) { [weak self] in
            guard let self else {
                if let mediaURL { try? FileManager.default.removeItem(at: mediaURL) }
                return
            }
            if request.cancelled {
                if let mediaURL { try? FileManager.default.removeItem(at: mediaURL) }
                return
            }
            if let mediaURL {
                request.loadTask = Task { @MainActor in
                    let batch = await Self.loadCameraMovie(at: mediaURL)
                    self.finish(request, batch: batch)
                }
                return
            }
            if let image {
                request.loadTask = Task { @MainActor in
                    let batch = await Self.encodeCapturedPhoto(image)
                    self.finish(request, batch: batch)
                }
                return
            }
            self.finish(request, batch: LoadBatchResult(files: [], skipped: 1, reason: .loadFailed))
        }
    }

    func imagePickerControllerDidCancel(_ picker: UIImagePickerController) {
        guard let request = beginFinishing(for: picker) else {
            picker.dismiss(animated: true)
            return
        }
        dismiss(picker) { [weak self] in
            self?.finish(request, batch: LoadBatchResult(files: []))
        }
    }

    // MARK: Picker-bound reply helper

    private func beginFinishing(for picker: UIViewController) -> ActiveRequest? {
        guard let current = activeRequest,
              current.pickerId == ObjectIdentifier(picker),
              !current.finishing else {
            return nil
        }
        current.finishing = true
        return current
    }

    private func dismiss(_ picker: UIViewController, completion: @escaping @MainActor () -> Void) {
        if picker.presentingViewController != nil {
            picker.dismiss(animated: true) {
                Task { @MainActor in completion() }
            }
        } else {
            completion()
        }
    }

    private func finish(_ request: ActiveRequest, batch: LoadBatchResult) {
        if activeRequest?.id == request.id {
            activeRequest = nil
        }
        request.loadTask = nil
        request.reply.resolve(batch)
    }

    private func finish(_ request: ActiveRequest, payload: Any?, error: String?) {
        if activeRequest?.id == request.id {
            activeRequest = nil
        }
        request.loadTask = nil
        request.reply.resolve(payload: payload, error: error)
    }

    // MARK: Bounded sequential loading

    /// Runs one load against `itemLoadTimeout` and task cancellation; `start` kicks off the work
    /// and reports through `load.complete`, and registers how to cancel it with `load.onAbandon`.
    private nonisolated static func withItemDeadline(_ start: (OneShotLoad) -> Void) async -> EncodeAttempt {
        let load = OneShotLoad()
        return await withTaskCancellationHandler {
            await withCheckedContinuation { continuation in
                guard load.begin(continuation) else { return }
                start(load)
                DispatchQueue.global(qos: .utility).asyncAfter(deadline: .now() + itemLoadTimeout) {
                    load.abandon()
                }
            }
        } onCancel: {
            load.abandon()
        }
    }

    private nonisolated static func loadCameraMovie(at mediaURL: URL) async -> LoadBatchResult {
        await withTaskGroup(of: LoadBatchResult.self) { group in
            group.addTask(priority: .userInitiated) {
                defer { try? FileManager.default.removeItem(at: mediaURL) }
                guard !Task.isCancelled else {
                    return LoadBatchResult(files: [], skipped: 1, reason: .loadFailed)
                }
                switch encodeFile(at: mediaURL, fallbackBase: "video", fallbackType: .quickTimeMovie, remainingBudget: maxTotalBytes, isAbandoned: { Task.isCancelled }) {
                case .ok(let item):
                    return LoadBatchResult(files: [item], skipped: 0, reason: nil)
                case .tooLarge:
                    return LoadBatchResult(files: [], skipped: 1, reason: .tooLarge)
                case .failed:
                    return LoadBatchResult(files: [], skipped: 1, reason: .loadFailed)
                }
            }
            return await group.next() ?? LoadBatchResult(files: [], skipped: 1, reason: .loadFailed)
        }
    }

    private nonisolated static func encodeCapturedPhoto(_ image: UIImage) async -> LoadBatchResult {
        await withTaskGroup(of: LoadBatchResult.self) { group in
            group.addTask(priority: .userInitiated) {
                guard !Task.isCancelled else {
                    return LoadBatchResult(files: [], skipped: 1, reason: .loadFailed)
                }
                guard let jpeg = image.jpegData(compressionQuality: 0.88), !jpeg.isEmpty else {
                    return LoadBatchResult(files: [], skipped: 1, reason: .loadFailed)
                }
                guard !Task.isCancelled else {
                    return LoadBatchResult(files: [], skipped: 1, reason: .loadFailed)
                }
                guard jpeg.count <= maxFileBytes else {
                    return LoadBatchResult(files: [], skipped: 1, reason: .tooLarge)
                }
                let stamp = Int(Date().timeIntervalSince1970)
                let item = EncodedAttachment(
                    name: "photo-\(stamp).jpg",
                    type: "image/jpeg",
                    data: jpeg.base64EncodedString(),
                    rawBytes: jpeg.count
                )
                return LoadBatchResult(files: [item], skipped: 0, reason: nil)
            }
            return await group.next() ?? LoadBatchResult(files: [], skipped: 1, reason: .loadFailed)
        }
    }

    private nonisolated static func loadPickedFilesSequentially(urls: [URL]) async -> LoadBatchResult {
        var loaded: [EncodedAttachment] = []
        var usedBytes = 0
        var skippedByReason: [SkipReason: Int] = [:]

        for (index, url) in urls.enumerated() {
            if Task.isCancelled { break }
            if index >= maxSelectionCount || loaded.count >= maxSelectionCount || usedBytes >= maxTotalBytes {
                skippedByReason[.budget, default: 0] += 1
                continue
            }
            let remaining = maxTotalBytes - usedBytes
            switch await loadOpenedFile(at: url, fallbackBase: "file-\(index + 1)", remainingBudget: remaining) {
            case .ok(let item):
                loaded.append(item)
                usedBytes += item.rawBytes
            case .tooLarge:
                let reason: SkipReason = remaining < maxFileBytes ? .budget : .tooLarge
                skippedByReason[reason, default: 0] += 1
            case .failed:
                skippedByReason[.loadFailed, default: 0] += 1
            }
        }
        return LoadBatchResult(files: loaded, skippedByReason: skippedByReason)
    }

    /// Reads one file opened in place from the Files picker: inside its security scope, rejects it
    /// from metadata when it is too large, then reads it under file coordination (which also brings
    /// down an iCloud file that is not on the device yet), bounded by `itemLoadTimeout`.
    private nonisolated static func loadOpenedFile(at url: URL, fallbackBase: String, remainingBudget: Int) async -> EncodeAttempt {
        let ceiling = min(maxFileBytes, remainingBudget)
        guard ceiling > 0 else { return .tooLarge }
        return await withItemDeadline { load in
            let coordinator = UncheckedSendable(value: NSFileCoordinator(filePresenter: nil))
            load.onAbandon { coordinator.value.cancel() }
            DispatchQueue.global(qos: .userInitiated).async {
                guard !load.isAbandoned else { return }
                let accessed = url.startAccessingSecurityScopedResource()
                defer { if accessed { url.stopAccessingSecurityScopedResource() } }
                guard !load.isAbandoned else { return }
                if let values = try? url.resourceValues(forKeys: [.isSymbolicLinkKey, .isDirectoryKey, .isPackageKey, .fileSizeKey]) {
                    if values.isSymbolicLink == true || values.isDirectory == true || values.isPackage == true {
                        load.complete(.failed)
                        return
                    }
                    if let size = values.fileSize, size > ceiling {
                        load.complete(.tooLarge)
                        return
                    }
                }
                guard !load.isAbandoned else { return }
                var result: EncodeAttempt = .failed
                var coordinationError: NSError?
                coordinator.value.coordinate(readingItemAt: url, options: .withoutChanges, error: &coordinationError) { readURL in
                    guard !load.isAbandoned else { return }
                    result = encodeFile(at: readURL, fallbackBase: fallbackBase, fallbackType: .data, remainingBudget: ceiling, isAbandoned: { load.isAbandoned })
                }
                load.complete(coordinationError == nil && !load.isAbandoned ? result : .failed)
            }
        }
    }

    /// Reads at most `ceiling` bytes from a local regular file without following symlinks, stopping
    /// immediately if the file exceeds `ceiling`, is non-regular, or `isAbandoned()` turns true.
    private nonisolated static func readBoundedData(
        at url: URL,
        ceiling: Int,
        isAbandoned: () -> Bool
    ) -> BoundedFileRead {
        BoundedFileReader.read(at: url, ceiling: ceiling, isAbandoned: isAbandoned)
    }

    private nonisolated static func encodeFile(
        at url: URL,
        fallbackBase: String,
        fallbackType: UTType,
        remainingBudget: Int,
        isAbandoned: () -> Bool
    ) -> EncodeAttempt {
        let ceiling = min(maxFileBytes, remainingBudget)
        guard ceiling > 0 else { return .tooLarge }
        let data: Data
        switch readBoundedData(at: url, ceiling: ceiling, isAbandoned: isAbandoned) {
        case .ok(let bytes): data = bytes
        case .tooLarge: return .tooLarge
        case .failed: return .failed
        }
        guard !isAbandoned() else { return .failed }
        let resolvedType = UTType(filenameExtension: url.pathExtension) ?? fallbackType
        let mime = resolvedType.preferredMIMEType ?? "application/octet-stream"
        let rawName = url.lastPathComponent.trimmingCharacters(in: .whitespacesAndNewlines)
        let name: String
        if !rawName.isEmpty {
            name = rawName
        } else if let ext = resolvedType.preferredFilenameExtension {
            name = "\(fallbackBase).\(ext)"
        } else {
            name = fallbackBase
        }
        return .ok(EncodedAttachment(
            name: name,
            type: mime,
            data: data.base64EncodedString(),
            rawBytes: data.count
        ))
    }

    private nonisolated static func loadProvidersSequentially(providers: [NSItemProvider]) async -> LoadBatchResult {
        var loaded: [EncodedAttachment] = []
        var usedBytes = 0
        var skippedByReason: [SkipReason: Int] = [:]

        for (index, provider) in providers.enumerated() {
            if Task.isCancelled { break }
            if index >= maxSelectionCount || loaded.count >= maxSelectionCount || usedBytes >= maxTotalBytes {
                skippedByReason[.budget, default: 0] += 1
                continue
            }
            let remaining = maxTotalBytes - usedBytes
            switch await loadOneProvider(provider: provider, index: index, remainingBudget: remaining) {
            case .ok(let item):
                loaded.append(item)
                usedBytes += item.rawBytes
            case .tooLarge:
                let reason: SkipReason = remaining < maxFileBytes ? .budget : .tooLarge
                skippedByReason[reason, default: 0] += 1
            case .failed:
                skippedByReason[.loadFailed, default: 0] += 1
            }
        }
        return LoadBatchResult(files: loaded, skippedByReason: skippedByReason)
    }

    private nonisolated static func loadOneProvider(provider: NSItemProvider, index: Int, remainingBudget: Int) async -> EncodeAttempt {
        let ceiling = min(maxFileBytes, remainingBudget)
        guard ceiling > 0 else { return .tooLarge }
        guard let type = preferredUTType(for: provider) else { return .failed }
        let suggestedName = provider.suggestedName?.trimmingCharacters(in: .whitespacesAndNewlines)
        return await withItemDeadline { load in
            let progress = provider.loadFileRepresentation(forTypeIdentifier: type.identifier) { url, _ in
                guard !load.isAbandoned, let url else {
                    load.complete(.failed)
                    return
                }
                // The file only exists until this handler returns: read it now.
                load.complete(encodeProviderFile(at: url, type: type, suggestedName: suggestedName, index: index, ceiling: ceiling, isAbandoned: { load.isAbandoned }))
            }
            let handle = UncheckedSendable(value: progress)
            load.onAbandon { handle.value.cancel() }
        }
    }

    private nonisolated static func encodeProviderFile(
        at url: URL,
        type: UTType,
        suggestedName: String?,
        index: Int,
        ceiling: Int,
        isAbandoned: () -> Bool
    ) -> EncodeAttempt {
        let data: Data
        switch readBoundedData(at: url, ceiling: ceiling, isAbandoned: isAbandoned) {
        case .ok(let bytes): data = bytes
        case .tooLarge: return .tooLarge
        case .failed: return .failed
        }
        guard !isAbandoned() else { return .failed }
        let resolvedType = UTType(filenameExtension: url.pathExtension) ?? type
        let mime = resolvedType.preferredMIMEType ?? (resolvedType.conforms(to: .movie) ? "video/mp4" : "image/jpeg")
        let ext = resolvedType.preferredFilenameExtension ?? (resolvedType.conforms(to: .movie) ? "mp4" : "jpg")
        let baseName = suggestedName.flatMap { $0.isEmpty ? nil : $0 }
            ?? (resolvedType.conforms(to: .movie) ? "video-\(index + 1)" : "photo-\(index + 1)")
        let stem = (baseName as NSString).deletingPathExtension
        let rawExt = (baseName as NSString).pathExtension.lowercased()
        let filename: String
        if rawExt.isEmpty || (rawExt != ext.lowercased() && (rawExt == "heic" || rawExt == "heif")) {
            filename = "\(stem.isEmpty ? baseName : stem).\(ext)"
        } else {
            filename = baseName
        }
        return .ok(EncodedAttachment(
            name: filename,
            type: mime,
            data: data.base64EncodedString(),
            rawBytes: data.count
        ))
    }

    private nonisolated static func preferredUTType(for provider: NSItemProvider) -> UTType? {
        if provider.hasItemConformingToTypeIdentifier(UTType.movie.identifier) {
            if provider.hasItemConformingToTypeIdentifier(UTType.mpeg4Movie.identifier) { return .mpeg4Movie }
            if provider.hasItemConformingToTypeIdentifier(UTType.quickTimeMovie.identifier) { return .quickTimeMovie }
            return .movie
        }
        if provider.hasItemConformingToTypeIdentifier(UTType.png.identifier) { return .png }
        if provider.hasItemConformingToTypeIdentifier(UTType.jpeg.identifier) { return .jpeg }
        if provider.hasItemConformingToTypeIdentifier(UTType.gif.identifier) { return .gif }
        if provider.hasItemConformingToTypeIdentifier(UTType.webP.identifier) { return .webP }
        if provider.hasItemConformingToTypeIdentifier(UTType.image.identifier) { return .image }
        return nil
    }
}

/// Weak proxy so `WKUserContentController` does not create a retain cycle with `WebController`.
@MainActor
final class WeakScriptMessageReplyProxy: NSObject, WKScriptMessageHandlerWithReply {
    private weak var bridge: PhotoPickerBridge?

    init(bridge: PhotoPickerBridge) {
        self.bridge = bridge
    }

    func userContentController(_ userContentController: WKUserContentController,
                               didReceive message: WKScriptMessage,
                               replyHandler: @escaping @MainActor @Sendable (Any?, String?) -> Void) {
        guard let bridge else {
            replyHandler(nil, "picker_unavailable")
            return
        }
        bridge.handle(message: message, replyHandler: replyHandler)
    }
}
