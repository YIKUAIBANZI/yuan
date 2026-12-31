// 电脑操控的小助手：查和要系统权限、列应用和浏览器；两条路操作一个应用，都在后台做，不动主人的鼠标、不换最前的应用。
// 无障碍树：读界面元素（tree），按路径点（press）、填字（set）。读不到的（微信这类）走截图加坐标：
// 截一扇窗口、按坐标点、贴字、按键，点之前能看坐标底下是什么。这里的坐标都是窗口里的点，左上角是 (0,0)；截图上的像素由 server.ts 换算。
// 截图、识字、比图、等界面画完在 look.swift，投递在 background.swift，元自己的光标在 cursor.swift，认浏览器在 browsers.swift。
// core 用 swiftc -O 编到 <dataDir>/run/computer-helper。用法：helper <动词> [bundle id] [参数…]，动词见最后几个 switch。
// 状态：verified 回读证实了；accepted 系统收下了，有没有生效要看界面；unknown、partial 说不准，不能重放。
import AppKit
import CryptoKit
import ApplicationServices
import ScreenCaptureKit

func fail(_ message: String) -> Never { FileHandle.standardError.write((message + "\n").data(using: .utf8)!); exit(1) }
func json(_ value: Any) { print(String(data: try! JSONSerialization.data(withJSONObject: value), encoding: .utf8)!) }
let args = CommandLine.arguments
// Playwright 起元自己那台浏览器时把助手当成 Chrome 来起：参数全是 Chrome 的，头一个就带横杠。
if args.count > 1, args[1].hasPrefix("--") { becomeChrome() }
guard args.count >= 2 else { fail("用法：helper <动词> [参数…]") }
let verb = args[1]

// 主人看得见的应用名：系统语言下的名字（计算器而不是 Calculator），去掉 .app。
// 命令行程序自己没有语言包，FileManager 给的是英文名；聚焦记的是主人那个语言的。
func appName(_ url: URL) -> String {
  let name = MDItemCreate(nil, url.path as CFString).flatMap { MDItemCopyAttribute($0, kMDItemDisplayName) as? String } ?? FileManager.default.displayName(atPath: url.path)
  return name.hasSuffix(".app") ? String(name.dropLast(4)) : name
}

// MARK: App icon
// 主人在访达里看到的那个图标，画成 128×128 像素的 PNG（不随屏幕倍率变）。
func iconPNG(_ path: String) -> Data? {
  guard let bitmap = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: 128, pixelsHigh: 128, bitsPerSample: 8, samplesPerPixel: 4,
    hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0) else { return nil }
  NSGraphicsContext.saveGraphicsState()
  defer { NSGraphicsContext.restoreGraphicsState() }
  NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: bitmap)
  NSWorkspace.shared.icon(forFile: path).draw(in: NSRect(x: 0, y: 0, width: 128, height: 128))
  return bitmap.representation(using: .png, properties: [:])
}
// MARK: End app icon

// MARK: Permission guide
enum ComputerPrivacy: String {
  case screen, accessibility
  var label: String { self == .screen ? "屏幕录制" : "辅助功能" }
  var settings: URL {
    let pane = self == .screen ? "Privacy_ScreenCapture" : "Privacy_Accessibility"
    return URL(string: "x-apple.systempreferences:com.apple.preference.security?\(pane)")!
  }
}

// 只认这次调用的祖先。另一个同名安装包、浏览器传来的路径均不能作为授权目标。
func yuanHost() -> NSRunningApplication? {
  var pid = getppid()
  for _ in 0..<8 {
    guard pid > 1 else { break }
    if let app = NSRunningApplication(processIdentifier: pid), app.bundleIdentifier == "cn.yikuaibanz.yuan",
       app.bundleURL?.pathExtension == "app" { return app }
    var info = proc_bsdinfo()
    let size = Int32(MemoryLayout<proc_bsdinfo>.size)
    guard proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &info, size) == size else { break }
    pid = pid_t(info.pbi_ppid)
  }
  return nil
}

final class YuanDragTile: NSView, NSDraggingSource {
  let url: URL
  let appIcon: NSImage
  init(_ url: URL) {
    self.url = url
    appIcon = NSImage(contentsOf: url.appendingPathComponent("Contents/Resources/Yuan.icns")) ?? NSWorkspace.shared.icon(forFile: url.path)
    super.init(frame: NSRect(x: 16, y: 47, width: 252, height: 60))

    let icon = NSImageView(frame: NSRect(x: 10, y: 8, width: 44, height: 44))
    icon.imageScaling = .scaleProportionallyUpOrDown
    icon.image = appIcon
    addSubview(icon)
    let name = NSTextField(labelWithString: "Yuan")
    name.font = .systemFont(ofSize: 17, weight: .semibold)
    name.sizeToFit()
    name.setFrameOrigin(NSPoint(x: 62, y: 20))
    addSubview(name)
    let drag = NSTextField(labelWithString: "拖到权限列表")
    drag.font = .systemFont(ofSize: 12, weight: .medium)
    drag.textColor = NSColor(name: nil) { $0.bestMatch(from: [.aqua, .darkAqua]) == .darkAqua ? NSColor(calibratedRed: 0.79, green: 0.78, blue: 1, alpha: 1) : NSColor(calibratedRed: 0.32, green: 0.28, blue: 0.75, alpha: 1) }
    drag.sizeToFit()
    drag.setFrameOrigin(NSPoint(x: 162, y: 22))
    addSubview(drag)
    setAccessibilityLabel("将 Yuan 拖到系统设置的权限列表")
  }
  required init?(coder: NSCoder) { nil }
  override func draw(_ dirtyRect: NSRect) {
    NSColor.systemIndigo.withAlphaComponent(0.13).setFill()
    NSBezierPath(roundedRect: bounds, xRadius: 13, yRadius: 13).fill()
  }
  var dragFile: NSURL { url as NSURL }
  override func hitTest(_ point: NSPoint) -> NSView? { frame.contains(point) ? self : nil }
  override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
  override var mouseDownCanMoveWindow: Bool { false }
  override func resetCursorRects() { addCursorRect(bounds, cursor: .openHand) }
  override func mouseDragged(with event: NSEvent) {
    let point = convert(event.locationInWindow, from: nil)
    let item = NSDraggingItem(pasteboardWriter: dragFile)
    item.setDraggingFrame(NSRect(x: point.x - 24, y: point.y - 24, width: 48, height: 48),
                          contents: appIcon)
    beginDraggingSession(with: [item], event: event, source: self)
  }
  func draggingSession(_ session: NSDraggingSession, sourceOperationMaskFor context: NSDraggingContext) -> NSDragOperation {
    context == .outsideApplication ? .copy : []
  }
}

