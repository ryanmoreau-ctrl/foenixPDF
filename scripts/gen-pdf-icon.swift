#!/usr/bin/env swift
// Generates src-tauri/icons/pdf-document.icns — a macOS Finder document icon
// for .pdf files featuring the foenixPDF phoenix badge and a "PDF" label.
//
// Run from the repository root:
//   swift scripts/gen-pdf-icon.swift

import AppKit
import CoreGraphics
import CoreText
import Foundation

let repoRoot = FileManager.default.currentDirectoryPath
let appIcnsPath = "\(repoRoot)/src-tauri/icons/icon.icns"
let outIcnsPath = "\(repoRoot)/src-tauri/icons/pdf-document.icns"

guard let appIconNS = NSImage(contentsOfFile: appIcnsPath) else {
    fputs("Failed to load \(appIcnsPath)\n", stderr)
    exit(1)
}

// Pick the highest-resolution bitmap representation inside icon.icns (1024x1024).
let bestRep = appIconNS.representations
    .compactMap { $0 as? NSBitmapImageRep }
    .max(by: { $0.pixelsWide < $1.pixelsWide })

guard let appIconCG = bestRep?.cgImage ?? appIconNS.cgImage(forProposedRect: nil, context: nil, hints: nil) else {
    fputs("Failed to extract CGImage from \(appIcnsPath)\n", stderr)
    exit(1)
}

func makePagePath(rect: CGRect, radius: CGFloat, fold: CGFloat) -> CGPath {
    let minX = rect.minX, maxX = rect.maxX
    let minY = rect.minY, maxY = rect.maxY
    let foldX = maxX - fold
    let foldY = maxY - fold

    let p = CGMutablePath()
    p.move(to: CGPoint(x: minX + radius, y: minY))
    p.addLine(to: CGPoint(x: maxX - radius, y: minY))
    p.addArc(tangent1End: CGPoint(x: maxX, y: minY), tangent2End: CGPoint(x: maxX, y: minY + radius), radius: radius)
    p.addLine(to: CGPoint(x: maxX, y: foldY))
    p.addLine(to: CGPoint(x: foldX, y: maxY))
    p.addLine(to: CGPoint(x: minX + radius, y: maxY))
    p.addArc(tangent1End: CGPoint(x: minX, y: maxY), tangent2End: CGPoint(x: minX, y: maxY - radius), radius: radius)
    p.addLine(to: CGPoint(x: minX, y: minY + radius))
    p.addArc(tangent1End: CGPoint(x: minX, y: minY), tangent2End: CGPoint(x: minX + radius, y: minY), radius: radius)
    p.closeSubpath()
    return p
}

func makeFoldPath(rect: CGRect, fold: CGFloat, innerRadius: CGFloat) -> CGPath {
    let maxX = rect.maxX, maxY = rect.maxY
    let foldX = maxX - fold
    let foldY = maxY - fold

    let p = CGMutablePath()
    p.move(to: CGPoint(x: foldX, y: maxY))
    p.addLine(to: CGPoint(x: foldX, y: foldY + innerRadius))
    p.addArc(tangent1End: CGPoint(x: foldX, y: foldY), tangent2End: CGPoint(x: foldX + innerRadius, y: foldY), radius: innerRadius)
    p.addLine(to: CGPoint(x: maxX, y: foldY))
    p.closeSubpath()
    return p
}

