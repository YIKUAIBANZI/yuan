// Dock 上的图标会动：鼠标到 Dock 上它就醒过来，看着鼠标；越近越往上探头、歪过来，天线慢半拍跟着甩；点一下缩一缩。
// 画是图标主稿（docs/tech 里的 Yuan-D3-短杆.svg）拆出来的四层，不动的时候和 Yuan.icns 一样；主稿改了这里跟着改。
// 只在鼠标在 Dock 上时画，别的时候一帧都不画。
import Cocoa

final class DockIcon: NSView {
  private struct Spring {
    var x: CGFloat = 0, v: CGFloat = 0
    let k: CGFloat, d: CGFloat
    init(_ k: CGFloat, _ d: CGFloat) { self.k = 220 * k; self.d = 15 * d }
    mutating func step(_ target: CGFloat, _ dt: CGFloat) { v += ((target - x) * k - v * d) * dt; x += v * dt }
    var still: Bool { abs(x) < 0.02 && abs(v) < 0.05 }
  }
  // 单位都是主稿的：底板 100×100。
  private var lift = Spring(0.88, 1.05), slide = Spring(0.92, 1), turn = Spring(0.85, 0.92), squash = Spring(1.25, 0.92)
  private var gazeX = Spring(1.15, 1.15), gazeY = Spring(1.15, 1.15), antenna = Spring(0.56, 0.56)
  private var blinkAt: CFTimeInterval = 0, blinkFor: CFTimeInterval = 0.18
  private var last: CFTimeInterval = 0
  private var timer: Timer?
  private var tile: AXUIElement?
  private let dockPrefs = UserDefaults(suiteName: "com.apple.dock")

  // MARK: 什么时候动
  func start() {
    NSApp.dockTile.contentView = self
    NSApp.dockTile.display()
    NSEvent.addGlobalMonitorForEvents(matching: .mouseMoved) { [weak self] _ in
      guard let self, self.timer == nil, self.look() != nil else { return }
      self.run()
    }
  }

  func poke() {
    squash.v -= 2.6; lift.v -= 70; turn.v += Bool.random() ? 170 : -170; antenna.v += Bool.random() ? 260 : -260
    blinkAt = CACurrentMediaTime(); blinkFor = 0.34
    run()
  }

  private func run() {
    guard timer == nil, !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion else { return }
    last = CACurrentMediaTime()
    let t = Timer(timeInterval: 1.0 / 60, repeats: true) { [weak self] _ in self?.tick() }
    RunLoop.main.add(t, forMode: .common)
    timer = t
  }

  // MARK: 鼠标在哪
  // 从图标中心指向鼠标的向量（y 向下）；鼠标不在 Dock 上、或者 20 秒没动过是 nil。
  // 图标在哪只有辅助功能问得到。没给元这个权限：Dock 一直露着就当鼠标在它身上，自动隐藏的分不出露没露，不动。
  private func look() -> CGVector? {
    let mouse = NSEvent.mouseLocation
    guard let screen = NSScreen.screens.first(where: { NSMouseInRect(mouse, $0.frame, false) }) else { return nil }
    let all = screen.frame, free = screen.visibleFrame
    let edge: CGFloat, dock: CGFloat
    switch dockPrefs?.string(forKey: "orientation") {
    case "left": edge = mouse.x - all.minX; dock = free.minX - all.minX
    case "right": edge = all.maxX - mouse.x; dock = all.maxX - free.maxX
    default: edge = mouse.y - all.minY; dock = free.minY - all.minY
    }
    guard edge < 120, CGEventSource.secondsSinceLastEventType(.combinedSessionState, eventType: .mouseMoved) < 20 else { return nil }
    guard AXIsProcessTrusted() else { return edge < dock ? .zero : nil }
    // 自动隐藏的 Dock 收起来时，图标在屏幕外面。
    guard let icon = iconFrame(), all.intersects(icon) else { return nil }
    return CGVector(dx: mouse.x - icon.midX, dy: icon.midY - mouse.y)
  }