final class YuanPermissionPanel: NSPanel {
  let target: URL
  init(_ privacy: ComputerPrivacy, _ url: URL) {
    target = url
    super.init(contentRect: NSRect(x: 0, y: 0, width: 284, height: 149),
               styleMask: [.titled, .closable, .nonactivatingPanel, .fullSizeContentView], backing: .buffered, defer: false)
    title = "Yuan · \(privacy.label)"
    titleVisibility = .hidden
    titlebarAppearsTransparent = true
    level = .floating
    hidesOnDeactivate = false
    isReleasedWhenClosed = false
    isMovableByWindowBackground = true
    collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .transient]
    for button in [NSWindow.ButtonType.miniaturizeButton, .zoomButton] { standardWindowButton(button)?.isHidden = true }
    let heading = NSTextField(labelWithString: "允许\(privacy.label)")
    heading.font = .systemFont(ofSize: 14, weight: .semibold)
    heading.sizeToFit()
    heading.setFrameOrigin(NSPoint(x: (284 - heading.frame.width) / 2, y: 118))
    contentView?.addSubview(heading)
    contentView?.addSubview(YuanDragTile(url))
    let hint = NSTextField(labelWithString: "已有「元」？直接打开开关")
    hint.font = .systemFont(ofSize: 12)
    hint.textColor = .secondaryLabelColor
    hint.sizeToFit()
    hint.setFrameOrigin(NSPoint(x: 17, y: 17))
    contentView?.addSubview(hint)
    let reveal = NSButton(title: "在访达显示", target: self, action: #selector(showInFinder))
    reveal.isBordered = false
    reveal.font = .systemFont(ofSize: 12)
    reveal.contentTintColor = .labelColor
    reveal.frame = NSRect(x: 194, y: 10, width: 80, height: 28)
    contentView?.addSubview(reveal)
    if let area = (NSScreen.screens.first { $0.frame.contains(NSEvent.mouseLocation) } ?? NSScreen.main)?.visibleFrame {
      setFrameOrigin(NSPoint(x: area.maxX - frame.width - 20, y: area.midY - frame.height / 2))
    }
  }
  @objc func dismissGuide(_ notification: Notification) { close() }
  @objc func showInFinder() { NSWorkspace.shared.activateFileViewerSelecting([target]) }
  override func close() { super.close(); NSApp.terminate(nil) }
}

