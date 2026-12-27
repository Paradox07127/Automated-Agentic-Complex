// swift-tools-version:6.2
import PackageDescription

let package = Package(
    name: "ACHelper",
    platforms: [.macOS(.v15)],
    targets: [
        // sherpa-onnx's C API without its library, which the helper loads itself (third_party.sh).
        .target(name: "CSherpa", exclude: ["include/third_party/sherpa-onnx/LICENSE"]),
        .target(name: "HelperCore", dependencies: ["CSherpa"]),
        .executableTarget(name: "ac-helper", dependencies: ["HelperCore"]),
        // The replay's own window for the control ops (Tests/replay.py).
        .executableTarget(name: "ac-helper-testwindow"),
        .testTarget(name: "HelperCoreTests", dependencies: ["HelperCore"]),
    ],
    swiftLanguageModes: [.v5]
)