func renderIcon(pixelSize: Int) -> CGImage {
    let s = CGFloat(pixelSize)
    let colorSpace = CGColorSpaceCreateDeviceRGB()
    let ctx = CGContext(
        data: nil,
        width: pixelSize,
        height: pixelSize,
        bitsPerComponent: 8,
        bytesPerRow: 0,
        space: colorSpace,
        bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
    )!
    ctx.interpolationQuality = .high
    ctx.setAllowsAntialiasing(true)
    ctx.setShouldAntialias(true)

    let scale = s / 1024.0
    ctx.scaleBy(x: scale, y: scale)

    let isTiny = pixelSize <= 32

    // macOS HIG document sheet proportions with room for drop shadow (no edge clipping)
    let pageRect = CGRect(x: 158, y: 92, width: 708, height: 868)
    let cornerRadius: CGFloat = 54
    let foldSize: CGFloat = 208
    let pagePath = makePagePath(rect: pageRect, radius: cornerRadius, fold: foldSize)

    // 1. Soft drop shadow beneath document sheet
    ctx.saveGState()
    ctx.setShadow(
        offset: CGSize(width: 0, height: -14),
        blur: 28,
        color: CGColor(red: 0, green: 0, blue: 0, alpha: 0.22)
    )
    ctx.addPath(pagePath)
    ctx.setFillColor(CGColor(red: 1, green: 1, blue: 1, alpha: 1))
    ctx.fillPath()
    ctx.restoreGState()

    // 2. Document sheet subtle vertical gradient fill
    ctx.saveGState()
    ctx.addPath(pagePath)
    ctx.clip()
    let bgGrad = CGGradient(
        colorsSpace: colorSpace,
        colors: [
            CGColor(red: 0.998, green: 0.998, blue: 1.000, alpha: 1.0),
            CGColor(red: 0.952, green: 0.957, blue: 0.968, alpha: 1.0)
        ] as CFArray,
        locations: [0.0, 1.0]
    )!
    ctx.drawLinearGradient(
        bgGrad,
        start: CGPoint(x: 512, y: pageRect.maxY),
        end: CGPoint(x: 512, y: pageRect.minY),
        options: []
    )

    // 3. Fold shadow cast onto page body
    let foldPath = makeFoldPath(rect: pageRect, fold: foldSize, innerRadius: 32)
    ctx.saveGState()
    ctx.setShadow(
        offset: CGSize(width: -10, height: -14),
        blur: 24,
        color: CGColor(red: 0.05, green: 0.08, blue: 0.14, alpha: 0.19)
    )
    ctx.addPath(foldPath)
    ctx.setFillColor(CGColor(red: 0.96, green: 0.965, blue: 0.975, alpha: 1.0))
    ctx.fillPath()
    ctx.restoreGState()

    // 4. Folded corner triangle gradient
    ctx.saveGState()
    ctx.addPath(foldPath)
    ctx.clip()
    let foldGrad = CGGradient(
        colorsSpace: colorSpace,
        colors: [
            CGColor(red: 0.885, green: 0.895, blue: 0.918, alpha: 1.0),
            CGColor(red: 0.992, green: 0.994, blue: 1.000, alpha: 1.0)
        ] as CFArray,
        locations: [0.0, 1.0]
    )!
    ctx.drawLinearGradient(
        foldGrad,
        start: CGPoint(x: pageRect.maxX - foldSize, y: pageRect.maxY - foldSize),
        end: CGPoint(x: pageRect.maxX - foldSize * 0.35, y: pageRect.maxY - foldSize * 0.35),
        options: [.drawsBeforeStartLocation, .drawsAfterEndLocation]
    )
    ctx.restoreGState()

    // Subtle hairline on fold crease
    ctx.saveGState()
    ctx.addPath(foldPath)
    ctx.setStrokeColor(CGColor(red: 0.10, green: 0.14, blue: 0.22, alpha: 0.09))
    ctx.setLineWidth(3.0)
    ctx.strokePath()
    ctx.restoreGState()

    ctx.restoreGState() // end page clip

    // 5. Crisp outer stroke around page (ensures definition on white Finder backgrounds)
    ctx.saveGState()
    ctx.addPath(pagePath)
    ctx.setStrokeColor(CGColor(red: 0.11, green: 0.15, blue: 0.23, alpha: isTiny ? 0.26 : 0.16))
    ctx.setLineWidth(isTiny ? 18.0 : 4.5)
    ctx.strokePath()
    ctx.restoreGState()

    // 6. Centered foenixPDF phoenix badge (clear of the top-right fold corner)
    let badgeSize: CGFloat = isTiny ? 416 : 362
    let badgeRect = CGRect(
        x: pageRect.midX - badgeSize / 2.0,
        y: isTiny ? 386 : 362,
        width: badgeSize,
        height: badgeSize
    )
    let badgeRadius: CGFloat = badgeSize * 0.225
    let badgePath = CGPath(roundedRect: badgeRect, cornerWidth: badgeRadius, cornerHeight: badgeRadius, transform: nil)

    ctx.saveGState()
    ctx.setShadow(
        offset: CGSize(width: 0, height: -9),
        blur: 18,
        color: CGColor(red: 0.08, green: 0.12, blue: 0.20, alpha: 0.24)
    )
    ctx.addPath(badgePath)
    ctx.setFillColor(CGColor(red: 27.0/255.0, green: 38.0/255.0, blue: 59.0/255.0, alpha: 1.0))
    ctx.fillPath()
    ctx.restoreGState()

    ctx.saveGState()
    ctx.addPath(badgePath)
    ctx.clip()
    ctx.draw(appIconCG, in: badgeRect)
    ctx.restoreGState()

    ctx.saveGState()
    ctx.addPath(badgePath)
    ctx.setStrokeColor(CGColor(red: 1.0, green: 1.0, blue: 1.0, alpha: 0.14))
    ctx.setLineWidth(3.5)
    ctx.strokePath()
    ctx.restoreGState()

    // 7. Bottom "PDF" brand tag pill (phoenix burnt-orange gradient with optically centered white "PDF")
    let pillW: CGFloat = isTiny ? 556 : 488
    let pillH: CGFloat = isTiny ? 206 : 158
    let pillRect = CGRect(
        x: pageRect.midX - pillW / 2.0,
        y: isTiny ? 138 : 150,
        width: pillW,
        height: pillH
    )
    let pillRadius: CGFloat = isTiny ? 42 : 34
    let pillPath = CGPath(roundedRect: pillRect, cornerWidth: pillRadius, cornerHeight: pillRadius, transform: nil)

    ctx.saveGState()
    ctx.setShadow(
        offset: CGSize(width: 0, height: -5),
        blur: 12,
        color: CGColor(red: 0.55, green: 0.18, blue: 0.04, alpha: 0.25)
    )
    ctx.addPath(pillPath)
    ctx.setFillColor(CGColor(red: 0.83, green: 0.34, blue: 0.10, alpha: 1.0))
    ctx.fillPath()
    ctx.restoreGState()

    ctx.saveGState()
    ctx.addPath(pillPath)
    ctx.clip()
    let pillGrad = CGGradient(
        colorsSpace: colorSpace,
        colors: [
            CGColor(red: 0.92, green: 0.46, blue: 0.14, alpha: 1.0),
            CGColor(red: 0.74, green: 0.24, blue: 0.09, alpha: 1.0)
        ] as CFArray,
        locations: [0.0, 1.0]
    )!
    ctx.drawLinearGradient(
        pillGrad,
        start: CGPoint(x: pillRect.midX, y: pillRect.maxY),
        end: CGPoint(x: pillRect.midX, y: pillRect.minY),
        options: []
    )
    ctx.restoreGState()

    // Optically center "PDF" using CoreText glyph bounds
    let fontSize: CGFloat = isTiny ? 142 : 114
    let font = NSFont.systemFont(ofSize: fontSize, weight: .heavy)
    let attrs: [NSAttributedString.Key: Any] = [
        .font: font,
        .foregroundColor: NSColor.white,
        .kern: isTiny ? 4.0 : 12.0
    ]
    let attrStr = NSAttributedString(string: "PDF", attributes: attrs)
    let line = CTLineCreateWithAttributedString(attrStr)
    let glyphBounds = CTLineGetBoundsWithOptions(line, .useGlyphPathBounds)

    ctx.saveGState()
    ctx.textMatrix = .identity
    let drawX = pillRect.midX - glyphBounds.midX
    let drawY = pillRect.midY - glyphBounds.midY
    ctx.textPosition = CGPoint(x: drawX, y: drawY)
    CTLineDraw(line, ctx)
    ctx.restoreGState()

    return ctx.makeImage()!
}