func showGuide(_ privacy: ComputerPrivacy, host: NSRunningApplication) -> Never {
  guard let url = host.bundleURL else { fail("找不到元.app") }
  let app = NSApplication.shared
  app.setActivationPolicy(.accessory)
  let panel = YuanPermissionPanel(privacy, url)
  let center = DistributedNotificationCenter.default()
  let dismiss = Notification.Name("cn.yikuaibanz.yuan.dismissPermissionGuide")
  center.postNotificationName(dismiss, object: nil, userInfo: nil, deliverImmediately: true)
  center.addObserver(panel, selector: #selector(YuanPermissionPanel.dismissGuide(_:)), name: dismiss, object: nil, suspensionBehavior: .deliverImmediately)
  panel.orderFrontRegardless()
  _ = Timer.scheduledTimer(withTimeInterval: 1, repeats: true) { _ in
    if host.isTerminated || (privacy == .screen ? CGPreflightScreenCaptureAccess() : AXIsProcessTrusted()) { panel.close() }
  }
  _ = Timer.scheduledTimer(withTimeInterval: 180, repeats: false) { _ in panel.close() }
  app.run()
  center.removeObserver(panel)
  exit(0)
}
// MARK: End permission guide

switch verb {
case "status":
  json(["screen": CGPreflightScreenCaptureAccess(), "accessibility": AXIsProcessTrusted()])
  exit(0)
case "request":
  guard args.count == 3, let privacy = ComputerPrivacy(rawValue: args[2]) else { fail("不认识的权限") }
  if let host = yuanHost(), let executable = Bundle.main.executableURL {
    // 让请求立即返回，原设置页继续轮询真正执行工具的 helper。小窗不继承 RPC 的管道。
    let child = Process()
    child.executableURL = executable
    child.arguments = ["permission-guide", privacy.rawValue, String(host.processIdentifier)]
    child.standardInput = FileHandle.nullDevice
    child.standardOutput = FileHandle.nullDevice
    child.standardError = FileHandle.nullDevice
    try child.run()
  } else {
    // 终端自行启动的 core 不假定授权归属元.app，沿用系统原生请求。
    switch privacy {
    case .screen: _ = CGRequestScreenCaptureAccess()
    case .accessibility: _ = AXIsProcessTrustedWithOptions([kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary)
    }
  }
  guard NSWorkspace.shared.open(privacy.settings) else { fail("打不开系统设置，请前往隐私与安全性 → \(privacy.label)") }
  print("ok"); exit(0)
case "permission-guide":
  guard args.count == 4, let privacy = ComputerPrivacy(rawValue: args[2]), let pid = pid_t(args[3]),
        let host = NSRunningApplication(processIdentifier: pid), host.bundleIdentifier == "cn.yikuaibanz.yuan"
    else { fail("找不到正在运行的元.app") }
  showGuide(privacy, host: host)
case "apps":
  var seen: [String: [String: Any]] = [:]
  let home = FileManager.default.homeDirectoryForCurrentUser.path
  // 装在这几处的，往下多看一层（实用工具这类文件夹）。
  for root in ["/Applications", "\(home)/Applications", "/System/Applications"] {
    let top = (try? FileManager.default.contentsOfDirectory(atPath: root)) ?? []
    let found = top.flatMap { item -> [String] in
      if item.hasSuffix(".app") { return ["\(root)/\(item)"] }
      return ((try? FileManager.default.contentsOfDirectory(atPath: "\(root)/\(item)")) ?? []).filter { $0.hasSuffix(".app") }.map { "\(root)/\(item)/\($0)" }
    }
    for path in found {
      let url = URL(fileURLWithPath: path)
      guard let bundle = Bundle(url: url)?.bundleIdentifier, seen[bundle] == nil else { continue }
      seen[bundle] = ["name": appName(url), "bundle": bundle, "running": false]
    }
  }
  for app in NSWorkspace.shared.runningApplications where app.activationPolicy == .regular {
    guard let bundle = app.bundleIdentifier else { continue }
    seen[bundle] = ["name": seen[bundle]?["name"] ?? app.localizedName ?? bundle, "bundle": bundle, "running": true]
  }
  json(seen.values.sorted { ($0["name"] as! String).localizedStandardCompare($1["name"] as! String) == .orderedAscending })
  exit(0)
// 没装这个应用印 none，画好了印 ok。
case "icon":
  guard args.count == 4 else { fail("icon 要 bundle id 和输出路径") }
  guard let url = NSWorkspace.shared.urlForApplication(withBundleIdentifier: args[2]) else { print("none"); exit(0) }
  guard let png = iconPNG(url.path) else { fail("画不出图标") }
  try png.write(to: URL(fileURLWithPath: args[3]), options: .atomic)
  print("ok"); exit(0)
case "browsers":
  json(browsers(args.count > 2 ? args[2] : nil))
  exit(0)
case "cursor": runCursor()
case "keep":
  guard args.count == 3, let pid = pid_t(args[2]) else { fail("keep 要进程号") }
  keepBehind(pid)
case "name":
  guard args.count == 3 else { fail("name 要 bundle id") }
  print(NSWorkspace.shared.urlForApplication(withBundleIdentifier: args[2]).map(appName) ?? args[2])
  exit(0)
default: break
}

guard args.count >= 3 else { fail("\(verb) 要 bundle id") }
let bundle = args[2]
// 元自己那台浏览器和主人的 Chrome 是同一个包名；它是带自动化管道起的，点名应用时说的不是它。
func instances(_ bundle: String) -> [NSRunningApplication] {
  NSRunningApplication.runningApplications(withBundleIdentifier: bundle).filter { !launchArguments($0.processIdentifier).contains("--remote-debugging-pipe") }
}
if verb == "open" || verb == "front" {
  // open 在后台开，主人眼前的应用不换；front 才切过去。走 open 而不是 activate：窗口被关掉的应用要靠 reopen 事件才把主窗口开回来。
  // 带网址就在这个浏览器里新开一扇窗，不往主人正在看的窗口里塞标签页。
  // 再带上元自己上次开的那扇窗，就在那扇里换；换不了才另开，旧的那扇随后关掉。
  let url = args.count > 3 ? args[3] : ""
  if verb == "open" { keepFront(bundle) }
  let before = Set(instances(bundle).first.map { windows($0).map(\.id) } ?? [])
  let own = instances(bundle).first.flatMap { app in args.count > 4 && !args[4].isEmpty ? window(app, args[4]).map { (app, $0) } : nil }
  // 主人这会儿正看着这扇，就当它是他的了。
  let taken = own.map { app, win in frontPid() == app.processIdentifier && focusedWindow(app.processIdentifier).flatMap(windowID) == win.id } ?? false
  if let (app, win) = own, !taken, !ownerBusy(app, win) {
    wakeFully(app, bundle)
    if navigate(app, win, url) {
      waitLoaded(app, win, seconds: 8)
      json(["status": "verified", "window": Int(win.id)]); exit(0)
    }
  }
  if !url.isEmpty, !isChromium(bundle), let app = instances(bundle).first { newWindow(app); usleep(400_000) }
  let p = Process(); p.executableURL = URL(fileURLWithPath: "/usr/bin/open")
  // Chromium 再起一次会把参数转给已经开着的那个就退，正好落在主人平时用的那份资料里。
  p.arguments = (verb == "front" ? [] : ["-g"]) + (url.isEmpty ? ["-b", bundle] : isChromium(bundle) ? ["-n", "-b", bundle, "--args", "--new-window", url] : ["-b", bundle, url])
  let err = Pipe(); p.standardError = err
  try p.run(); p.waitUntilExit()
  guard p.terminationStatus == 0 else { fail("打不开 \(bundle)：本机没装这个应用") }
  // 等窗口出来再回，不然紧跟着的截图会说没有窗口。最多等 8 秒。
  for _ in 0..<40 {
    usleep(200_000)
    guard let app = instances(bundle).first else { continue }
    let now = windows(app)
    guard let win = url.isEmpty ? now.first : now.first(where: { !before.contains($0.id) }) ?? (isChromium(bundle) ? nil : now.first) else { continue }
    // front 还要等它真排到最前。
    if verb == "front" && frontPid() != app.processIdentifier { continue }
    if !url.isEmpty {
      wakeFully(app, bundle)
      waitLoaded(app, win, seconds: 8)
    }
    // 有的应用窗口出来以后才蹦到最前，多看半秒。
    if verb == "open" { usleep(500_000) }
    if let (app, old) = own, !taken, old.id != win.id { close(app, old) }
    json(["status": "verified", "window": Int(win.id)]); exit(0)
  }
  json(["status": "unknown"]); exit(0)
}
let found = instances(bundle)
guard found.count <= 1 else { fail("同一应用有多个实例，无法确认目标") }
let running = found.first

typealias Window = (id: CGWindowID, frame: CGRect)
func windows(_ app: NSRunningApplication) -> [Window] {
  let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
  var result: [Window] = []
  for w in list {
    guard (w[kCGWindowOwnerPID as String] as? pid_t) == app.processIdentifier, (w[kCGWindowLayer as String] as? Int) == 0,
          let id = w[kCGWindowNumber as String] as? CGWindowID, let bounds = w[kCGWindowBounds as String],
          let frame = CGRect(dictionaryRepresentation: bounds as! CFDictionary), frame.width >= 100, frame.height >= 100 else { continue }
    result.append((id, frame))
  }
  return result
}

// id 是窗口号，空的就是这个应用最前面那扇。
func window(_ app: NSRunningApplication, _ id: String = "") -> Window? { windows(app).first { id.isEmpty || String($0.id) == id } }
func windowOf(_ target: String) -> String { let parts = target.split(separator: ":"); return parts.count > 2 ? String(parts[2]) : "" }

/// 进程什么时候起的，问内核要：NSRunningApplication 的 launchDate 访达没有。
func startTime(_ pid: pid_t) -> Int {
  var mib = [CTL_KERN, KERN_PROC, KERN_PROC_PID, pid], info = kinfo_proc(), size = MemoryLayout<kinfo_proc>.stride
  guard sysctl(&mib, 4, &info, &size, nil, 0) == 0, size > 0 else { fail("应用已经退了") }
  return info.kp_proc.p_starttime.tv_sec * 1_000_000 + Int(info.kp_proc.p_starttime.tv_usec)
}
func sizeOf(_ w: Window) -> String { "\(Int(w.frame.width))x\(Int(w.frame.height))" }
// 坐标都是相对窗口的，窗口挪了位置照样点得准，所以只记大小。第三段是窗口号，server.ts 和 windowOf 按这个取。
func identity(_ app: NSRunningApplication, _ w: Window) -> String {
  "\(app.processIdentifier):\(startTime(app.processIdentifier)):\(w.id):\(sizeOf(w))"
}
/// 和当初看的那扇比，变的是什么；没变回 nil。
func drift(_ app: NSRunningApplication, _ target: String) -> String? {
  let was = target.split(separator: ":").map(String.init)
  guard was.count == 4 else { return "没认准是哪扇窗口" }
  guard was[0] == String(app.processIdentifier), was[1] == String(startTime(app.processIdentifier)) else { return "应用重开过" }
  guard let now = window(app, was[2]) else { return "原来那扇窗口没了，或者不在当前桌面" }
  return sizeOf(now) == was[3] ? nil : "窗口大小从 \(was[3]) 变成 \(sizeOf(now))"
}

func attribute(_ el: AXUIElement, _ key: String) -> CFTypeRef? {
  var value: CFTypeRef?
  guard AXUIElementCopyAttributeValue(el, key as CFString, &value) == .success else { return nil }
  return value
}

func frameOf(_ el: AXUIElement) -> CGRect? {
  guard let pos = attribute(el, kAXPositionAttribute), let size = attribute(el, kAXSizeAttribute),
        CFGetTypeID(pos) == AXValueGetTypeID(), CFGetTypeID(size) == AXValueGetTypeID() else { return nil }
  var frame = CGRect.zero
  guard AXValueGetValue(pos as! AXValue, .cgPoint, &frame.origin),
        AXValueGetValue(size as! AXValue, .cgSize, &frame.size) else { return nil }
  return frame
}
func axWindow(_ app: NSRunningApplication, _ win: Window) -> AXUIElement? {
  children(AXUIElementCreateApplication(app.processIdentifier), kAXWindowsAttribute).first { windowID($0) == win.id }
}
func locked() -> Bool { (CGSessionCopyCurrentDictionary() as? [String: Any])?["CGSSessionScreenIsLocked"] as? Bool == true }
// 系统的「打开」面板挡在这扇窗上：多半是它的子 sheet，在窗口列表里又单独算一扇、排在最前；有的应用开成独立窗口。
// 面板里点不准，也不该替主人在他的文件里翻，回这个让上面停手。没有面板回 nil。
func filePanel(_ app: NSRunningApplication, _ win: Window) -> [String: Any]? {
  func isPanel(_ el: AXUIElement) -> Bool { attribute(el, kAXIdentifierAttribute) as? String == "open-panel" }
  // sheet 的窗口号可能取不到，那就比位置大小。
  func isWin(_ el: AXUIElement) -> Bool { windowID(el) == win.id || frameOf(el) == win.frame }
  for el in children(AXUIElementCreateApplication(app.processIdentifier), kAXWindowsAttribute) {
    if isPanel(el) {
      if isWin(el) { return ["status": "file_panel"] }
    } else if let sheet = children(el).first(where: isPanel), windowID(el) == win.id || isWin(sheet) {
      return windowID(el).map { ["status": "file_panel", "window": Int($0)] } ?? ["status": "file_panel"]
    }
  }
  return nil
}
// 主人正用着同一个应用的另一扇窗：按键和坐标点击会改这个应用里谁有焦点，他手里的字就串了。按元素操作不受影响。
func ownerBusy(_ app: NSRunningApplication, _ win: Window) -> Bool {
  guard frontPid() == app.processIdentifier, let focused = focusedWindow(app.processIdentifier) else { return false }
  return windowID(focused) != win.id
}

// label 为空是读不出这里写着什么（微信这类、没名字的图标）：窗口还是认得准的，由闸门决定要不要问主人。
// 回 nil 只有一种意思：这个点、这个焦点不在目标窗口上。
func digest(_ text: String) -> String { Data(SHA256.hash(data: Data(text.utf8))).base64EncodedString() }
// 那个点上读不出元素时的指纹：只认得出窗口，里面换了内容也看不出来。
let BLIND = digest("window")
func probe(_ app: NSRunningApplication, _ win: Window, _ point: CGPoint?) -> [String: String]? {
  let root = AXUIElementCreateApplication(app.processIdentifier)
  func result(_ label: String, _ fingerprint: String) -> [String: String] { ["label": label, "target": identity(app, win), "fingerprint": fingerprint] }
  let blind = result("", BLIND)
  var hit: AXUIElement?
  if let point {
    guard win.frame.contains(point) else { return nil }
    guard AXUIElementCopyElementAtPosition(root, Float(point.x), Float(point.y), &hit) == .success else { return blind }
  } else if let focused = attribute(root, kAXFocusedUIElementAttribute) {
    hit = (focused as! AXUIElement)
  }
  guard let el = hit else { return blind }
  guard let expected = axWindow(app, win), let owner = attribute(el, kAXWindowAttribute) else { return blind }
  guard CFEqual(owner, expected) else { return nil }
  let words = [kAXTitleAttribute, kAXDescriptionAttribute, kAXValueAttribute, kAXHelpAttribute].compactMap { attribute(el, $0) as? String }.filter { !$0.isEmpty }
  let role = facts(el).role
  let named = !words.isEmpty || (point == nil && ["textbox", "searchbox", "combobox"].contains(role))
  // 输入框里已经写的字不算它的名字：草稿里有「付款」，接着粘贴不该当成花钱。
  let input = ["textbox", "searchbox", "combobox"].contains(role)
  let shown = input ? [kAXTitleAttribute, kAXDescriptionAttribute, kAXHelpAttribute].compactMap { attribute(el, $0) as? String }.filter { !$0.isEmpty } : words
  return result(named ? ([role] + shown).joined(separator: " ") : "",
    digest(([role] + words).joined(separator: " ") + String(describing: frameOf(el)?.offsetBy(dx: -win.frame.minX, dy: -win.frame.minY)) + (attribute(el, kAXIdentifierAttribute) as? String ?? "")))
}

/// 那个点（没给就是焦点）还是批的时候的那个。
func holds(_ app: NSRunningApplication, _ target: String, _ fingerprint: String, _ point: CGPoint?) -> Bool {
  guard drift(app, target) == nil, let win = window(app, windowOf(target)), let p = probe(app, win, point) else { return false }
  return p["fingerprint"] == fingerprint
}

/// 怎么点：哪个键、几下、按住什么。空的就是左键单击。
struct ClickWay: Decodable {
  var button: String?, count: Int?, hold: [String]?
  init(_ text: String) { self = text.isEmpty ? ClickWay() : try! JSONDecoder().decode(ClickWay.self, from: Data(text.utf8)) }
  init() {}
  var flags: CGEventFlags { flagsOf(hold ?? []) }
  /// 按住 ctrl 点左键，系统也当右键。
  var opensMenu: Bool { button == "right" || flags.contains(.maskControl) }
  func click(_ pointer: Pointer, _ point: CGPoint, still: () -> Bool) -> Bool {
    pointer.click(point, button: button == "right" ? .right : .left, count: count ?? 1, flags: flags, still: still)
  }
}
func flagsOf(_ hold: [String]) -> CGEventFlags {
  hold.reduce(into: CGEventFlags()) { $0.insert(["cmd": .maskCommand, "shift": .maskShift, "option": .maskAlternate, "ctrl": .maskControl][$1]!) }
}
/// 点完等界面画完；弹出了右键菜单就把菜单项带上（它是另一扇窗，截图里没有）。
func clicked(_ app: NSRunningApplication, _ win: Window, _ way: ClickWay, _ key: String) async -> [String: Any] {
  await settle(win)
  var out: [String: Any] = ["status": "accepted", key: "posted"]
  for _ in 0..<10 where way.opensMenu && out["menu"] == nil {
    if let items = contextItems(app, path: [])["items"] { out["menu"] = items } else { usleep(50_000) }
  }
  return out
}
/// 元素露在窗口里的那块的正中。滚到外面、被别的东西盖住的，那个点上是别人，回 nil。
func reach(_ app: NSRunningApplication, _ win: Window, _ el: AXUIElement) -> CGPoint? {
  guard let frame = frameOf(el)?.intersection(win.frame), !frame.isEmpty else { return nil }
  let point = CGPoint(x: frame.midX, y: frame.midY)
  var hit: AXUIElement?
  guard AXUIElementCopyElementAtPosition(AXUIElementCreateApplication(app.processIdentifier), Float(point.x), Float(point.y), &hit) == .success, let hit else { return point }
  // 点到的是它里面的字，或者只认得出外面那层，都算。
  func within(_ inner: AXUIElement, _ outer: AXUIElement) -> Bool {
    var at: AXUIElement? = inner
    for _ in 0..<60 { guard let now = at else { return false }; if CFEqual(now, outer) { return true }; at = attribute(now, kAXParentAttribute).map { $0 as! AXUIElement } }
    return false
  }
  return within(hit, el) || within(el, hit) ? point : nil
}
/// 按路径找元素。页面刚开时工具栏还在冒按钮，路径会挪：原处不是它了，就按角色和名字找，只有一个才认。
func locate(_ ax: AXUIElement, _ path: String, _ role: String, _ name: String) -> AXUIElement? {
  func same(_ el: AXUIElement) -> Bool { let f = facts(el); return f.role == role && f.name == name }
  if let there = element(ax, path), same(there) { return there }
  visited = 0
  let alike = name.isEmpty ? [] : walk(ax, "w0", DEPTH_MAX).filter { $0["role"] as? String == role && $0["name"] as? String == name }
  return alike.count == 1 ? element(ax, alike[0]["ref"] as! String).flatMap { same($0) ? $0 : nil } : nil
}

if verb == "probe" {
  guard args.count == 4 || args.count == 6, let app = running, let win = window(app, args[3]) else { exit(0) }
  if filePanel(app, win) != nil { json(["panel": true]); exit(0) }
  var point: CGPoint?
  if args.count == 6, let x = Double(args[4]), let y = Double(args[5]) { point = CGPoint(x: win.frame.minX + x, y: win.frame.minY + y) }
  // 看焦点之前先让这扇窗在应用里拿到焦点，后面的字和按键才落得进它。
  else { focusInside(app.processIdentifier, win.id) }
  if let p = probe(app, win, point) { json(p) }
  exit(0)
}

// 顶层代码按顺序初始化，这些常量要写在用它们的代码前面。算「能操作」的动作；AXShowMenu 很多纯文字也有，不算。
let ACTS: Set<String> = [kAXPressAction, kAXConfirmAction, kAXIncrementAction, kAXDecrementAction, kAXPickAction]
let INPUTS: Set<String> = ["textbox", "searchbox", "combobox"]
// 大应用的树能上万个元素，全走要好几秒；走到这么多就停。
let VISIT_MAX = 4000
let DEPTH_MAX = 60
var visited = 0
// 没有截屏权限、看不出界面画没画完时等这么久；贴字也要等这么久，目标才读得到剪贴板。
let SETTLE: UInt32 = 300_000
// 窗口在同一个桌面上被挡住、在后台都行；窗口在别的桌面时系统不给窗口（回空）。
// 路径是 w<窗口下标>.<子节点下标>…：助手不留状态，每次从应用现走一遍；按路径动手前核对角色和名字，界面变了就不动。
if ["tree", "press", "set"].contains(verb) {
  needInput()
  guard let app = running else { fail("\(bundle) 没在运行，先 open_app") }
  wakeFully(app, bundle)
  let expected = verb == "tree" ? args.count > 4 ? args[4] : "" : args.last!
  if !expected.isEmpty, let why = drift(app, expected) { fail("\(why)，先 ui_tree") }
  let chosen = verb == "tree" ? args.count > 5 ? args[5] : "" : windowOf(expected)
  guard let win = window(app, chosen) else {
    if verb == "tree" && chosen.isEmpty { json(["nodes": [], "cut": false]); exit(0) }
    fail("这扇窗口没了，或者不在当前桌面")
  }
  if let panel = filePanel(app, win) { json(panel); exit(0) }
  keepFront(bundle, window: win.id)
  let target = identity(app, win)
  guard let ax = axWindow(app, win) else {
    // 锁屏时系统把每个应用的窗口元素都收走，截图和按坐标点还能用。
    fail(locked() ? "屏幕锁着，系统不给界面元素，弹出来的文件选择框也认不出来。能用 screenshot 看图，看到选择框就别再点；要主人解锁的照实说" : "无法唯一确认目标窗口")
  }
  func unchanged() -> Bool { drift(app, target) == nil }
  if verb == "tree" {
    guard args.count == 6 else { fail("tree 要元素、窗口和窗口号") }
    if args[3].isEmpty, pageURL(bundle, ax) != nil { waitLoaded(app, win, seconds: 2) }
    let path = args[3].isEmpty ? "w0" : args[3]
    guard let el = element(ax, path) else { fail("界面变了，先 ui_tree") }
    let nodes = walk(el, path, DEPTH_MAX)
    if let why = drift(app, target) { fail("读界面的时候\(why)，再读一次") }
    json(["nodes": nodes, "target": target, "cut": visited >= VISIT_MAX, "window": Int(win.id), "page": pageURL(bundle, ax) ?? ""]); exit(0)
  }
  guard args.count == (verb == "press" ? 8 : 9) else { fail("\(verb) 的参数不对") }
  guard let el = locate(ax, args[3], args[4], args[5]) else { fail("界面变了，先 ui_tree") }
  let f = facts(el)
  let acts = actions(el)
  guard f.role == args[4], f.name == args[5], unchanged() else { fail("界面变了，先 ui_tree") }
  // 滑块、步进器只有加和减：点它的正中等于乱改数值。
  let adjustable = acts.contains(kAXIncrementAction) || acts.contains(kAXDecrementAction)
  if verb == "press", !args[6].isEmpty {
    let way = ClickWay(args[6])
    if ownerBusy(app, win) { fail("主人正在用这个应用的另一扇窗，右键、双击会串过去，等他用完") }
    guard let point = reach(app, win, el) else { fail("这个元素没露出来，先滚到看得见") }
    focusInside(app.processIdentifier, win.id)
    guard way.click(Pointer(pid: app.processIdentifier, window: win.id, frame: win.frame), point, still: { unchanged() && facts(el).name == f.name }) else { fail("界面变了，先 ui_tree") }
    json(await clicked(app, win, way, "press")); exit(0)
  }
  if verb == "press" {
    if adjustable, Set(acts).isDisjoint(with: [kAXPressAction, kAXConfirmAction, kAXPickAction]), !INPUTS.contains(f.role) { fail("这是调数值的，点它会乱改：用 type_into 填想要的数值") }
    // 输入区没有「按下」的，点它就是把焦点给它；别的没有「按下」的按坐标点一下，只给焦点等于没点。
    guard acts.contains(kAXPressAction) || INPUTS.contains(f.role) && AXUIElementSetAttributeValue(el, kAXFocusedAttribute as CFString, kCFBooleanTrue) == .success else {
      guard let frame = frameOf(el)?.intersection(win.frame), !frame.isEmpty, !ownerBusy(app, win) else { fail("这个元素不能点") }
      focusInside(app.processIdentifier, win.id)
      _ = Pointer(pid: app.processIdentifier, window: win.id, frame: win.frame).click(CGPoint(x: frame.midX, y: frame.midY)) { true }
      await settle(win)
      json(["status": "accepted", "press": "posted"]); exit(0)
    }
    let err = acts.contains(kAXPressAction) ? AXUIElementPerformAction(el, kAXPressAction as CFString) : .success
    let accepted = err == .success
    if accepted { await settle(win) }
    json(["status": accepted ? "accepted" : err == .cannotComplete ? "unknown" : "rejected",
          "press": accepted ? "accepted" : "error \(err.rawValue)", "readable": attribute(el, kAXRoleAttribute) != nil])
    exit(0)
  }
  var settable: DarwinBoolean = false
  AXUIElementIsAttributeSettable(el, kAXValueAttribute as CFString, &settable)
  if adjustable, let before = attribute(el, kAXValueAttribute) as? NSNumber {
    guard let wanted = Double(args[6]) else { fail("这里只能填数值，现在是 \(before)") }
    let low = attribute(el, kAXMinValueAttribute) as? NSNumber, high = attribute(el, kAXMaxValueAttribute) as? NSNumber
    if let low, let high, wanted < low.doubleValue || wanted > high.doubleValue { fail("超出范围，只能填 \(low) 到 \(high)") }
    func reached(_ now: NSNumber) -> Bool { abs(now.doubleValue - wanted) < 1e-4 * max(1, abs(wanted)) }
    if settable.boolValue {
      let err = AXUIElementSetAttributeValue(el, kAXValueAttribute as CFString, NSNumber(value: wanted))
      guard err == .success else { fail("系统没收下这个数值（\(err.rawValue)）") }
    } else {
      // 步进器的值不让直接写，一格一格按过去；一格跨过了头就停在那儿。
      let up = wanted > before.doubleValue
      for _ in 0..<200 {
        guard let now = attribute(el, kAXValueAttribute) as? NSNumber, !reached(now), (wanted > now.doubleValue) == up,
              AXUIElementPerformAction(el, (up ? kAXIncrementAction : kAXDecrementAction) as CFString) == .success,
              attribute(el, kAXValueAttribute) as? NSNumber != now else { break }
      }
    }
    await settle(win)
    guard let now = attribute(el, kAXValueAttribute) as? NSNumber else { json(["status": "unknown", "set": "unverified"]); exit(0) }
    // 有刻度的会停在最近的一格：照实说停在哪。
    if !reached(now), now == before { fail("数值没动，还是 \(now)") }
    json(["status": reached(now) ? "verified" : "accepted", "set": reached(now) ? "verified" : "snapped", "value": now]); exit(0)
  }
  guard settable.boolValue else { fail("这个元素的内容改不了") }
  let written = writeValue(args[6], submit: args[7] == "1",
    set: { AXUIElementSetAttributeValue(el, kAXValueAttribute as CFString, args[6] as CFString) },
    read: { attribute(el, kAXValueAttribute) as? String },
    supports: { actions(el).contains(kAXConfirmAction) }, unchanged: unchanged,
    confirm: { AXUIElementPerformAction(el, kAXConfirmAction as CFString) })
  await settle(win)
  json(written)
  exit(0)
}

guard let app = running else { fail("\(bundle) 没在运行，先 open_app") }
// 这个应用的每一扇，连收起来的和在别的桌面的。看不见的里面混着应用自己藏着用的，没标题又不在无障碍名单里的不列。
if verb == "windows" {
  let list = CGWindowListCopyWindowInfo([.optionAll, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
  let known = Dictionary(children(AXUIElementCreateApplication(app.processIdentifier), kAXWindowsAttribute).compactMap { el in windowID(el).map { ($0, el) } }) { a, _ in a }
  let front = window(app)?.id
  json(list.compactMap { w -> [String: Any]? in
    guard w[kCGWindowOwnerPID as String] as? pid_t == app.processIdentifier, w[kCGWindowLayer as String] as? Int == 0,
          let id = w[kCGWindowNumber as String] as? CGWindowID, let bounds = w[kCGWindowBounds as String],
          let frame = CGRect(dictionaryRepresentation: bounds as! CFDictionary), frame.width >= 100, frame.height >= 100 else { return nil }
    let onscreen = w[kCGWindowIsOnscreen as String] as? Bool ?? false
    let title = known[id].flatMap { attribute($0, kAXTitleAttribute) as? String } ?? w[kCGWindowName as String] as? String ?? ""
    guard onscreen || known[id] != nil || !title.isEmpty else { return nil }
    return ["window": Int(id), "title": title, "size": sizeOf((id, frame)), "onscreen": onscreen,
            "minimized": known[id].flatMap { attribute($0, kAXMinimizedAttribute) as? Bool } ?? false, "front": id == front]
  })
  exit(0)
}
// 菜单栏和右键菜单。路径是标题的 JSON 数组；右键菜单开着的时候这个应用不管别的，用完要关。
if ["menu", "menu-pick", "context", "context-pick", "context-close"].contains(verb) {
  needInput()
  if verb == "context-close" {
    contextClose(app)
    for _ in 0..<25 where contextItems(app, path: [])["items"] != nil { usleep(20_000) }
    json(["status": "accepted"]); exit(0)
  }
  guard args.count == 6, let path = try? JSONDecoder().decode([String].self, from: Data(args[3].utf8)) else { fail("\(verb) 要路径、窗口和窗口号") }
  if !args[4].isEmpty, let why = drift(app, args[4]) { fail("\(why)，先重新看界面") }
  // 没开窗口的应用菜单照样能用（访达关光了窗口还能新建）。
  let win = window(app, args[4].isEmpty ? args[5] : windowOf(args[4]))
  if let win, let panel = filePanel(app, win) { json(panel); exit(0) }
  if let win, ownerBusy(app, win) { fail("主人正在用这个应用的另一扇窗，菜单会作用到他那扇，等他用完") }
  keepFront(bundle, window: win?.id)
  let out = verb == "menu" ? menuItems(app, window: win?.id, path: path) : verb == "menu-pick" ? menuPick(app, window: win?.id, path: path)
    : verb == "context" ? contextItems(app, path: path) : contextPick(app, path: path)
  if out["status"] as? String == "accepted" { if let win { await settle(win) } else { usleep(SETTLE) } }
  json(out); exit(0)
}
// 拖。两端各说在哪个应用、哪扇窗：给坐标的（窗口里的点）带指纹和当时的截图，给元素的带路径、角色、名字。
struct DragSpec: Decodable {
  struct Point: Decodable { let x: Double, y: Double }
  struct End: Decodable { let bundle: String, target: String; let x: Double?, y: Double?, fingerprint: String?, shot: String?; let path: String?, role: String?, name: String? }
  let from: End, to: End
  var via: [Point]?, hold: [String]?, holdMs: Int?, mouse: Bool?
}
if verb == "drag" {
  needInput()
  let spec = try JSONDecoder().decode(DragSpec.self, from: Data(args[3].utf8))
  func resolve(_ end: DragSpec.End, _ which: String) async -> (end: DragEnd, win: Window, still: () -> Bool) {
    let running = instances(end.bundle)
    guard running.count == 1 else { fail("\(which)的应用没在运行，或者开了好几个") }
    let app = running[0]
    wakeFully(app, end.bundle)
    if let why = drift(app, end.target) { fail("\(which)：\(why)，先重新看界面") }
    let win = window(app, windowOf(end.target))!
    if let panel = filePanel(app, win) { json(panel); exit(0) }
    if ownerBusy(app, win) { fail("主人正在用\(which)那个应用的另一扇窗，拖会串过去，等他用完") }
    keepFront(end.bundle, window: win.id)
    if let x = end.x, let y = end.y {
      let point = CGPoint(x: win.frame.minX + x, y: win.frame.minY + y), fingerprint = end.fingerprint ?? ""
      if fingerprint == BLIND, let shot = end.shot, let why = await moved(win, since: shot, at: CGPoint(x: x, y: y)) { fail("\(which)：\(why)") }
      return (DragEnd(point: point, pid: app.processIdentifier, window: win.id), win, { holds(app, end.target, fingerprint, point) })
    }
    guard let ax = axWindow(app, win), let el = locate(ax, end.path ?? "", end.role ?? "", end.name ?? "") else { fail("\(which)：界面变了，先 ui_tree") }
    guard let point = reach(app, win, el) else { fail("\(which)那个元素没露出来，先滚到看得见") }
    return (DragEnd(point: point, pid: app.processIdentifier, window: win.id), win, { drift(app, end.target) == nil && reach(app, win, el) == point })
  }
  let from = await resolve(spec.from, "起点"), to = await resolve(spec.to, "终点")
  focusInside(from.end.pid, from.end.window)
  let via = (spec.via ?? []).map { CGPoint(x: from.win.frame.minX + $0.x, y: from.win.frame.minY + $0.y) }
  let out = drag(from: from.end, to: to.end, fromFrame: from.win.frame, via: via, flags: flagsOf(spec.hold ?? []), holdMs: spec.holdMs ?? 120, mouse: spec.mouse ?? false) { from.still() && to.still() }
  if out["status"] as? String == "accepted" { await settle(to.win) }
  json(out); exit(0)
}
// 截图点名要哪扇；动作认绑定好的那扇，主人这会儿换了哪扇在前都不影响。
let bound = verb == "shot" ? "" : ["scroll", "zoom"].contains(verb) ? args.last! : args[args.count - 2]
if !bound.isEmpty, let why = drift(app, bound) { fail("\(why)，先重新看界面") }
guard let win = window(app, verb == "shot" ? args.count > 4 ? args[4] : "" : windowOf(bound)) else { fail("这扇窗口没了，或者不在当前桌面") }
if let panel = filePanel(app, win) { json(panel); exit(0) }
keepFront(bundle, window: win.id)
let pointer = Pointer(pid: app.processIdentifier, window: win.id, frame: win.frame)
func matches(_ point: CGPoint? = nil) -> Bool { holds(app, bound, args.last!, point) }
func needQuiet() { if ownerBusy(app, win) { fail("主人正在用这个应用的另一扇窗，按坐标点和按键会串过去：改用 ui_tree 加 click_element、type_into，或者等他用完") } }
let source = CGEventSource(stateID: .hidSystemState)
let keycodes: [String: CGKeyCode] = [
  "a": 0, "s": 1, "d": 2, "f": 3, "h": 4, "g": 5, "z": 6, "x": 7, "c": 8, "v": 9, "b": 11, "q": 12, "w": 13, "e": 14, "r": 15, "y": 16, "t": 17,
  "1": 18, "2": 19, "3": 20, "4": 21, "6": 22, "5": 23, "=": 24, "9": 25, "7": 26, "-": 27, "8": 28, "0": 29, "]": 30, "o": 31, "u": 32, "[": 33,
  "i": 34, "p": 35, "l": 37, "j": 38, "'": 39, "k": 40, ";": 41, "\\": 42, ",": 43, "/": 44, "n": 45, "m": 46, ".": 47, "`": 50,
  "return": 36, "enter": 36, "tab": 48, "space": 49, "delete": 51, "escape": 53, "esc": 53, "forwarddelete": 117,
  "home": 115, "end": 119, "pageup": 116, "pagedown": 121, "left": 123, "right": 124, "down": 125, "up": 126]
// 要按 shift 才出来的符号：写符号本身就行，助手自己带上 shift。
let shifted: [String: String] = ["!": "1", "@": "2", "#": "3", "$": "4", "%": "5", "^": "6", "&": "7", "*": "8", "(": "9", ")": "0",
  "_": "-", "+": "=", "{": "[", "}": "]", "|": "\\", ":": ";", "\"": "'", "<": ",", ">": ".", "?": "/", "~": "`"]
func press(_ combo: String) {
  // 「+」本身也是键：末尾的 + 是键不是分隔符（「+」「cmd++」）。
  let lower = combo.lowercased(), plus = lower.hasSuffix("+")
  let parts = (plus ? String(lower.dropLast()) : lower).split(separator: "+").map(String.init) + (plus ? ["+"] : [])
  guard let last = parts.last, let code = keycodes[shifted[last] ?? last] else { fail("不认识的按键：\(combo)") }
  var flags: CGEventFlags = shifted[last] == nil ? [] : .maskShift
  for m in parts.dropLast() {
    switch m { case "cmd": flags.insert(.maskCommand); case "shift": flags.insert(.maskShift); case "option", "alt": flags.insert(.maskAlternate); case "ctrl": flags.insert(.maskControl)
    default: fail("不认识的修饰键：\(m)") }
  }
  for down in [true, false] {
    let e = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: down); e?.flags = flags; e?.postToPid(app.processIdentifier); usleep(30_000)
  }
}
// 没有辅助功能权限时系统把按键和点击悄悄吞掉，不报错；先查，照实说。
func needScreen() { if !CGPreflightScreenCaptureAccess() { fail("没有屏幕录制权限：请主人在设置 → 电脑操控里授权") } }
func needInput() { if !AXIsProcessTrusted() { fail("没有辅助功能权限：请主人在设置 → 电脑操控里授权") } }

switch verb {
// 带上一张图（before）就顺便比一比这一步之后变没变。
case "shot":
  guard args.count == 6 else { fail("shot 要输出路径、窗口和上一张图") }
  needScreen()
  let target = identity(app, win)
  var out: [String: Any] = ["origin": [Int(win.frame.minX), Int(win.frame.minY)], "target": target, "window": Int(win.id),
                            "page": axWindow(app, win).flatMap { pageURL(bundle, $0) } ?? ""]
  do {
    let camera = try await Camera(win)
    var full = try await camera.full(), image = camera.shown(full)
    let scale = Double(image.width) / win.frame.width
    out["size"] = "\(image.width)x\(image.height)"; out["scale"] = scale
    if let before = readPNG(args[5]) {
      var d = compare(before, image, scale: scale)
      // 慢的应用要过一会儿才有动静：说没变之前再看一次。
      if !d.changed {
        usleep(700_000)
        full = try await camera.full(); image = camera.shown(full)
        d = compare(before, image, scale: scale)
      }
      out["changed"] = d.changed; out["share"] = d.share
    }
    do { out["words"] = try recognize(full).map { ["text": $0.text, "x": Int($0.x * Double(image.width)), "y": Int($0.y * Double(image.height))] } }
    catch { out["wordsError"] = error.localizedDescription }
    if let why = drift(app, target) { fail("截图的时候\(why)，再截一次") }
    try writePNG(image, args[3])
  } catch { fail("截图失败：\(error.localizedDescription)") }
  json(out)
case "zoom":
  guard args.count == 9, let x = Double(args[4]), let y = Double(args[5]), let width = Double(args[6]), let height = Double(args[7]) else { fail("zoom 要输出路径、x、y、宽、高和窗口") }
  needScreen()
  let area = CGRect(x: x, y: y, width: width, height: height).intersection(CGRect(origin: .zero, size: win.frame.size))
  guard area.width >= 1, area.height >= 1 else { fail("这一块不在窗口里") }
  do {
    let camera = try await Camera(win), full = try await camera.full(), scale = Double(full.width) / win.frame.width
    guard let part = full.cropping(to: area.applying(CGAffineTransform(scaleX: scale, y: scale)).integral) else { fail("这一块不在窗口里") }
    let fit = fitted(CGSize(width: part.width, height: part.height), 1), image = resized(part, fit.width, fit.height)
    try writePNG(image, args[3])
    json(["size": "\(image.width)x\(image.height)", "window": Int(win.id), "page": axWindow(app, win).flatMap { pageURL(bundle, $0) } ?? ""])
  } catch { fail("截图失败：\(error.localizedDescription)") }
case "click":
  guard args.count == 9, let x = Double(args[3]), let y = Double(args[4]) else { fail("click 要 x、y、当时的截图、怎么点、窗口和指纹") }
  needInput()
  needQuiet()
  let point = CGPoint(x: win.frame.minX + x, y: win.frame.minY + y)
  // 读不出元素的地方，窗口没变不等于内容没变（来一条新消息，整个列表往下挪一行）：和截图上那一块比。
  // 要在给它焦点之前比，拿到焦点选中的那行会换颜色。
  if args.last == BLIND, let why = await moved(win, since: args[5], at: CGPoint(x: x, y: y)) { fail(why) }
  let way = ClickWay(args[6])
  focusInside(app.processIdentifier, win.id)
  guard matches(point), way.click(pointer, point, still: { matches(point) }) else { fail("那个位置的元素变了，没有点，先重新 screenshot") }
  json(await clicked(app, win, way, "click"))
case "type":
  guard args.count == 6 else { fail("type 要文字") }
  needInput()
  needQuiet()
  focusInside(app.processIdentifier, win.id)
  guard matches() else { fail("无法确认焦点") }
  let result = paste(.general, args[3], ready: { matches() }) {
    press("cmd+v"); usleep(SETTLE)
    return true
  }
  // 主人剪贴板里是还原不了的东西（从 Xcode、微信复制的常这样）：不碰它，把字当按键送进去。带换行的不行，聊天框里等于按了发送。
  if result == "unsupported", !args[3].unicodeScalars.contains(where: { $0.properties.generalCategory == .control }) {
    for part in typedParts(args[3]) {
      for down in [true, false] {
        let e = CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: down); e?.flags = []
        e?.keyboardSetUnicodeString(stringLength: part.count, unicodeString: part); e?.postToPid(app.processIdentifier); usleep(10_000)
      }
    }
    await settle(win)
    json(["status": "accepted", "clipboard": "untouched"]); exit(0)
  }
  await settle(win)
  json(["status": ["unsupported", "cancelled"].contains(result) ? "blocked" : result == "restored" ? "accepted" : "unknown", "clipboard": result])
case "key":
  guard args.count == 6 else { fail("key 要按键") }
  needInput()
  needQuiet()
  focusInside(app.processIdentifier, win.id)
  guard matches() else { fail("无法确认焦点") }
  press(args[3]); await settle(win)
  json(["status": "accepted", "key": "posted"])
case "scroll":
  guard args.count == 9, let pages = Double(args[4]) else { fail("scroll 要方向、几屏、x、y、元素、窗口") }
  needInput()
  var point = CGPoint(x: win.frame.midX, y: win.frame.midY)
  if let x = Double(args[5]), let y = Double(args[6]) { point = CGPoint(x: win.frame.minX + x, y: win.frame.minY + y) }
  if !args[7].isEmpty {
    guard let ax = axWindow(app, win), let el = element(ax, args[7]), let frame = frameOf(el) else { fail("界面变了，先 ui_tree") }
    let seen = frame.intersection(win.frame)
    guard !seen.isEmpty else { fail("这个元素不在窗口里") }
    point = CGPoint(x: seen.midX, y: seen.midY)
  }
  guard win.frame.contains(point) else { fail("这个位置不在窗口里") }
  // 一屏留两成重叠，分几下滚，列表才来得及加载。
  let sideways = ["left", "right"].contains(args[3]), sign: Int32 = ["up", "left"].contains(args[3]) ? 1 : -1
  let distance = Int32((sideways ? win.frame.width : win.frame.height) * 0.8 * pages) * sign
  pointer.scroll(point, pixels: sideways ? 0 : distance, dx: sideways ? distance : 0)
  await settle(win)
  json(["status": "accepted", "scroll": "posted"])
default: fail("不认识的动作：\(verb)")
}

func children(_ el: AXUIElement, _ attr: String = kAXChildrenAttribute) -> [AXUIElement] {
  var value: CFTypeRef?
  guard AXUIElementCopyAttributeValue(el, attr as CFString, &value) == .success else { return [] }
  return value as? [AXUIElement] ?? []
}
func actions(_ el: AXUIElement) -> [String] {
  var names: CFArray?
  guard AXUIElementCopyActionNames(el, &names) == .success else { return [] }
  return names as? [String] ?? []
}
// 角色照 Playwright 快照的词，地板闸门认的是 button、link、textbox、searchbox、combobox；其余去掉 AX 转小写。
func facts(_ el: AXUIElement) -> (role: String, name: String, value: String) {
  var out: CFArray?
  let keys = [kAXRoleAttribute, kAXSubroleAttribute, kAXTitleAttribute, kAXDescriptionAttribute, kAXValueAttribute] as CFArray
  AXUIElementCopyMultipleAttributeValues(el, keys, AXCopyMultipleAttributeOptions(rawValue: 0), &out)
  let v = out as? [Any] ?? []
  func text(_ i: Int) -> String {
    guard i < v.count else { return "" }
    if let s = v[i] as? String { return s }
    if let n = v[i] as? NSNumber { return n.stringValue }
    return ""
  }
  let raw = text(0)
  let role = text(1) == "AXSearchField" ? "searchbox" : ["AXButton": "button", "AXLink": "link", "AXTextField": "textbox", "AXTextArea": "textbox", "AXComboBox": "combobox"][raw]
    ?? (raw.hasPrefix("AX") ? String(raw.dropFirst(2)) : raw).lowercased()
  let name = text(2).isEmpty ? text(3) : text(2)
  let value = text(4).split(whereSeparator: \.isNewline).joined(separator: " ")
  return (role, name, value == name ? "" : String(value.prefix(200)))
}
func element(_ root: AXUIElement, _ path: String) -> AXUIElement? {
  let parts = path.split(separator: ".")
  guard let first = parts.first, first.hasPrefix("w"), let w = Int(first.dropFirst()) else { return nil }
  guard w == 0 else { return nil }
  var at = root
  for p in parts.dropFirst() {
    let el = children(at)
    guard let i = Int(p), i >= 0, i < el.count else { return nil }
    at = el[i]
  }
  return at
}
// 只留有用的：能操作的、带字的；没名字的容器只在底下分了两支以上时留一行，其余折叠掉。深度是相对这个元素的。
func walk(_ el: AXUIElement, _ path: String, _ depth: Int) -> [[String: Any]] {
  visited += 1
  let f = facts(el)
  var kids: [[[String: Any]]] = []
  if depth > 0 {
    for (i, c) in children(el).enumerated() where visited < VISIT_MAX {
      let k = walk(c, "\(path).\(i)", depth - 1)
      if !k.isEmpty { kids.append(k) }
    }
  }
  let act = !Set(actions(el)).isDisjoint(with: ACTS) || INPUTS.contains(f.role)
  let below = kids.flatMap { $0 }
  guard act || !f.name.isEmpty || !f.value.isEmpty || kids.count >= 2 else { return below }
  // at 是元素正中在屏幕上的位置，元的光标往那儿走。
  let at = act ? frameOf(el).map { [Int($0.midX), Int($0.midY)] } ?? [] : []
  return [["d": 0, "ref": path, "role": f.role, "name": f.name, "value": f.value, "act": act, "at": at]] + below.map { n in var n = n; n["d"] = n["d"] as! Int + 1; return n }
}

// MARK: Pasteboard
typealias Backup = [[NSPasteboard.PasteboardType: Data]]
func materialize(_ board: NSPasteboard) -> Backup? {
  let supported: Set<NSPasteboard.PasteboardType> = [.string, .rtf, .rtfd, .html, .png, .tiff, .pdf, .init("public.url"), .init("public.utf16-external-plain-text"),
    .init("org.nspasteboard.ConcealedType"), .init("org.nspasteboard.TransientType"), .init("org.nspasteboard.AutoGeneratedType")]
  guard let items = board.pasteboardItems else { return nil }
  var saved: Backup = []
  for item in items {
    let types = item.types
    guard !types.isEmpty, supported.isSuperset(of: types) else { return nil }
    var copy: [NSPasteboard.PasteboardType: Data] = [:]
    for type in types {
      guard let data = item.data(forType: type) else { return nil }
      copy[type] = data
    }
    guard item.types == types else { return nil }
    saved.append(copy)
  }
  return saved
}

func paste(_ board: NSPasteboard, _ text: String, ready: () -> Bool = { true }, deliver: () -> Bool) -> String {
  let before = board.changeCount
  guard let saved = materialize(board) else { return "unsupported" }
  var copies: [NSPasteboardItem] = []
  for values in saved {
    let item = NSPasteboardItem()
    for (type, data) in values where !item.setData(data, forType: type) { return "unsupported" }
    copies.append(item)
  }
  guard before == board.changeCount else { return "cancelled" }
  let owned = board.clearContents()
  guard board.changeCount == owned else { return "changed" }
  let written = board.setString(text, forType: .string)
  guard board.changeCount == owned else { return "changed" }
  // AX 复核可能阻塞。复核期间若主人复制过，不能把新内容贴到目标。
  let posted = written && ready() && board.changeCount == owned && deliver()
  guard board.changeCount == owned else { return "changed" }
  let restoring = board.clearContents()
  guard board.changeCount == restoring else { return "changed" }
  guard copies.isEmpty || board.writeObjects(copies), materialize(board) == saved else { return "restore_failed" }
  return posted ? "restored" : "cancelled"
}

/// 一个按键事件最多带 20 个 UTF-16 单元；表情占两个，不能从中间切开。
func typedParts(_ text: String) -> [[UInt16]] {
  text.unicodeScalars.reduce(into: [[UInt16]]()) { parts, scalar in
    let units = Array(String(scalar).utf16)
    if let last = parts.last, last.count + units.count <= 20 { parts[parts.count - 1] += units } else { parts.append(units) }
  }
}

// 回读只能证明值已写入。Confirm 返回成功只算系统收下，没有业务提交回执。
func writeValue(_ value: String, submit: Bool, set: () -> AXError, read: () -> String?,
                supports: () -> Bool, unchanged: () -> Bool, confirm: () -> AXError) -> [String: Any] {
  let err = set()
  guard err == .success else {
    return ["status": err == .cannotComplete ? "unknown" : "rejected", "set": "error \(err.rawValue)", "confirm": "skipped"]
  }
  // 网页里填进去了，读回来的还会慢半拍。
  for _ in 0..<10 where read() != value { usleep(50_000) }
  guard read() == value else { return ["status": "unknown", "set": "unverified", "confirm": "skipped"] }
  guard submit else { return ["status": "verified", "set": "verified"] }
  let supported = supports()
  guard supported, unchanged() else {
    return ["status": "partial", "set": "verified", "confirm": supported ? "target_changed" : "unsupported"]
  }
  let code = confirm()
  let readback = read()
  return ["status": code == .success ? "accepted" : "partial", "set": "verified",
          "confirm": code == .success ? "accepted" : code == .cannotComplete ? "timeout" : "failed",
          "code": code.rawValue, "valueChanged": readback.map { $0 != value } as Any? ?? NSNull()]
}
