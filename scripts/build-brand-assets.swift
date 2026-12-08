// Optional macOS operator tool. Raster assets are committed; app builds need no Swift runtime.
import AppKit
import Foundation

let directory = URL(fileURLWithPath: FileManager.default.currentDirectoryPath)
    .appendingPathComponent("apps/admin/public")

func png(_ source: String, size: Int) throws -> Data {
    guard let image = NSImage(contentsOf: directory.appendingPathComponent(source)),
          let bitmap = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: size, pixelsHigh: size,
              bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false,
              colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0),
          let context = NSGraphicsContext(bitmapImageRep: bitmap) else {
        throw NSError(domain: "ReloryBrandAssets", code: 1)
    }
    NSGraphicsContext.saveGraphicsState()
    NSGraphicsContext.current = context
    image.draw(in: NSRect(x: 0, y: 0, width: size, height: size))
    NSGraphicsContext.restoreGraphicsState()
    guard let result = bitmap.representation(using: .png, properties: [:]) else {
        throw NSError(domain: "ReloryBrandAssets", code: 2)
    }
    return result
}

func littleEndian(_ value: Int, bytes: Int) -> Data {
    Data((0..<bytes).map { UInt8((value >> ($0 * 8)) & 255) })
}

for (name, size) in [("apple-touch-icon.png", 180), ("icon-192.png", 192), ("icon-512.png", 512)] {
    try png("relory-mark.svg", size: size).write(to: directory.appendingPathComponent(name), options: .atomic)
}
try png("favicon.svg", size: 32).write(to: directory.appendingPathComponent("favicon-32.png"), options: .atomic)
let sizes = [16, 32, 48]
let images = try sizes.map { try png("favicon.svg", size: $0) }
var ico = Data([0, 0, 1, 0, 3, 0])
var offset = 6 + 16 * sizes.count
for (size, data) in zip(sizes, images) {
    ico.append(contentsOf: [UInt8(size), UInt8(size), 0, 0])
    ico.append(littleEndian(1, bytes: 2))
    ico.append(littleEndian(32, bytes: 2))
    ico.append(littleEndian(data.count, bytes: 4))
    ico.append(littleEndian(offset, bytes: 4))
    offset += data.count
}
images.forEach { ico.append($0) }
try ico.write(to: directory.appendingPathComponent("favicon.ico"), options: .atomic)
print("Relory Connected app icons and favicon generated from local SVG sources.")
