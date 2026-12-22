// Draws background.tiff, the DMG window's picture: a right arrow between the app (left) and the Applications link (right).
// Run `swift app/packaging/dmg/background.swift`; size and icon line follow DMG_WINDOW and the icon centres in tools/release/release.py.
import CoreGraphics
import Foundation
import ImageIO
import UniformTypeIdentifiers

let width = 640.0, height = 400.0, line = 180.0

func draw(scale: Double) -> CGImage {
    let context = CGContext(data: nil, width: Int(width * scale), height: Int(height * scale), bitsPerComponent: 8, bytesPerRow: 0,
                            space: CGColorSpace(name: CGColorSpace.sRGB)!, bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue)!
    context.scaleBy(x: scale, y: scale)
    // Top-left origin, as Finder places icons.
    context.translateBy(x: 0, y: height)
    context.scaleBy(x: 1, y: -1)
    context.setFillColor(red: 0.953, green: 0.953, blue: 0.961, alpha: 1)
    context.fill(CGRect(x: 0, y: 0, width: width, height: height))
    context.setStrokeColor(red: 0.62, green: 0.62, blue: 0.64, alpha: 1)
    context.setLineWidth(6)
    context.setLineCap(.round)
    context.setLineJoin(.round)
    context.move(to: CGPoint(x: 266, y: line))
    context.addLine(to: CGPoint(x: 374, y: line))
    context.move(to: CGPoint(x: 354, y: line - 18))
    context.addLine(to: CGPoint(x: 374, y: line))
    context.addLine(to: CGPoint(x: 354, y: line + 18))
    context.strokePath()
    return context.makeImage()!
}

// One multi-resolution TIFF: Finder picks the 144 dpi image on a Retina display.
let out = URL(fileURLWithPath: #filePath).deletingLastPathComponent().appendingPathComponent("background.tiff")
let destination = CGImageDestinationCreateWithURL(out as CFURL, UTType.tiff.identifier as CFString, 2, nil)!
for scale in [1.0, 2.0] {
    let dpi = 72 * scale
    CGImageDestinationAddImage(destination, draw(scale: scale),
                               [kCGImagePropertyDPIWidth: dpi, kCGImagePropertyDPIHeight: dpi,
                                kCGImagePropertyTIFFDictionary: [kCGImagePropertyTIFFCompression: 5]] as CFDictionary)
}
precondition(CGImageDestinationFinalize(destination))
