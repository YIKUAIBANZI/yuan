// 看：截一扇窗口、认图上的字、比两张图、等界面画完。
// 窗口被别的窗口挡住也截得到；只截这一扇，元自己的光标和主人的鼠标都不在图里。
import AppKit
import ScreenCaptureKit
import Vision

/// 给模型看的图最大能多大：再大的模型服务端会先缩小，它给的坐标就是缩小后的，点上去整体偏。
/// 照标准档算：最长边 1568，按 28×28 一格最多 1568 格。scale 是原生倍率，再放大没有意义。
func fitted(_ size: CGSize, _ scale: CGFloat) -> (width: Int, height: Int) {
  let long = max(size.width, size.height)
  var edge = min(1568, (long * scale).rounded(.down))
  while true {
    let w = Int((size.width * edge / long).rounded()), h = Int((size.height * edge / long).rounded())
    if ((w + 27) / 28) * ((h + 27) / 28) <= 1568 { return (max(w, 1), max(h, 1)) }
    edge -= 1
  }
}

struct Camera {
  let filter: SCContentFilter, size: CGSize
  // 这扇窗上弹出来的菜单、下拉里伸到窗外的。系统会把它们算进图里、整张图跟着缩小，坐标就全偏了：
  // 有伸出去的就让系统别带，自己照位置贴上去，窗外的那截不要。都在窗里的不用管。
  let popups: [(filter: SCContentFilter, frame: CGRect)], sticking: Bool
  init(_ win: Window) async throws {
    let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
    guard let target = content.windows.first(where: { $0.windowID == win.id }) else { throw LookError.gone }
    filter = SCContentFilter(desktopIndependentWindow: target)
    size = win.frame.size
    let near = content.windows.filter { $0.windowID != win.id && $0.owningApplication?.processID == target.owningApplication?.processID && $0.frame.intersects(win.frame) }
    sticking = near.contains { !win.frame.contains($0.frame) }
    popups = sticking ? near.filter { $0.windowLayer > 0 }.sorted { $0.windowLayer < $1.windowLayer }
      .map { (SCContentFilter(desktopIndependentWindow: $0), $0.frame.offsetBy(dx: -win.frame.minX, dy: -win.frame.minY)) } : []
  }
  private func shoot(_ what: SCContentFilter, _ width: Int, _ height: Int) async throws -> CGImage {
    let config = SCStreamConfiguration()
    config.width = width; config.height = height; config.showsCursor = false
    if #available(macOS 14.2, *) { config.includeChildWindows = !sticking }
    return try await SCScreenshotManager.captureImage(contentFilter: what, configuration: config)
  }
  func take(_ width: Int, _ height: Int) async throws -> CGImage { try await shoot(filter, width, height) }
  /// 按屏幕原生倍率截整扇。
  func full() async throws -> CGImage {
    let scale = CGFloat(filter.pointPixelScale), base = try await take(Int(size.width * scale), Int(size.height * scale))
    if popups.isEmpty { return base }
    let canvas = blank(base.width, base.height)
    canvas.draw(base, in: CGRect(x: 0, y: 0, width: base.width, height: base.height))
    for (popup, frame) in popups {
      let width = frame.width * scale, height = frame.height * scale
      canvas.draw(try await shoot(popup, Int(width), Int(height)), in: CGRect(x: frame.minX * scale, y: CGFloat(base.height) - frame.minY * scale - height, width: width, height: height))
    }
    return canvas.makeImage()!
  }
  /// 给模型看的那一张，前后两次走同一条路，才比得了。
  func shown(_ full: CGImage) -> CGImage {
    let fit = fitted(size, CGFloat(filter.pointPixelScale))
    return resized(full, fit.width, fit.height)
  }
}

enum LookError: LocalizedError {
  case gone
  var errorDescription: String? { "截不到这扇窗口" }
}