  private func iconFrame() -> NSRect? {
    if tile == nil { tile = findTile() }
    guard let tile else { return nil }
    var p = CGPoint.zero, s = CGSize.zero
    guard let at = value(tile, kAXPositionAttribute), let size = value(tile, kAXSizeAttribute),
          AXValueGetValue(at as! AXValue, .cgPoint, &p), AXValueGetValue(size as! AXValue, .cgSize, &s) else { self.tile = nil; return nil }
    return NSRect(x: p.x, y: NSScreen.screens[0].frame.maxY - p.y - s.height, width: s.width, height: s.height)
  }
  private func findTile() -> AXUIElement? {
    guard let dock = NSRunningApplication.runningApplications(withBundleIdentifier: "com.apple.dock").first else { return nil }
    let lists = value(AXUIElementCreateApplication(dock.processIdentifier), kAXChildrenAttribute) as? [AXUIElement] ?? []
    return lists.flatMap { value($0, kAXChildrenAttribute) as? [AXUIElement] ?? [] }
      .first { (value($0, kAXURLAttribute) as? URL)?.standardizedFileURL.path == Bundle.main.bundleURL.standardizedFileURL.path }
  }
  private func value(_ element: AXUIElement, _ key: String) -> CFTypeRef? {
    var v: CFTypeRef?
    return AXUIElementCopyAttributeValue(element, key as CFString, &v) == .success ? v : nil
  }

  // MARK: 一帧
  private func tick() {
    let now = CACurrentMediaTime(), dt = CGFloat(min(now - last, 0.033))
    last = now
    let mouse = look()
    step(mouse, now, dt)
    if mouse == nil, [lift, slide, turn, squash, gazeX, gazeY, antenna].allSatisfy(\.still), now > blinkAt + blinkFor { rest() }
    NSApp.dockTile.display()
  }
  private func rest() {
    timer?.invalidate(); timer = nil
    for spring in [\DockIcon.lift, \.slide, \.turn, \.squash, \.gazeX, \.gazeY, \.antenna] { self[keyPath: spring].x = 0; self[keyPath: spring].v = 0 }
  }

  func step(_ mouse: CGVector?, _ now: CFTimeInterval, _ dt: CGFloat) {
    var near: CGFloat = 0, dx: CGFloat = 0, dy: CGFloat = 0, awake: CGFloat = 0
    if let mouse {
      let far = hypot(mouse.dx, mouse.dy)
      awake = 1
      near = pow(max(0, 1 - far / 240), 1.35)
      dx = mouse.dx / max(far, 40) * min(1, far / 90)
      dy = mouse.dy / max(far, 40) * min(1, far / 90)
      if now > blinkAt + blinkFor + 2 + Double.random(in: 0...180) { blinkAt = now; blinkFor = 0.18 }
    }
    let t = CGFloat(now.truncatingRemainder(dividingBy: 1000))
    lift.step(near * 7 + awake * sin(t * 2) * 0.8, dt)
    slide.step(near * dx * 2.4, dt)
    turn.step(near * (12 + dx * 7) + awake * sin(t * 1.45) * 1.3, dt)
    squash.step(awake * sin(t * 2 + .pi / 2) * -0.012, dt)
    gazeX.step(awake * dx, dt)
    gazeY.step(awake * dy, dt)
    antenna.step(-turn.v * 0.09 + awake * sin(t * 2 - 0.6) * 3, dt)
  }

  // MARK: 画
  override var isFlipped: Bool { true }
  override func draw(_ dirtyRect: NSRect) {
    guard let g = NSGraphicsContext.current?.cgContext else { return }
    // Yuan.icns 四周各留了 100/1024 的边，底板占 824。
    g.scaleBy(x: bounds.width / 1024, y: bounds.height / 1024)
    g.translateBy(x: 100, y: 100)
    g.scaleBy(x: 8.24, y: 8.24)
    Self.plate.draw(in: NSRect(x: 0, y: 0, width: 100, height: 100))

    // 绕底边转和压，脚一直踩在框外。
    g.translateBy(x: slide.x, y: -lift.x)
    g.translateBy(x: 62, y: 100)
    g.rotate(by: turn.x * .pi / 180)
    g.scaleBy(x: 1 - squash.x, y: 1 + squash.x)
    g.translateBy(x: -62, y: -100)
    around(g, 50, 50) { g.rotate(by: -18 * .pi / 180) }

    g.saveGState()
    around(g, 55.9, 33.8) { g.rotate(by: max(-26, min(26, antenna.x)) * .pi / 180) }
    Self.aerial.draw(in: NSRect(x: 48, y: 9, width: 16, height: 26), from: .zero, operation: .sourceAtop, fraction: 1, respectFlipped: true, hints: nil)
    g.restoreGState()
    Self.head.draw(in: NSRect(x: 0, y: 31, width: 112, height: 116), from: .zero, operation: .sourceAtop, fraction: 1, respectFlipped: true, hints: nil)

    let shut = (last - blinkAt) / blinkFor
    let open = shut > 0 && shut < 1 ? max(0.12, abs(CGFloat(shut) * 2 - 1)) : 1
    for x: CGFloat in [32.5, 59.1] {
      let eye = NSRect(x: x + gazeX.x * 5.5, y: 54.3 + gazeY.x * 4 + 9.4 * (1 - open), width: 8.4, height: 18.8 * open)
      Self.eye.draw(in: eye, from: .zero, operation: .sourceAtop, fraction: 1, respectFlipped: true, hints: nil)
    }
  }
  private func around(_ g: CGContext, _ x: CGFloat, _ y: CGFloat, _ turn: () -> Void) { g.translateBy(x: x, y: y); turn(); g.translateBy(x: -x, y: -y) }

