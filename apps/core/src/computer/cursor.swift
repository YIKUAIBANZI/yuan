// 元自己的光标：一扇只画光标的透明小窗，贴在目标窗口的上一层，点不着、不抢焦点。主人的窗口盖住目标，也就盖住它。
// 助手每个动作跑一次就退，光标要一直在，所以单独常驻：server.ts 起它，从标准输入一行行收，到位了回一行。
import AppKit
import QuartzCore

// 不带位置的是元在看这扇窗、还没点哪儿：光标到窗里待着。
struct CursorOrder: Decodable { let x: Double?, y: Double?, window: Int; let press: Bool? }

final class CursorView: NSView {
  let arrow = CAShapeLayer(), ring = CAShapeLayer(), glow = CAGradientLayer()
  static let side: CGFloat = 116
  // 箭头尖在小窗正中，换算位置只差半个边长。
  override init(frame: NSRect) {
    super.init(frame: frame)
    wantsLayer = true
    let mid = Self.side / 2, tip = CGPoint(x: mid, y: mid)
    let path = CGMutablePath()
    path.addLines(between: [(0, 0), (0, -25), (6.4, -18.8), (18.1, -18.1)].map { CGPoint(x: $0.0, y: $0.1) })
    path.closeSubpath()
    // tokens.css 的 --brand 和深一档的 --brand-ink：箭头用深的，才不糊在自己的光里。
    let brand = NSColor(srgbRed: 0x7C / 255, green: 0x83 / 255, blue: 0xFD / 255, alpha: 1), ink = NSColor(srgbRed: 0x51 / 255, green: 0x58 / 255, blue: 0xD6 / 255, alpha: 1)
    arrow.path = path; arrow.position = tip
    arrow.fillColor = ink.cgColor; arrow.strokeColor = NSColor.white.cgColor
    arrow.lineWidth = 2.2; arrow.lineJoin = .round
    arrow.shadowColor = NSColor.black.cgColor; arrow.shadowOpacity = 0.28; arrow.shadowRadius = 3; arrow.shadowOffset = CGSize(width: 0, height: -1.5)
    ring.path = CGPath(ellipseIn: CGRect(x: -15, y: -15, width: 30, height: 30), transform: nil); ring.position = tip
    ring.fillColor = brand.withAlphaComponent(0.22).cgColor; ring.strokeColor = brand.cgColor; ring.lineWidth = 1.5; ring.opacity = 0
    // 箭头外面一圈慢慢明暗的光，扫一眼就找得到。
    glow.type = .radial; glow.startPoint = CGPoint(x: 0.5, y: 0.5); glow.endPoint = CGPoint(x: 1, y: 1)
    glow.colors = [0.6, 0.28, 0].map { brand.withAlphaComponent($0).cgColor }; glow.locations = [0, 0.45, 1]
    glow.bounds = CGRect(x: 0, y: 0, width: 90, height: 90); glow.position = CGPoint(x: mid + 8, y: mid - 11)
    layer?.addSublayer(glow); layer?.addSublayer(ring); layer?.addSublayer(arrow)
  }
  required init?(coder: NSCoder) { nil }
  func breathe() {
    for (key, low, high) in [("opacity", 0.65, 1.0), ("transform.scale", 0.82, 1.08)] {
      let a = CABasicAnimation(keyPath: key); a.fromValue = low; a.toValue = high; a.duration = 1.3
      a.autoreverses = true; a.repeatCount = .infinity; a.timingFunction = CAMediaTimingFunction(name: .easeInEaseOut)
      glow.add(a, forKey: key)
    }
  }
  func pressed() {
    func animate(_ layer: CALayer, _ key: String, _ values: [Double], _ seconds: Double) {
      let a = CAKeyframeAnimation(keyPath: key); a.values = values; a.duration = seconds; a.timingFunction = CAMediaTimingFunction(name: .easeOut)
      layer.add(a, forKey: key)
    }
    animate(arrow, "transform.scale", [1, 0.82, 1], 0.24)
    animate(ring, "transform.scale", [0.3, 1.1], 0.42); animate(ring, "opacity", [0.9, 0], 0.42)
  }
}