func savePNG(_ img: CGImage, to path: String) {
    let rep = NSBitmapImageRep(cgImage: img)
    guard let data = rep.representation(using: .png, properties: [:]) else {
        fputs("Failed to encode PNG\n", stderr)
        exit(1)
    }
    try! data.write(to: URL(fileURLWithPath: path))
}

let tmpDir = FileManager.default.temporaryDirectory
    .appendingPathComponent("foenixpdf-doc-icon-\(ProcessInfo.processInfo.processIdentifier).iconset")
try? FileManager.default.removeItem(at: tmpDir)
try! FileManager.default.createDirectory(at: tmpDir, withIntermediateDirectories: true)
defer { try? FileManager.default.removeItem(at: tmpDir) }

let entries: [(String, Int)] = [
    ("icon_16x16.png", 16),
    ("icon_16x16@2x.png", 32),
    ("icon_32x32.png", 32),
    ("icon_32x32@2x.png", 64),
    ("icon_128x128.png", 128),
    ("icon_128x128@2x.png", 256),
    ("icon_256x256.png", 256),
    ("icon_256x256@2x.png", 512),
    ("icon_512x512.png", 512),
    ("icon_512x512@2x.png", 1024),
]

for (name, px) in entries {
    let img = renderIcon(pixelSize: px)
    savePNG(img, to: tmpDir.appendingPathComponent(name).path)
}

let proc = Process()
proc.executableURL = URL(fileURLWithPath: "/usr/bin/iconutil")
proc.arguments = ["-c", "icns", tmpDir.path, "-o", outIcnsPath]
try! proc.run()
proc.waitUntilExit()
if proc.terminationStatus != 0 {
    fputs("iconutil failed with status \(proc.terminationStatus)\n", stderr)
    exit(1)
}
print("Wrote \(outIcnsPath)")
