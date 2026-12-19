import AppKit
import CoreGraphics
import ImageIO
import ScreenCaptureKit
import UniformTypeIdentifiers

/// The result of an async system call, waited for on the calling thread; nil when `seconds` passed or `cancelled` turned
/// true first. The task is cancelled then and its result dropped; one cancelled before the call is never started.
func waitFor<T>(_ seconds: TimeInterval, cancelled: () -> Bool = { false },
                _ body: @escaping () async throws -> T) -> Result<T, Error>? {
    if cancelled() { return nil }
    let box = ResultBox<T>()
    let done = DispatchSemaphore(value: 0)
    let task = Task.detached {
        let value: Result<T, Error>
        do { value = .success(try await body()) } catch { value = .failure(error) }
        box.lock.withLock { box.value = value }
        done.signal()
    }
    let deadline = Date().addingTimeInterval(seconds)
    while done.wait(timeout: .now() + 0.1) == .timedOut {
        if cancelled() || Date() >= deadline {
            task.cancel()
            return nil
        }
    }
    return box.lock.withLock { box.value }
}

private final class ResultBox<T>: @unchecked Sendable {
    let lock = NSLock()
    var value: Result<T, Error>?
}

/// Screen Recording, checked without the prompt SCShareableContent would show: unattended requests must not prompt.
enum ScreenGrant {
    /// The replay's switch for the no-grant path on a Mac that has the grant.
    private static let deniedForTests = ProcessInfo.processInfo.environment["AC_HELPER_SCREEN_DENIED"] != nil

    static var granted: Bool { !deniedForTests && CGPreflightScreenCaptureAccess() }

    static let denied = Outcome.failure(code: "permission_denied", message: "the helper lacks the Screen Recording grant")
}

/// `capture.window`.
enum Capture {
    /// Under the ops' 5 s timeout_ms.
    static let limit: TimeInterval = 4

    /// SCContentFilter asserts (CGS_REQUIRE_INIT) in a process without a window-server connection; this call opens it.
    private static let connected: Void = { _ = CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) }()

    /// Opens the window-server connection once, before a capture's first SCContentFilter.
    static func connect() { _ = connected }

    /// One window at its backing pixel size without the cursor, and its points-to-pixels scale; the failure is an outcome.
    static func windowImage(_ id: Int, cancelled: () -> Bool = { false }) -> Result<(image: CGImage, scale: Double), Failure> {
        guard ScreenGrant.granted else { return .failure(Failure(ScreenGrant.denied)) }
        _ = connected
        let got = waitFor(limit, cancelled: cancelled) { () async throws -> (CGImage, Double)? in
            let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
            try Task.checkCancellation()
            guard let window = content.windows.first(where: { Int($0.windowID) == id }) else { return nil }
            let filter = SCContentFilter(desktopIndependentWindow: window)
            let configuration = SCStreamConfiguration()
            configuration.width = Int((window.frame.width * CGFloat(filter.pointPixelScale)).rounded())
            configuration.height = Int((window.frame.height * CGFloat(filter.pointPixelScale)).rounded())
            configuration.showsCursor = false
            let image = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: configuration)
            return (image, Double(filter.pointPixelScale))
        }
        switch got {
        case nil:
            return .failure(Failure(.failure(code: "timeout", message: "the capture took longer than 4 s", retryable: true)))
        case let .failure(error)?:
            return .failure(Failure(.failure(code: "capture_failed", message: "ScreenCaptureKit failed: \(error)")))
        case .success(nil)?:
            return .failure(Failure(.failure(code: "window_gone", message: "window \(id) is not on screen")))
        case let .success(found?)?:
            return .success((found.0, found.1))
        }
    }

    struct Failure: Error {
        let outcome: Outcome

        init(_ outcome: Outcome) { self.outcome = outcome }
    }

    static func window(_ params: [String: Any], _ cancelled: @escaping () -> Bool) -> Outcome {
        let jpeg = params["format"] as? String == "jpeg"
        switch windowImage(JSON.int(params["window_id"])!, cancelled: cancelled) {
        case let .failure(failure):
            return failure.outcome
        case let .success((image, scale)):
            guard let encoded = encode(image, jpeg: jpeg, maxLongSide: JSON.int(params["max_long_side"])) else {
                return .failure(code: "capture_failed", message: "the image could not be encoded")
            }
            if let most = JSON.int(params["max_bytes"]), encoded.data.count > most {
                return .failure(code: "too_large", message: "the encoded image has \(encoded.data.count) bytes, over max_bytes")
            }
            return .success(["image": ["format": jpeg ? "jpeg" : "png", "width": encoded.width, "height": encoded.height,
                                       "data": encoded.data.base64EncodedString()],
                             "scale": scale])
        }
    }

    /// The long side scaled down to `maxLongSide` when it is longer, the other side rounded to nearest.
    static func scaledSize(width: Int, height: Int, maxLongSide: Int?) -> (width: Int, height: Int) {
        let longSide = max(width, height)
        guard let maxLongSide, longSide > maxLongSide else { return (width, height) }
        let scale = Double(maxLongSide) / Double(longSide)
        return (max(1, Int((Double(width) * scale).rounded())), max(1, Int((Double(height) * scale).rounded())))
    }

    /// PNG, or JPEG at `quality` with transparent pixels on white.
    static func encode(_ image: CGImage, jpeg: Bool, maxLongSide: Int?, quality: Double = 0.8) -> (data: Data, width: Int, height: Int)? {
        let (width, height) = scaledSize(width: image.width, height: image.height, maxLongSide: maxLongSide)
        var output = image
        let opaque = [.none, .noneSkipFirst, .noneSkipLast].contains(image.alphaInfo)
        if width != image.width || height != image.height || (jpeg && !opaque) {
            let info = jpeg ? CGImageAlphaInfo.noneSkipLast : .premultipliedLast
            guard let space = CGColorSpace(name: CGColorSpace.sRGB),
                  let context = CGContext(data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0,
                                          space: space, bitmapInfo: info.rawValue) else { return nil }
            let rect = CGRect(x: 0, y: 0, width: width, height: height)
            if jpeg {
                context.setFillColor(CGColor(red: 1, green: 1, blue: 1, alpha: 1))
                context.fill(rect)
            }
            context.interpolationQuality = .high
            context.draw(image, in: rect)
            guard let drawn = context.makeImage() else { return nil }
            output = drawn
        }
        let data = NSMutableData()
        let type = (jpeg ? UTType.jpeg : UTType.png).identifier as CFString
        guard let destination = CGImageDestinationCreateWithData(data, type, 1, nil) else { return nil }
        let options = jpeg ? [kCGImageDestinationLossyCompressionQuality: quality] as CFDictionary : nil
        CGImageDestinationAddImage(destination, output, options)
        guard CGImageDestinationFinalize(destination) else { return nil }
        return (data as Data, width, height)
    }
}
