import CoreMedia
import CoreVideo
import Foundation
import VideoToolbox

/// What became of one picture handed to the encoder.
enum KeyFrame {
    case encoded(Data)
    case dropped  // skipped, as a RealTime session may: the stream goes on
    case failed
}

/// One independent Annex B key frame per picture: WindowEncoder, or a test's.
protocol KeyFrameEncoder: AnyObject {
    func submit(_ pixels: CVPixelBuffer, at uptime: TimeInterval, quality: Double,
                completion: @escaping @Sendable (KeyFrame) -> Void) -> Bool
    /// Whether this machine has the encoder at all, asked before a stream starts.
    func ready() -> Bool
}

/// One independent H.264 access unit per requested picture. No dependency on a sample the
/// transport may have coalesced. Each target owns its session and releases it on stop.
final class WindowEncoder: KeyFrameEncoder {
    private var session: VTCompressionSession?
    private var dimensions = (0, 0)

    deinit { if let session { VTCompressionSessionInvalidate(session) } }

    private static func create(_ width: Int, _ height: Int) -> VTCompressionSession? {
        let hardware = [kVTVideoEncoderSpecification_RequireHardwareAcceleratedVideoEncoder: true] as CFDictionary
        var created: VTCompressionSession?
        let status = VTCompressionSessionCreate(allocator: nil, width: Int32(width), height: Int32(height), codecType: kCMVideoCodecType_H264,
                                                encoderSpecification: hardware, imageBufferAttributes: nil, compressedDataAllocator: nil,
                                                outputCallback: nil, refcon: nil, compressionSessionOut: &created)
        return status == noErr ? created : nil
    }

    private func prepare(_ width: Int, _ height: Int, quality: Double) -> VTCompressionSession? {
        if let session, dimensions == (width, height) { return session }
        if let session { VTCompressionSessionInvalidate(session) }
        session = nil
        guard let created = Self.create(width, height) else { return nil }
        let properties: [CFString: Any] = [
            kVTCompressionPropertyKey_ProfileLevel: kVTProfileLevel_H264_Baseline_AutoLevel,
            kVTCompressionPropertyKey_RealTime: true, kVTCompressionPropertyKey_AllowFrameReordering: false,
            kVTCompressionPropertyKey_MaxKeyFrameInterval: 1, kVTCompressionPropertyKey_Quality: quality,
        ]
        guard VTSessionSetProperties(created, propertyDictionary: properties as CFDictionary) == noErr,
              VTCompressionSessionPrepareToEncodeFrames(created) == noErr else {
            VTCompressionSessionInvalidate(created)
            return nil
        }
        session = created
        dimensions = (width, height)
        return created
    }

    /// Whether a hardware H.264 session can be made here; a virtual machine has none.
    func ready() -> Bool {
        guard let created = Self.create(64, 64) else { return false }
        VTCompressionSessionInvalidate(created)
        return true
    }

    /// The capture queue never waits for the compression callback. Only one submission is allowed in flight.
    func submit(_ pixels: CVPixelBuffer, at uptime: TimeInterval, quality: Double,
                completion: @escaping @Sendable (KeyFrame) -> Void) -> Bool {
        guard let session = prepare(CVPixelBufferGetWidth(pixels), CVPixelBufferGetHeight(pixels),
                                    quality: quality) else { return false }
        // Skipped and static frames leave real gaps even on a 60 Hz capture.
        let pts = CMTime(seconds: uptime, preferredTimescale: 1_000_000)
        let options = [kVTEncodeFrameOptionKey_ForceKeyFrame: true] as CFDictionary
        return VTCompressionSessionEncodeFrame(session, imageBuffer: pixels, presentationTimeStamp: pts,
             duration: .invalid, frameProperties: options, infoFlagsOut: nil) { status, flags, sample in
            if status == noErr, flags.contains(.frameDropped) { return completion(.dropped) }
            guard status == noErr, let sample, let unit = Self.annexB(sample) else { return completion(.failed) }
            completion(.encoded(unit))
        } == noErr
    }

    /// Convert VideoToolbox's length-prefixed NAL units, including the format's SPS/PPS,
    /// to the Annex B access unit WebCodecs accepts without an out-of-band description.
    private static func annexB(_ sample: CMSampleBuffer) -> Data? {
        guard let description = sample.formatDescription, let block = sample.dataBuffer else { return nil }
        var count = 0, header: Int32 = 0
        guard CMVideoFormatDescriptionGetH264ParameterSetAtIndex(description, parameterSetIndex: 0,
                parameterSetPointerOut: nil, parameterSetSizeOut: nil, parameterSetCountOut: &count,
                nalUnitHeaderLengthOut: &header) == noErr, count >= 2, (1...4).contains(header) else { return nil }
        let prefix = Data([0, 0, 0, 1])
        var out = Data()
        for index in 0..<count {
            var address: UnsafePointer<UInt8>?, size = 0
            guard CMVideoFormatDescriptionGetH264ParameterSetAtIndex(description, parameterSetIndex: index,
                    parameterSetPointerOut: &address, parameterSetSizeOut: &size, parameterSetCountOut: nil,
                    nalUnitHeaderLengthOut: nil) == noErr, let address, size > 0 else { return nil }
            out.append(prefix)
            out.append(address, count: size)
        }
        let bytes = CMBlockBufferGetDataLength(block)
        guard bytes > 0 else { return nil }
        var raw = Data(count: bytes)
        guard raw.withUnsafeMutableBytes({ ptr in
            CMBlockBufferCopyDataBytes(block, atOffset: 0, dataLength: bytes, destination: ptr.baseAddress!)
        }) == noErr else { return nil }
        var p = 0, idr = false
        while p < bytes {
            guard p + Int(header) <= bytes else { return nil }
            var n = 0
            for _ in 0..<header { n = n * 256 + Int(raw[p]); p += 1 }
            guard n > 0, n <= bytes - p else { return nil }
            if raw[p] & 31 == 5 { idr = true }
            out.append(prefix)
            out.append(raw[p..<(p + n)])
            p += n
        }
        return idr ? out : nil
    }
}