final class CursorPanel: NSPanel {
  let view = CursorView(frame: NSRect(x: 0, y: 0, width: CursorView.side, height: CursorView.side))
  private var target = 0, from = CGPoint.zero, to = CGPoint.zero, here = CGPoint.zero, clicked = false, began = 0.0, lasts = 0.0, order: CursorOrder?
  private var link: CADisplayLink?, idle: Timer?, pin: Timer?
  private var using: Set<pid_t> = [], rest: Timer?
  init() {
    super.init(contentRect: view.frame, styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
    contentView = view
    isOpaque = false; backgroundColor = .clear; hasShadow = false
    ignoresMouseEvents = true; hidesOnDeactivate = false; level = .normal
    collectionBehavior = [.transient, .ignoresCycle, .fullScreenAuxiliary]
    alphaValue = 0
  }
  override var canBecomeKey: Bool { false }
  // 光标贴着屏幕边时小窗会伸出去，不让系统往回推。
  override func constrainFrameRect(_ rect: NSRect, to screen: NSScreen?) -> NSRect { rect }

  // 系统窗口坐标左上角为原点，AppKit 左下角为原点，都以主屏为准。
  private func place(_ p: CGPoint) {
    here = p
    let top = NSScreen.screens[0].frame.maxY
    setFrameOrigin(NSPoint(x: p.x - CursorView.side / 2, y: top - p.y - CursorView.side / 2))
  }
  private func fade(_ alpha: Double) { NSAnimationContext.runAnimationGroup { $0.duration = 0.18; animator().alphaValue = alpha } }

  private func info(_ window: Int) -> [String: Any]? { (CGWindowListCopyWindowInfo([.optionIncludingWindow], CGWindowID(window)) as? [[String: Any]])?.first }

  /// 一分钟没再用，就把为它打开的无障碍开关关掉。
  private func use(_ window: Int) {
    if let pid = info(window)?[kCGWindowOwnerPID as String] as? pid_t { using.insert(pid) }
    rest?.invalidate()
    rest = Timer.scheduledTimer(withTimeInterval: 60, repeats: false) { [weak self] _ in self?.release() }
  }
  func release() { using.forEach(letSleep); using = [] }

  func go(_ o: CursorOrder) {
    use(o.window)
    let shown = alphaValue > 0
    if let x = o.x, let y = o.y { to = CGPoint(x: x, y: y); clicked = true }
    // 已经在这扇窗里了：原地待着，只是晚点再收。
    else if shown && target == o.window { return rested() }
    else if let b = info(o.window)?[kCGWindowBounds as String], let r = CGRect(dictionaryRepresentation: b as! CFDictionary) { to = CGPoint(x: r.midX, y: r.midY); clicked = false }
    else { return }
    idle?.invalidate(); order = o; target = o.window
    if !shown { place(CGPoint(x: to.x + 70, y: to.y + 50)) }
    from = here
    self.order(.above, relativeTo: target)
    if !shown { view.breathe(); fade(1) }
    let distance = hypot(to.x - from.x, to.y - from.y)
    began = CACurrentMediaTime(); lasts = distance < 1 ? 0 : min(0.5, 0.18 + distance / 2400)
    link?.invalidate()
    link = view.displayLink(target: self, selector: #selector(step)); link?.add(to: .main, forMode: .common)
    // 主人点了目标窗口，它会盖到光标上面；窗口没了光标也收起来。
    pin?.invalidate()
    pin = Timer.scheduledTimer(withTimeInterval: 0.3, repeats: true) { [weak self] _ in self?.follow() }
  }
  @objc private func step() {
    let t = lasts == 0 ? 1 : min(1, (CACurrentMediaTime() - began) / lasts)
    let eased = 1 - pow(1 - t, 3)
    // 走一点弧线，直着平移像是瞬移。
    let bow = sin(eased * .pi) * hypot(to.x - from.x, to.y - from.y) * 0.06
    let angle = atan2(to.y - from.y, to.x - from.x) + .pi / 2
    place(CGPoint(x: from.x + (to.x - from.x) * eased + cos(angle) * bow, y: from.y + (to.y - from.y) * eased + sin(angle) * bow))
    guard t >= 1 else { return }
    link?.invalidate(); link = nil
    if order?.press == true { view.pressed() }
    // 只有要点下去的在等这一声。
    if order?.x != nil { print("ok"); fflush(stdout) }
    rested()
  }
  private func rested() {
    guard link == nil else { return }
    idle?.invalidate()
    idle = Timer.scheduledTimer(withTimeInterval: 20, repeats: false) { [weak self] _ in self?.hide() }
  }
  private func follow() {
    guard info(target)?[kCGWindowIsOnscreen as String] as? Bool == true else { return hide() }
    self.order(.above, relativeTo: target)
  }
  // 光标收起来，就是元放手了：给目标的那份焦点这时才还，早还了刚点开的下拉、联想会跟着关掉。只看没点的没给过，别把主人正用着的窗口弄失焦。
  private func hide() {
    if clicked, let pid = info(target)?[kCGWindowOwnerPID as String] as? pid_t { focusInside(pid, CGWindowID(target), on: false) }
    pin?.invalidate(); idle?.invalidate(); fade(0); DispatchQueue.main.asyncAfter(deadline: .now() + 0.2) { if self.alphaValue == 0 { self.orderOut(nil) } }
  }
}

func runCursor() -> Never {
  let app = NSApplication.shared
  app.setActivationPolicy(.accessory)
  let panel = CursorPanel()
  Thread.detachNewThread {
    while let line = readLine() {
      guard let order = try? JSONDecoder().decode(CursorOrder.self, from: Data(line.utf8)) else { continue }
      DispatchQueue.main.async { panel.go(order) }
    }
    // 起它的服务退了，管道就断了。
    DispatchQueue.main.async { panel.release(); exit(0) }
  }
  app.run()
  exit(0)
}