  private static func svg(_ box: String, _ body: String) -> NSImage {
    let image = NSImage(data: Data("<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"\(box)\">\(body)</svg>".utf8))!
    image.cacheMode = .never // 缓存是正着的低清位图，歪着画边上有锯齿
    return image
  }
  private static let squircle = "M500 0C700 0 797 0 873 45C910 67 933 90 955 127C1000 203 1000 300 1000 500C1000 700 1000 797 955 873C933 910 910 933 873 955C797 1000 700 1000 500 1000C300 1000 203 1000 127 955C90 933 67 910 45 873C0 797 0 700 0 500C0 300 0 203 45 127C67 90 90 67 127 45C203 0 300 0 500 0Z"
  private static let plate = svg("0 0 100 100", """
    <defs><linearGradient id="sky" x1=".36" y1="0" x2=".72" y2="1"><stop stop-color="#b7e8ff"/><stop offset="1" stop-color="#73aaff"/></linearGradient></defs>
    <path transform="scale(.1)" fill="url(#sky)" d="\(squircle)"/>
    <path transform="translate(.46 .46) scale(.09908)" fill="none" stroke="#fff" stroke-opacity=".55" stroke-width="8" d="\(squircle)"/>
    """)
  private static let aerial = svg("48 9 16 26", """
    <defs><radialGradient id="lamp" cx=".32" cy=".2" r=".85"><stop stop-color="#f4ffff"/><stop offset=".58" stop-color="#c1e9ff"/><stop offset="1" stop-color="#72adff"/></radialGradient></defs>
    <rect x="54.1" y="17.5" width="3.6" height="17" rx="1.8" fill="#312b55"/>
    <circle cx="55.9" cy="17.5" r="5.3" fill="url(#lamp)" stroke="#312b55" stroke-width="3.6"/>
    <circle cx="54.681" cy="16.175" r="1.696" fill="#fff" fill-opacity=".8"/>
    """)
  private static let head = svg("0 31 112 116", """
    <defs><linearGradient id="frame" x1=".5" y1="0" x2=".55" y2=".78"><stop stop-color="#c1e9ff"/><stop offset="1" stop-color="#76a6ff"/></linearGradient>
    <linearGradient id="screen" x1=".5" y1="0" x2=".55" y2=".7"><stop stop-color="#dbdff9"/><stop offset=".12" stop-color="#fff"/><stop offset=".46" stop-color="#fff"/><stop offset="1" stop-color="#ecebfa"/></linearGradient></defs>
    <rect x="2.8" y="33.4" width="106.2" height="105" rx="19.5" fill="url(#frame)" stroke="#312b55" stroke-width="3.6"/>
    <rect x="5.21" y="35.81" width="101.38" height="108" rx="17.09" fill="none" stroke="#fff" stroke-opacity=".68" stroke-width="1.28"/>
    <rect x="13" y="43.6" width="85.8" height="100" rx="10.3" fill="url(#screen)" stroke="#312b55" stroke-width="3.1"/>
    """)
  private static let eye = svg("0 0 8.4 18.8", """
    <defs><linearGradient id="eye" x1=".4" y1="0" x2=".64" y2="1"><stop stop-color="#312b55"/><stop offset="1" stop-color="#4a4068"/></linearGradient></defs>
    <rect width="8.4" height="18.8" rx="4.2" fill="url(#eye)"/>
    """)
}
