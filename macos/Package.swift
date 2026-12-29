// swift-tools-version: 5.9
import PackageDescription

let package = Package(
    name: "ThreebotMac",
    platforms: [.macOS(.v14)],
    products: [.executable(name: "ThreebotMac", targets: ["ThreebotMac"])],
    dependencies: [.package(path: "../mobile/ios/ThreebotCore")],
    targets: [
        // The parts that work without the running app, so `swift test` checks them.
        .target(name: "ThreebotMacCore"),
        .executableTarget(name: "ThreebotMac", dependencies: ["ThreebotCore", "ThreebotMacCore"]),
        .testTarget(name: "ThreebotMacCoreTests", dependencies: ["ThreebotMacCore"]),
        // What only shows in the real views and with the system itself.
        .testTarget(name: "ThreebotMacTests", dependencies: ["ThreebotMac", "ThreebotMacCore"]),
    ]
)
