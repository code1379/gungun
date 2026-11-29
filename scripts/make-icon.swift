import AppKit

guard CommandLine.arguments.count == 3 else {
    fatalError("Usage: make-icon.swift <output.png> <mascot.png>")
}

let outputPath = CommandLine.arguments[1]
let mascotPath = CommandLine.arguments[2]
guard let mascot = NSImage(contentsOfFile: mascotPath) else {
    fatalError("Could not load Gungun mascot at \\(mascotPath)")
}

let size = NSSize(width: 1024, height: 1024)
let image = NSImage(size: size)
image.lockFocus()
NSGraphicsContext.current?.cgContext.clear(
    CGRect(x: 0, y: 0, width: 1024, height: 1024)
)
NSColor(
    calibratedRed: 0.973,
    green: 0.918,
    blue: 0.847,
    alpha: 1
).setFill()
NSBezierPath(
    roundedRect: NSRect(x: 42, y: 42, width: 940, height: 940),
    xRadius: 220,
    yRadius: 220
).fill()
NSGraphicsContext.current?.imageInterpolation = .high
mascot.draw(in: NSRect(x: 102, y: 102, width: 820, height: 820))
image.unlockFocus()

guard let tiff = image.tiffRepresentation,
      let bitmap = NSBitmapImageRep(data: tiff),
      let png = bitmap.representation(using: .png, properties: [:]) else {
    fatalError("Could not render Gungun icon")
}
try png.write(to: URL(fileURLWithPath: outputPath))
