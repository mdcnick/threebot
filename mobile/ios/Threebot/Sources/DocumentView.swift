import SwiftUI
import ThreebotCore
import UIKit
import WebKit

/// A gateway file or page the app page opened in a new window (Open original file, Download original
/// file, T3 links), in a sheet over the app page. It shares the page's sign-in but nothing else: no
/// popups, no dialogs, and the same navigation rules. A file iOS can't show goes to the share sheet.
struct DocumentView: View {
    let request: URLRequest
    let policy: WebPolicy
    @Environment(\.dismiss) private var dismiss
    @State private var savedFile: WebController.SavedFile?
    /// The sheet only fetched a file (Download original file) and shows nothing: close it with the share sheet.
    @State private var closeAfterShare = false
    @State private var notice: String?

    var body: some View {
        NavigationStack {
            DocumentWebView(request: request, policy: policy,
                            saved: { file, showedPage in
                                closeAfterShare = !showedPage
                                savedFile = WebController.SavedFile(url: file)
                            },
                            failed: { notice = $0 })
                .ignoresSafeArea(edges: .bottom)
                .navigationTitle(request.url?.lastPathComponent ?? "Document")
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } }
                }
        }
        .sheet(item: $savedFile, onDismiss: { if closeAfterShare { dismiss() } }) { file in
            ShareSheet(file: file.url)
                .presentationDetents([.medium, .large])
                .ignoresSafeArea()
        }
        .alert(notice ?? "", isPresented: Binding(get: { notice != nil }, set: { if !$0 { notice = nil } })) {
            Button("OK", role: .cancel) {}
        }
    }
}

@MainActor
private struct DocumentWebView: UIViewRepresentable {
    let request: URLRequest
    let policy: WebPolicy
    /// A finished download, and whether the sheet had shown a page before it.
    let saved: (URL, Bool) -> Void
    let failed: (String) -> Void

    func makeCoordinator() -> Coordinator { Coordinator(policy: policy, saved: saved, failed: failed) }

    func makeUIView(context: Context) -> WKWebView {
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .default()
        configuration.preferences.javaScriptCanOpenWindowsAutomatically = false
        let view = WKWebView(frame: .zero, configuration: configuration)
        view.navigationDelegate = context.coordinator
        view.load(request)
        return view
    }

    func updateUIView(_ view: WKWebView, context: Context) {}

    static func dismantleUIView(_ view: WKWebView, coordinator: Coordinator) {
        view.stopLoading()
        view.navigationDelegate = nil
    }

    @MainActor
    final class Coordinator: NSObject, WKNavigationDelegate, WKDownloadDelegate {
        let policy: WebPolicy
        let saved: (URL, Bool) -> Void
        let failed: (String) -> Void
        private var downloads: [ObjectIdentifier: URL] = [:]
        private var showedPage = false

        init(policy: WebPolicy, saved: @escaping (URL, Bool) -> Void, failed: @escaping (String) -> Void) {
            self.policy = policy
            self.saved = saved
            self.failed = failed
        }

        func webView(_ webView: WKWebView, didReceive challenge: URLAuthenticationChallenge,
                     completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void) {
            policy.origin.answer(challenge, completion: completionHandler)
        }

        func webView(_ view: WKWebView, decidePolicyFor action: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
            guard let url = action.request.url else { decisionHandler(.cancel); return }
            let tapped = action.navigationType == .linkActivated
            let decision = policy.decide(WebNavigation(url: url, isMainFrame: action.targetFrame?.isMainFrame ?? true,
                                                       opensNewWindow: action.targetFrame == nil, userInitiated: tapped))
            switch decision {
            case .allow:
                decisionHandler(action.shouldPerformDownload ? .download : .allow)
            case .loadInMainView, .openDocument:
                // A link to another gateway page or file: show it here.
                decisionHandler(.cancel)
                view.load(action.request)
            case .openExternally:
                decisionHandler(.cancel)
                UIApplication.shared.open(url)
            case .cancel:
                decisionHandler(.cancel)
            }
        }

        func webView(_ view: WKWebView, decidePolicyFor response: WKNavigationResponse, decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void) {
            guard response.isForMainFrame, let url = response.response.url else { decisionHandler(.allow); return }
            guard policy.decideResponse(url: url, userInitiated: false) == .allow else { decisionHandler(.cancel); return }
            // A zip or other file WebKit can't show would leave the sheet blank: save it instead.
            decisionHandler(DownloadFiles.shouldDownload(response) ? .download : .allow)
        }

        func webView(_ view: WKWebView, didCommit navigation: WKNavigation!) { showedPage = true }

        func webView(_ view: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) { download.delegate = self }
        func webView(_ view: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload) { download.delegate = self }

        func download(_ download: WKDownload, decideDestinationUsing response: URLResponse, suggestedFilename: String,
                      completionHandler: @escaping (URL?) -> Void) {
            do {
                let destination = try DownloadFiles.destination(suggestedFilename: suggestedFilename)
                downloads[ObjectIdentifier(download)] = destination
                completionHandler(destination)
            } catch {
                failed("Could not save the download. \(error.localizedDescription)")
                completionHandler(nil)
            }
        }

        func downloadDidFinish(_ download: WKDownload) {
            if let file = downloads.removeValue(forKey: ObjectIdentifier(download)) { saved(file, showedPage) }
        }

        func download(_ download: WKDownload, didFailWithError error: Error, resumeData: Data?) {
            if let file = downloads.removeValue(forKey: ObjectIdentifier(download)) { DownloadFiles.discard(file) }
            if !DownloadFiles.isCancellation(error) { failed("Download failed. \(error.localizedDescription)") }
        }
    }
}

/// Where downloads go before the share sheet hands them on, shared by the app page and document sheets.
enum DownloadFiles {
    /// A main-frame response WebKit should save rather than show: an attachment, or a type it can't show.
    @MainActor
    static func shouldDownload(_ response: WKNavigationResponse) -> Bool {
        let disposition = (response.response as? HTTPURLResponse)?.value(forHTTPHeaderField: "Content-Disposition") ?? ""
        return disposition.trimmingCharacters(in: .whitespaces).lowercased().hasPrefix("attachment") || !response.canShowMIMEType
    }

    /// Each download gets its own folder, so its name is kept and nothing is overwritten.
    static func destination(suggestedFilename: String) throws -> URL {
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent("Downloads/\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        let name = URL(fileURLWithPath: suggestedFilename).lastPathComponent
        return folder.appendingPathComponent(name.isEmpty || name == "/" ? "download" : name)
    }

    /// Removes a downloaded file's folder.
    static func discard(_ file: URL) {
        try? FileManager.default.removeItem(at: file.deletingLastPathComponent())
    }

    static func isCancellation(_ error: Error) -> Bool {
        let failure = error as NSError
        return failure.domain == NSURLErrorDomain && failure.code == NSURLErrorCancelled
    }
}

/// The iOS share sheet for a downloaded file. The file's folder is removed when the sheet closes.
@MainActor
struct ShareSheet: UIViewControllerRepresentable {
    let file: URL

    func makeUIViewController(context: Context) -> UIActivityViewController {
        let controller = UIActivityViewController(activityItems: [file], applicationActivities: nil)
        controller.completionWithItemsHandler = { _, _, _, _ in DownloadFiles.discard(file) }
        return controller
    }

    func updateUIViewController(_ controller: UIActivityViewController, context: Context) {}
}