private func blank(_ width: Int, _ height: Int) -> CGContext {
  CGContext(data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0, space: CGColorSpace(name: CGColorSpace.sRGB)!, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
}
func resized(_ image: CGImage, _ width: Int, _ height: Int) -> CGImage {
  if image.width == width && image.height == height { return image }
  let context = blank(width, height)
  context.interpolationQuality = .high
  context.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
  return context.makeImage()!
}

func writePNG(_ image: CGImage, _ path: String) throws {
  guard let png = NSBitmapImageRep(cgImage: image).representation(using: .png, properties: [:]) else { fail("转 PNG 失败") }
  try png.write(to: URL(fileURLWithPath: path))
}
func readPNG(_ path: String) -> CGImage? { NSImage(contentsOfFile: path)?.cgImage(forProposedRect: nil, context: nil, hints: nil) }

/// 认图上的字：每行的字和中心点，坐标是占宽高的比例，左上角是 (0,0)；从上到下、从左到右。
func recognize(_ image: CGImage) throws -> [(text: String, x: Double, y: Double)] {
  let request = VNRecognizeTextRequest()
  request.recognitionLevel = .accurate
  request.recognitionLanguages = ["zh-Hans", "en-US"]
  try VNImageRequestHandler(cgImage: image).perform([request])
  let found = (request.results ?? []).compactMap { line -> (text: String, x: Double, y: Double, height: Double)? in
    guard let best = line.topCandidates(1).first, best.confidence >= 0.3 else { return nil }
    // 旧一点的编译器不会在元组里自动转。
    return (best.string, Double(line.boundingBox.midX), Double(1 - line.boundingBox.midY), Double(line.boundingBox.height))
  }.sorted { $0.y < $1.y }
  // 同一行的字高低会差几个像素，差不到半个字高的算一行。
  var rows: [[(text: String, x: Double, y: Double, height: Double)]] = []
  for word in found {
    if let first = rows.last?.first, word.y - first.y < min(first.height, word.height) / 2 { rows[rows.count - 1].append(word) } else { rows.append([word]) }
  }
  return rows.flatMap { $0.sorted { $0.x < $1.x } }.map { ($0.text, $0.x, $0.y) }
}

/// 画成灰度再比：两张图的颜色描述可能不一样。
private func gray(_ image: CGImage, _ width: Int, _ height: Int) -> [UInt8] {
  var pixels = [UInt8](repeating: 0, count: width * height)
  pixels.withUnsafeMutableBytes { raw in
    let context = CGContext(data: raw.baseAddress, width: width, height: height, bitsPerComponent: 8, bytesPerRow: width,
      space: CGColorSpaceCreateDeviceGray(), bitmapInfo: CGImageAlphaInfo.none.rawValue)!
    context.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
  }
  return pixels
}

/// 变了的像素占多少，和框住它们的那一块。鼠标悬停的底色、抗锯齿差不到 level 这么多。
private func difference(_ a: CGImage, _ b: CGImage, level: Int) -> (share: Double, box: CGRect) {
  let w = a.width, h = a.height
  let x = gray(a, w, h), y = gray(b, w, h)
  var count = 0, left = w, right = -1, top = h, bottom = -1
  for row in 0..<h {
    for column in 0..<w where abs(Int(x[row * w + column]) - Int(y[row * w + column])) > level {
      count += 1
      left = min(left, column); right = max(right, column); top = min(top, row); bottom = max(bottom, row)
    }
  }
  return (Double(count) / Double(w * h), count == 0 ? .zero : CGRect(x: left, y: top, width: right - left + 1, height: bottom - top + 1))
}

/// 动作前后两张图比一比。只有一根细竖条变了，是输入光标在闪，不算。scale 是图片像素比窗口点。
/// 选中一行的浅灰底色只差十几级，要放低了比；放低以后字的边缘重画一次也会差几个像素，所以占到一小片才算。
func compare(_ before: CGImage, _ after: CGImage, scale: Double) -> (changed: Bool, share: Double) {
  guard before.width == after.width, before.height == after.height else { return (true, 1) }
  let clear = difference(before, after, level: 24), faint = difference(before, after, level: 8)
  let caret = clear.box.width <= 5 * scale && clear.box.height <= 40 * scale
  return (!caret || faint.share > 0.002, faint.share)
}

/// 要点的地方周围 48×48 点还是不是截图上那样。实测光标闪一下占 1.2%，列表挪一行、字不同的占 2.4% 到 14%。
/// 点在一行的空白处，这一小块什么都没有，挪没挪看不出来：往两边放宽，把这一行的字带进来。
func samePatch(_ before: CGImage, _ after: CGImage, at point: CGPoint, scale: Double) -> Bool {
  guard before.width == after.width, before.height == after.height else { return false }
  func patch(_ image: CGImage, _ width: Double) -> CGImage? {
    image.cropping(to: CGRect(x: (point.x - width / 2) * scale, y: (point.y - 24) * scale, width: width * scale, height: 48 * scale).integral)
  }
  guard let near = patch(before, 48) else { return false }
  // 只有底色深浅不算有东西：下面比的时候也看不出来。
  let tones = gray(near, near.width, near.height)
  let width = tones.max()! - tones.min()! < 32 ? 400.0 : 48
  guard let a = patch(before, width), let b = patch(after, width) else { return false }
  // 放宽了也按 48×48 那一块的大小算，不然变的字被摊薄了。
  return difference(a, b, level: 32).share * Double(a.width) / Double(near.width) < 0.02
}

/// 要点的那个地方和当时的截图对不上，回原因；对得上、或者没有截图可比，回 nil。point 是窗口里的点。
func moved(_ win: Window, since file: String, at point: CGPoint) async -> String? {
  guard CGPreflightScreenCaptureAccess(), let before = readPNG(file) else { return nil }
  do {
    let camera = try await Camera(win), now = camera.shown(try await camera.full())
    return samePatch(before, now, at: point, scale: Double(now.width) / win.frame.width) ? nil : "那个位置的画面变了，先重新 screenshot"
  } catch { return "动手前核对不了画面：\(error.localizedDescription)" }
}

/// 动作收下后等界面画完：连着两张小图基本一样就算稳了，一直在动的最多等 1.8 秒。看不了屏幕的按老办法等一个固定的时间。
/// 窗口点完就没了、换了，等到这里也就够了，后面照现在的界面读。
func settle(_ win: Window) async {
  guard CGPreflightScreenCaptureAccess() else { usleep(SETTLE); return }
  let start = Date()
  guard let camera = try? await Camera(win) else { usleep(SETTLE); return }
  let height = max(1, Int(200 * win.frame.height / win.frame.width))
  let spent = Date().timeIntervalSince(start)
  if spent < 0.12 { usleep(UInt32((0.12 - spent) * 1_000_000)) }
  var last: CGImage?
  while Date().timeIntervalSince(start) < 1.8 {
    guard let now = try? await camera.take(200, height) else { return }
    if let last, difference(last, now, level: 12).share < 0.002 { return }
    last = now
    usleep(100_000)
  }
}
