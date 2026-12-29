import AVFoundation
import SwiftUI
import ThreebotCore
import VisionKit

/// Discovery is an explicit action. Never connect to a network advertisement automatically.
@MainActor
final class NearbyHosts: NSObject, ObservableObject, @preconcurrency NetServiceBrowserDelegate, @preconcurrency NetServiceDelegate {
    private let browser = NetServiceBrowser()
    private var services: [NetService] = []
    @Published var found: [String: GatewayOrigin] = [:]
    @Published var searching = false
    @Published var message: String?

    func start() {
        guard !searching else { return }
        searching = true
        message = nil
        browser.delegate = self
        browser.searchForServices(ofType: "_threebot._tcp.", inDomain: "local.")
    }

    func stop() {
        browser.stop()
        services.forEach { $0.stop() }
        services.removeAll()
        found.removeAll()
        searching = false
    }

    func netServiceBrowser(_ browser: NetServiceBrowser, didNotSearch errorDict: [String: NSNumber]) {
        stop()
        message = "Check Local Network permission in Settings, or scan the code on your computer."
    }

    func netServiceBrowser(_ browser: NetServiceBrowser, didFind service: NetService, moreComing: Bool) {
        guard searching, services.count < 50 else { return }
        services.append(service)
        service.delegate = self
        service.resolve(withTimeout: 6)
    }

    func netServiceBrowser(_ browser: NetServiceBrowser, didRemove service: NetService, moreComing: Bool) {
        services.removeAll { $0.name == service.name }
        found.removeValue(forKey: service.name)
    }

    func netServiceDidResolveAddress(_ sender: NetService) {
        guard services.contains(sender), let data = sender.txtRecordData(),
              let bytes = NetService.dictionary(fromTXTRecord: data)["url"],
              let value = String(data: bytes, encoding: .utf8),
              let origin = try? GatewayOrigin.pairing(value), origin.certificateHash != nil else { return }
        found[sender.name] = origin
    }
}

struct PairScanner: UIViewControllerRepresentable {
    let result: (String?) -> Void

    func makeCoordinator() -> Coordinator { Coordinator(result: result) }
    func makeUIViewController(context: Context) -> DataScannerViewController {
        let scanner = DataScannerViewController(recognizedDataTypes: [.barcode(symbologies: [.qr])],
                                               recognizesMultipleItems: false, isHighlightingEnabled: true)
        scanner.delegate = context.coordinator
        Task { @MainActor in
            do { try scanner.startScanning() } catch { context.coordinator.finish(nil) }
        }
        return scanner
    }
    func updateUIViewController(_ scanner: DataScannerViewController, context: Context) {}
    static func dismantleUIViewController(_ scanner: DataScannerViewController, coordinator: Coordinator) {
        scanner.stopScanning()
        scanner.delegate = nil
    }
    @MainActor final class Coordinator: NSObject, DataScannerViewControllerDelegate {
        private var result: ((String?) -> Void)?
        init(result: @escaping (String?) -> Void) { self.result = result }
        func finish(_ value: String?) { result?(value); result = nil }
        func dataScanner(_ scanner: DataScannerViewController, didAdd items: [RecognizedItem], allItems: [RecognizedItem]) {
            for case .barcode(let code) in items {
                if let text = code.payloadStringValue { scanner.stopScanning(); finish(text); return }
            }
        }
        func dataScanner(_ scanner: DataScannerViewController, becameUnavailableWithError error: DataScannerViewController.ScanningUnavailable) {
            finish(nil)
        }
    }
}
