import Foundation

/// The scripts of browser.front_tab, each in an osascript process of its own, waited for on the calling thread:
/// NSAppleScript belongs to the main thread, whose run loop serves the input tap and the hotkey poll.
enum AppleScript {
    /// The result as osascript prints it, or nil when the script failed.
    static func run(_ source: String) -> String? {
        let process = Process()
        process.executableURL = URL(fileURLWithPath: "/usr/bin/osascript")
        process.arguments = ["-e", source]
        let output = Pipe()
        process.standardInput = FileHandle.nullDevice
        process.standardOutput = output
        process.standardError = FileHandle.nullDevice
        do { try process.run() } catch { return nil }
        let printed = output.fileHandleForReading.readDataToEndOfFile()
        process.waitUntilExit()
        guard process.terminationStatus == 0 else { return nil }
        var text = String(decoding: printed, as: UTF8.self)
        if text.hasSuffix("\n") { text.removeLast() }
        return text
    }
}
