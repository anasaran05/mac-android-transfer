// Draws the app icon (1024×1024 PNG): a rounded gradient square with a send arrow and a receive arrow.
// Run: swift app/make-icon.swift out.png   (build-app.sh turns it into AppIcon.icns)
import AppKit

let size = 1024.0
// Draw into an exact 1024 px bitmap (NSImage.lockFocus would double it on a Retina screen).
let rep = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: 1024, pixelsHigh: 1024, bitsPerSample: 8, samplesPerPixel: 4,
                           hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: rep)
// macOS icon grid: the shape sits inside a 824 px square with ~185 px corner radius.
let inset = (size - 824) / 2
let shape = NSBezierPath(roundedRect: NSRect(x: inset, y: inset, width: 824, height: 824), xRadius: 185, yRadius: 185)
NSGradient(colors: [NSColor(srgbRed: 0.04, green: 0.52, blue: 1, alpha: 1),
                    NSColor(srgbRed: 0.19, green: 0.82, blue: 0.55, alpha: 1)])!.draw(in: shape, angle: -60)

func arrow(x: Double, up: Bool) {
  let p = NSBezierPath()
  p.lineWidth = 64; p.lineCapStyle = .round; p.lineJoinStyle = .round
  let top = 700.0, bottom = 324.0, head = 120.0
  p.move(to: NSPoint(x: x, y: bottom)); p.line(to: NSPoint(x: x, y: top))
  let tip = up ? top : bottom, back = up ? tip - head : tip + head
  p.move(to: NSPoint(x: x - head, y: back)); p.line(to: NSPoint(x: x, y: tip)); p.line(to: NSPoint(x: x + head, y: back))
  NSColor.white.setStroke(); p.stroke()
}
arrow(x: 400, up: true)
arrow(x: 624, up: false)
NSGraphicsContext.current = nil
try! rep.representation(using: .png, properties: [:])!.write(to: URL(fileURLWithPath: CommandLine.arguments[1]))
