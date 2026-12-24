import ApplicationServices
import AVFoundation
import CoreGraphics
import Darwin
import IOKit.hid
import UserNotifications

/// The process TCC charges this one's grants to (libsystem; no public counterpart).
@_silgen_name("responsibility_get_pid_responsible_for_pid")
private func responsiblePid(_ pid: pid_t) -> pid_t

/// `permissions.status`, read without showing a system prompt, and
/// `permissions.request`, which does. The grants belong to the helper's responsible process, the app that started it.
enum Permissions {
    /// `permissions.owner`: the app the system lists for the grants, the one the user drags into a privacy list. Started
    /// from a terminal or another app's process, that app is the owner rather than the shell's own bundle.
    static func owner(_ params: [String: Any]) -> Outcome {
        var path = [CChar](repeating: 0, count: Int(4 * MAXPATHLEN))
        guard proc_pidpath(responsiblePid(getpid()), &path, UInt32(path.count)) > 0 else { return .success(["app": NSNull()]) }
        var url = URL(fileURLWithPath: String(cString: path))
        while url.pathExtension != "app" && url.path != "/" { url.deleteLastPathComponent() }
        return .success(["app": url.pathExtension == "app" ? url.path : NSNull()])
    }

    /// Off the main thread: AEDeterminePermissionToAutomateTarget can wait on the target app.
    static func status(_ params: [String: Any]) -> Outcome {
        var states: [String: String] = [:]
        for kind in params["kinds"] as? [String] ?? kinds { states[kind] = state(kind) }
        return .success(states)
    }

    private static let kinds = ["accessibility", "screenRecording", "microphone", "automation", "inputMonitoring", "notifications", "browserAutomation"]

    private static func state(_ kind: String) -> String {
        switch kind {
        case "accessibility": AXIsProcessTrusted() ? "granted" : "denied"
        case "screenRecording": CGPreflightScreenCaptureAccess() ? "granted" : "denied"
        case "microphone": microphone()
        case "automation": automation()
        case "inputMonitoring": inputMonitoring()
        case "notifications": notifications()
        default: Browser.automation()
        }
    }

    /// Outside an app bundle the notification center raises.
    private static let inApp = Bundle.main.bundleURL.pathExtension == "app"

    private static func notifications() -> String {
        guard inApp else { return "notApplicable" }
        // The center's answer can fail to come; then the grant is not known.
        guard case let .success(settings)? = waitFor(2, { await UNUserNotificationCenter.current().notificationSettings() }) else { return "notDetermined" }
        switch settings.authorizationStatus {
        case .authorized, .provisional: return "granted"
        case .denied: return "denied"
        default: return "notDetermined"
        }
    }

    private static func microphone() -> String {
        switch AVCaptureDevice.authorizationStatus(for: .audio) {
        case .authorized: "granted"
        case .denied, .restricted: "denied"
        default: "notDetermined"
        }
    }

    /// The shell's open.runInTerminal scripts Terminal; macOS asks per target the first time.
    private static func automation() -> String {
        switch Int(Browser.bounded("com.apple.Terminal", seconds: 2) { automate("com.apple.Terminal", ask: false) } ?? OSStatus(procNotFound)) {
        case Int(noErr): "granted"
        case Int(errAEEventNotPermitted): "denied"
        default: "notDetermined"  // errAEEventWouldRequireUserConsent, or Terminal not running (procNotFound)
        }
    }

    /// The Automation decision for the app `appId`; with `ask`, shows its prompt while the app runs and the decision is open.
    @discardableResult
    static func automate(_ appId: String, ask: Bool) -> OSStatus {
        let target = NSAppleEventDescriptor(bundleIdentifier: appId)
        return withExtendedLifetime(target) {
            AEDeterminePermissionToAutomateTarget(target.aeDesc, AEEventClass(typeWildCard), AEEventID(typeWildCard), ask)
        }
    }

    private static func inputMonitoring() -> String {
        switch IOHIDCheckAccess(kIOHIDRequestTypeListenEvent) {
        case kIOHIDAccessTypeGranted: "granted"
        case kIOHIDAccessTypeDenied: "denied"
        default: "notDetermined"
        }
    }

    /// Off the main thread: the requests wait for the user's answer. `state` is read again after the request.
    static func request(_ params: [String: Any]) -> Outcome {
        let kind = params["kind"] as! String, done = DispatchSemaphore(value: 0)
        switch kind {
        case "screenRecording": CGRequestScreenCaptureAccess()
        case "accessibility": AXIsProcessTrustedWithOptions([kAXTrustedCheckOptionPrompt.takeUnretainedValue(): true] as CFDictionary)
        case "microphone":
            AVCaptureDevice.requestAccess(for: .audio) { _ in done.signal() }
            done.wait()
        case "automation": automate("com.apple.Terminal", ask: true)
        // Only a running browser can be asked; one after the other, as each prompt waits for its answer.
        case "browserAutomation": for appId in Browser.scripted { automate(appId, ask: true) }
        case "notifications":
            // Asking also lists the app in System Settings › Notifications.
            guard inApp else { break }
            UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound]) { _, _ in done.signal() }
            done.wait()
        default: CGRequestListenEventAccess()
        }
        return .success(["state": state(kind)])
    }
}
