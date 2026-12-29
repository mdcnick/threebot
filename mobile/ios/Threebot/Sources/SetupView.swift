import AVFoundation
import SwiftUI
import ThreebotCore
import VisionKit

@MainActor
struct SetupView: View {
    @Environment(AppModel.self) private var model
    @StateObject private var nearby = NearbyHosts()
    @State private var address: String
    @State private var checking = false
    @State private var problem: String?
    @State private var unreachable: GatewayOrigin?
    @State private var scanning = false
    @State private var candidate: GatewayOrigin?
    @State private var scanned: String?
    @State private var attempt: Task<Void, Never>?
    /// The open gateway couldn't be told to stop notifications: what was being done, and why.
    @State private var leaving: (action: Leave, problem: String)?

    /// Changing to another gateway or forgetting the open one, which first unregisters from it.
    enum Leave {
        case connect(GatewayOrigin)
        case forget(GatewayOrigin)
    }

    init(initialAddress: String) {
        _address = State(initialValue: initialAddress)
    }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    Button { Task { await scan() } } label: {
                        Label("Scan QR Code", systemImage: "qrcode.viewfinder")
                    }
                    if !nearby.searching {
                        Button { nearby.start() } label: {
                            Label("Find Nearby Computers", systemImage: "antenna.radiowaves.left.and.right")
                        }
                    } else {
                        ForEach(nearby.found.keys.sorted(), id: \.self) { name in
                            Button { candidate = nearby.found[name] } label: {
                                Label(name, systemImage: "desktopcomputer")
                            }
                        }
                        Button("Stop Searching") { nearby.stop() }
                    }
                } footer: {
                    Text(nearby.message ?? (nearby.searching
                        ? "On the same Wi-Fi, choose Threebot → Pair iPhone → Local Wi-Fi in the Mac app, or scan a QR code from any computer. Compare the code before connecting."
                        : "On your computer, open Get Threebot for mobile from the account menu (turn on Tailscale or a Cloudflare link in Settings → Remote access if no QR code appears), or Threebot → Pair iPhone on Mac. For Tailscale, connect both devices to the same Tailscale network first."))
                }
                if checking { ProgressView("Checking the gateway…") }
                if let problem {
                    Section {
                        Text(problem).foregroundStyle(.red)
                        if let unreachable { Button("Use This Address Anyway") { start(.connect(unreachable)) } }
                    }
                }
                if !model.saved.isEmpty {
                    Section("Saved servers") {
                        ForEach(model.saved, id: \.self) { item in
                            Button { connect(item) } label: {
                                Label(item.displayName, systemImage: item == model.origin ? "checkmark.circle.fill" : "desktopcomputer")
                            }
                            .swipeActions {
                                Button("Forget", role: .destructive) { start(.forget(item)) }
                            }
                        }
                    }
                }
                Section {
                    TextField("bot.example.com", text: $address)
                        .keyboardType(.URL).textContentType(.URL).textInputAutocapitalization(.never)
                        .autocorrectionDisabled().submitLabel(.go).onSubmit(manual)
                        .onChange(of: address) { problem = nil; unreachable = nil }
                    Button("Connect", action: manual).disabled(address.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                } header: { Text("Enter an address") } footer: {
                    Text("Use the HTTPS address of an existing Threebot server. You may need to sign in.")
                }
            }
            .disabled(checking)
            .navigationTitle("Connect to Threebot")
            .toolbar {
                if model.web != nil {
                    ToolbarItem(placement: .cancellationAction) { Button("Cancel") { attempt?.cancel(); model.cancelChangingServer() } }
                }
            }
            .sheet(isPresented: $scanning, onDismiss: handleScan) {
                NavigationStack {
                    PairScanner { value in
                        scanned = value
                        scanning = false
                        if value == nil { problem = "Camera unavailable. Enter the address instead." }
                    }
                    .navigationTitle("Scan pairing code").navigationBarTitleDisplayMode(.inline)
                    .toolbar { Button("Cancel") { scanning = false } }
                }
            }
            .alert("Connect to this computer?", isPresented: Binding(get: { candidate != nil }, set: { if !$0 { candidate = nil } }),
                   presenting: candidate) { item in
                Button("Connect") { connect(item) }
                Button("Cancel", role: .cancel) {}
            } message: { item in
                if let pin = item.certificateHash {
                    Text("\(item.displayName)\n\nCheck that your computer shows this same code before you continue.\n\n\(pin.prefix(12).uppercased())")
                } else {
                    Text("Check that \(item.displayName) matches the address on your computer.")
                }
            }
            .alert("Notifications may continue", isPresented: Binding(get: { leaving != nil }, set: { if !$0 { leaving = nil } }), presenting: leaving) { item in
                Button("Continue Anyway", role: .destructive) { start(item.action, anyway: true) }
                Button("Cancel", role: .cancel) {}
            } message: { item in
                Text("The current server couldn’t be told to stop sending notifications to this iPhone. \(item.problem) If you continue, it may keep sending them until it is reachable and you sign in and out again.")
            }
            .onDisappear { attempt?.cancel(); nearby.stop() }
        }
    }

    private func scan() async {
        problem = nil
        unreachable = nil
        guard DataScannerViewController.isSupported, await AVCaptureDevice.requestAccess(for: .video),
              DataScannerViewController.isAvailable else {
            problem = "Camera unavailable. Allow camera access in Settings, find a nearby computer or enter its address."
            return
        }
        scanning = true
    }

    private func handleScan() {
        guard let scanned else { return }
        self.scanned = nil
        do { candidate = try .pairing(scanned) }
        catch { problem = "Scan the HTTPS code shown by Threebot on your computer." }
    }

    private func manual() {
        do {
            let item = try GatewayOrigin.parse(address, allowInsecureLoopback: AppModel.allowInsecureLoopback)
            connect(model.saved.first { $0.url == item.url } ?? item)
        } catch let failure as GatewayOrigin.Problem { problem = failure.message }
        catch { problem = error.localizedDescription }
    }

    /// Runs `leave` as the current attempt, so Cancel (and leaving this screen) cancels it and the
    /// server change is not committed.
    private func start(_ action: Leave, anyway: Bool = false) {
        guard !checking else { return }
        checking = true
        attempt?.cancel()
        attempt = Task {
            defer { checking = false }
            await leave(action, anyway: anyway)
        }
    }

    /// Connects or forgets; when the open gateway can't be told to stop notifications, asks whether
    /// to go ahead anyway.
    private func leave(_ action: Leave, anyway: Bool = false) async {
        // An external open (tapped notification or `threebot://`) may have already dismissed Change
        // Server before SwiftUI's `onDisappear` cancelled this task: do not switch gateways under it.
        guard !Task.isCancelled, model.web == nil || model.isChangingServer else { return }
        let problem: String?
        switch action {
        case .connect(let origin): problem = await model.connect(origin, anyway: anyway)
        case .forget(let origin): problem = await model.forget(origin, anyway: anyway)
        }
        if let problem, !Task.isCancelled { leaving = (action, problem) }
    }

    private func connect(_ origin: GatewayOrigin) {
        guard !checking else { return }
        checking = true
        problem = nil
        unreachable = nil
        attempt = Task {
            defer { checking = false }
            do {
                _ = try await GatewayClient(origin: origin).probe()
                if !Task.isCancelled { await leave(.connect(origin)) }
            } catch let failure as GatewayClient.Failure {
                problem = failure.message
                if case .unreachable = failure, origin.certificateHash == nil { unreachable = origin }
            } catch { problem = error.localizedDescription }
        }
    }
}
