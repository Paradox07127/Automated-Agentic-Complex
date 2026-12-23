import AppKit

/// `terminal.focus`: one AppleScript per terminal app, which returns "ok" once it brought the wanted session to the front.
enum Terminal {
    private static let apps: [String: (name: String, bundleId: String, script: String)] = [
        "terminal": ("Terminal", "com.apple.Terminal", """
            repeat with w in windows
              repeat with t in tabs of w
                if (tty of t) is wantedSession then
                  if miniaturized of w then set miniaturized of w to false
                  set selected tab of w to t
                  set index of w to 1
                  activate
                  return "ok"
                end if
              end repeat
            end repeat
            """),
        // Selecting a session alone does not change the tab or window.
        "iterm": ("iTerm", "com.googlecode.iterm2", """
            repeat with w in windows
              repeat with t in tabs of w
                repeat with s in sessions of t
                  if (tty of s) is wantedSession then
                    select w
                    select t
                    select s
                    activate
                    return "ok"
                  end if
                end repeat
              end repeat
            end repeat
            """),
        // Ghostty terminals expose no tty, so the first one in the directory wins.
        "ghostty": ("Ghostty", "com.mitchellh.ghostty", """
            set found to every terminal whose working directory is wantedSession
            if (count of found) is 0 then return "not-found"
            focus (item 1 of found)
            activate
            return "ok"
            """),
    ]

    /// Any thread; on the main one the script's wait for the terminal stops the input tap and the hotkey poll.
    static func focus(_ params: [String: Any]) throws(Outcome) -> Outcome {
        let app = apps[params["app"] as! String]!
        let gone = Outcome.failure(code: "not_found", message: "\(app.name) is not running")
        // An Apple event to an app that is not running would launch it.
        guard !NSRunningApplication.runningApplications(withBundleIdentifier: app.bundleId).isEmpty else { throw gone }
        // An event a hung terminal leaves unanswered for 20 s ends the script, before the main process gives up on the op at 30 s.
        let (output, error) = AppleScript.run("""
            set wantedSession to \(appleScriptString((params["tty"] ?? params["cwd"]) as! String))
            with timeout of 20 seconds
            if application id "\(app.bundleId)" is not running then return "not-running"
            tell application id "\(app.bundleId)"
            \(app.script)
            end tell
            return "not-found"
            end timeout
            """)
        switch output {
        case "ok": return .success(["focused": true])
        case "not-running": throw gone
        case nil where error == -1743: throw .failure(code: "automation_denied", message: "Automation for \(app.name) is not allowed")
        case nil where error == -600: throw gone
        case nil: throw .failure(code: "script_failed", message: "AppleScript error \(error.map(String.init) ?? "unknown")")
        default: throw .failure(code: "not_found", message: "\(app.name) has no such session")
        }
    }

    static func appleScriptString(_ s: String) -> String {
        "\"" + s.replacingOccurrences(of: "\\", with: "\\\\").replacingOccurrences(of: "\"", with: "\\\"") + "\""
    }
}

/// The scripts of terminal.focus and browser.front_tab, each in an osascript process of its own, waited for on the
/// calling thread: NSAppleScript belongs to the main thread, whose run loop serves the input tap and the hotkey poll.
enum AppleScript {
    /// The result as osascript prints it (a list's items joined by ", "), or nil when the script failed, with its error
    /// number if it has one.
    static func run(_ source: String) -> (output: String?, error: Int?) {
        let process = Process()
        process.executableURL = URL(fileURLWithPath: "/usr/bin/osascript")
        process.arguments = ["-e", source]
        let output = Pipe(), errors = Pipe()
        process.standardInput = FileHandle.nullDevice
        process.standardOutput = output
        process.standardError = errors
        do { try process.run() } catch { return (nil, nil) }
        let printed = output.fileHandleForReading.readDataToEndOfFile()
        let failed = String(decoding: errors.fileHandleForReading.readDataToEndOfFile(), as: UTF8.self)
        process.waitUntilExit()
        guard process.terminationStatus == 0 else {
            // "0:12: execution error: Not authorized to send Apple events to Terminal. (-1743)"
            return (nil, failed.firstMatch(of: #/\((-?\d+)\)\s*$/#).flatMap { Int($0.1) })
        }
        var text = String(decoding: printed, as: UTF8.self)
        if text.hasSuffix("\n") { text.removeLast() }
        return (text, nil)
    }
}
