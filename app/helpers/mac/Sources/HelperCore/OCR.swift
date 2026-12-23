import CoreGraphics
import Foundation
import ImageIO
import Vision

enum OCR {
    /// Those of the app's languages Vision offers; they do not change while the helper runs.
    private static let languages: [String] = {
        let request = VNRecognizeTextRequest()
        request.recognitionLevel = .accurate
        let supported = (try? request.supportedRecognitionLanguages()) ?? []
        return ["zh-Hans", "en-US"].filter(supported.contains)
    }()

    /// One recognized line: its text, its Vision box (normalized, origin bottom left) and its confidence.
    private typealias Found = (text: String, box: CGRect, confidence: Double?)

    /// `ocr_line`s from top to bottom, then left to right, with top-left boxes.
    private static func lines(_ found: [Found]) -> [[String: Any]] {
        found.sorted { $0.box.maxY != $1.box.maxY ? $0.box.maxY > $1.box.maxY : $0.box.minX < $1.box.minX }.map { line in
            let b = line.box
            return ["text": line.text, "confidence": JSON.optional(line.confidence),
                    "bounds": rectJSON(CGRect(x: b.minX, y: 1 - b.maxY, width: b.width, height: b.height))]
        }
    }

    static func recognize(_ params: [String: Any], _ cancelled: @escaping () -> Bool = { false }) throws(Outcome) -> Outcome {
        guard !languages.isEmpty else { throw .failure(code: "ocr_unavailable", message: "Vision offers none of the languages") }
        let image: CGImage
        if let id = JSON.int(params["window_id"]) {
            image = try Capture.windowImage(id, cancelled: cancelled).image
        } else {
            let given = params["image"] as! [String: Any]
            guard let data = Data(base64Encoded: given["data"] as! String),
                  let source = CGImageSourceCreateWithData(data as CFData, nil),
                  let decoded = CGImageSourceCreateImageAtIndex(source, 0, nil) else {
                throw .failure(code: "bad_request", message: "params.image.data is not an image ImageIO reads")
            }
            image = decoded
        }
        var found: [Found] = []
        // Vision refuses images with a side of 2 pixels or less; nothing on them is text.
        if min(image.width, image.height) > 2 {
            if cancelled() { throw .failure(code: "cancelled", message: "cancelled before Vision ran") }
            let request = VNRecognizeTextRequest()
            request.recognitionLevel = .accurate
            request.recognitionLanguages = languages
            request.usesLanguageCorrection = true
            // perform does not return to look at `cancelled`; a cancel meanwhile cancels the request from here.
            let performed = DispatchSemaphore(value: 0)
            DispatchQueue.global().async {
                while performed.wait(timeout: .now() + 0.05) == .timedOut {
                    if cancelled() { return request.cancel() }
                }
            }
            defer { performed.signal() }
            do {
                try VNImageRequestHandler(cgImage: image).perform([request])
            } catch {
                if cancelled() { throw .failure(code: "cancelled", message: "cancelled while Vision ran") }
                throw .failure(code: "ocr_unavailable", message: "Vision failed: \(error.localizedDescription)")
            }
            found = (request.results ?? []).compactMap { item in
                item.topCandidates(1).first.map { ($0.string, item.boundingBox, Double($0.confidence)) }
            }
        }
        let lines = lines(found)
        return .success(["text": lines.map { $0["text"] as! String }.joined(separator: "\n"), "lines": lines,
                         "languages": languages])
    }
}
