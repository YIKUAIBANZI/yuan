// 电脑操控的小助手：查和要系统权限、列应用和浏览器；两条路操作一个应用，都在后台做，不动主人的鼠标、不换最前的应用。
// 无障碍树：读界面元素（tree），按路径点（press）、填字（set）。读不到的（微信这类）走截图加坐标：
// 截一扇窗口、按坐标点、贴字、按键，点之前能看坐标底下是什么。坐标以截图的像素为准（1 像素 = 1 屏幕点），左上角是 (0,0)。
// 投递在 background.swift，元自己的光标在 cursor.swift，认浏览器在 browsers.swift。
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

func identity(_ app: NSRunningApplication, _ w: Window) -> String {
  guard let launch = app.launchDate else { fail("无法确认应用实例") }
  return "\(app.processIdentifier):\(launch.timeIntervalSince1970):\(w.id):\(w.frame)"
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
func probe(_ app: NSRunningApplication, _ win: Window, _ point: CGPoint?) -> [String: String]? {
  let root = AXUIElementCreateApplication(app.processIdentifier)
  func result(_ label: String, _ signature: String) -> [String: String] {
    ["label": label, "target": identity(app, win), "fingerprint": Data(SHA256.hash(data: Data(signature.utf8))).base64EncodedString()]
  }
  let blind = result("", "window")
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
    ([role] + words).joined(separator: " ") + String(describing: frameOf(el)) + (attribute(el, kAXIdentifierAttribute) as? String ?? ""))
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
// 动作收下后等界面画完再回，紧跟着读到的才是点完的样子。
let SETTLE: UInt32 = 300_000
// 窗口在同一个桌面上被挡住、在后台都行；窗口在别的桌面时系统不给窗口（回空）。
// 路径是 w<窗口下标>.<子节点下标>…：助手不留状态，每次从应用现走一遍；按路径动手前核对角色和名字，界面变了就不动。
if ["tree", "press", "set"].contains(verb) {
  needInput()
  guard let app = running else { fail("\(bundle) 没在运行，先 open_app") }
  wakeFully(app, bundle)
  let chosen = verb == "tree" ? args.count > 5 ? args[5] : "" : windowOf(args.last!)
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
  func unchanged() -> Bool {
    window(app, String(win.id)).map { identity(app, $0) == target } ?? false
  }
  if verb == "tree" {
    guard args.count == 6, args[4].isEmpty || args[4] == target else { fail("目标窗口变了") }
    if args[3].isEmpty, pageURL(bundle, ax) != nil { waitLoaded(app, win, seconds: 2) }
    let path = args[3].isEmpty ? "w0" : args[3]
    guard let el = element(ax, path) else { fail("界面变了，先 ui_tree") }
    let nodes = walk(el, path, DEPTH_MAX)
    guard unchanged() else { fail("目标窗口变了") }
    json(["nodes": nodes, "target": target, "cut": visited >= VISIT_MAX, "window": Int(win.id), "page": pageURL(bundle, ax) ?? ""]); exit(0)
  }
  guard args.count == (verb == "press" ? 7 : 9), args.last == target else { fail("界面变了，先 ui_tree") }
  // 页面刚开时工具栏还在冒按钮，路径会挪：原处不是它了，就按角色和名字找，只有一个才认。
  func same(_ el: AXUIElement) -> Bool { let f = facts(el); return f.role == args[4] && f.name == args[5] }
  let there = element(ax, args[3]).flatMap { same($0) ? $0 : nil }
  let alike = there != nil || args[5].isEmpty ? [] : walk(ax, "w0", DEPTH_MAX).filter { $0["role"] as? String == args[4] && $0["name"] as? String == args[5] }
  guard let el = there ?? (alike.count == 1 ? element(ax, alike[0]["ref"] as! String) : nil) else { fail("界面变了，先 ui_tree") }
  let f = facts(el)
  let acts = actions(el)
  guard f.role == args[4], f.name == args[5], unchanged() else { fail("界面变了，先 ui_tree") }
  if verb == "press" {
    // 输入区没有「按下」的，点它就是把焦点给它；别的没有「按下」的按坐标点一下，只给焦点等于没点。
    guard acts.contains(kAXPressAction) || INPUTS.contains(f.role) && AXUIElementSetAttributeValue(el, kAXFocusedAttribute as CFString, kCFBooleanTrue) == .success else {
      guard let frame = frameOf(el)?.intersection(win.frame), !frame.isEmpty, !ownerBusy(app, win) else { fail("这个元素不能点") }
      focusInside(app.processIdentifier, win.id)
      _ = Pointer(pid: app.processIdentifier, window: win.id, frame: win.frame).click(CGPoint(x: frame.midX, y: frame.midY)) { true }
      usleep(SETTLE)
      json(["status": "accepted", "press": "posted"]); exit(0)
    }
    let err = acts.contains(kAXPressAction) ? AXUIElementPerformAction(el, kAXPressAction as CFString) : .success
    let accepted = err == .success
    if accepted { usleep(SETTLE) }
    json(["status": accepted ? "accepted" : err == .cannotComplete ? "unknown" : "rejected",
          "press": accepted ? "accepted" : "error \(err.rawValue)", "readable": attribute(el, kAXRoleAttribute) != nil])
    exit(0)
  }
  var settable: DarwinBoolean = false
  guard AXUIElementIsAttributeSettable(el, kAXValueAttribute as CFString, &settable) == .success, settable.boolValue else { fail("这个元素的内容改不了") }
  json(writeValue(args[6], submit: args[7] == "1",
    set: { AXUIElementSetAttributeValue(el, kAXValueAttribute as CFString, args[6] as CFString) },
    read: { attribute(el, kAXValueAttribute) as? String },
    supports: { actions(el).contains(kAXConfirmAction) }, unchanged: unchanged,
    confirm: { AXUIElementPerformAction(el, kAXConfirmAction as CFString) }))
  usleep(100_000)
  exit(0)
}

guard let app = running else { fail("\(bundle) 没在运行，先 open_app") }
// 截图点名要哪扇；动作认绑定好的那扇，主人这会儿换了哪扇在前都不影响。
guard let win = window(app, verb == "shot" ? args.last! : windowOf(verb == "scroll" ? args.last! : args[args.count - 2])) else { fail("这扇窗口没了，或者不在当前桌面") }
if let panel = filePanel(app, win) { json(panel); exit(0) }
keepFront(bundle, window: win.id)
let pointer = Pointer(pid: app.processIdentifier, window: win.id, frame: win.frame)
func matches(_ point: CGPoint? = nil) -> Bool {
  guard let current = window(app, String(win.id)), identity(app, current) == args[args.count - 2], let p = probe(app, current, point) else { return false }
  return p["fingerprint"] == args.last
}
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
func needInput() { if !AXIsProcessTrusted() { fail("没有辅助功能权限：请主人在设置 → 电脑操控里授权") } }

switch verb {
case "shot":
  guard args.count == 5 else { fail("shot 要输出路径和窗口") }
  guard CGPreflightScreenCaptureAccess() else { fail("没有屏幕录制权限：请主人在设置 → 电脑操控里授权") }
  do {
    let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
    guard let target = content.windows.first(where: { $0.windowID == win.id }) else { fail("截不到 \(bundle) 的窗口") }
    let config = SCStreamConfiguration(); config.width = Int(win.frame.width); config.height = Int(win.frame.height); config.showsCursor = false
    let image: CGImage = try await SCScreenshotManager.captureImage(contentFilter: SCContentFilter(desktopIndependentWindow: target), configuration: config)
    guard let png = NSBitmapImageRep(cgImage: image).representation(using: .png, properties: [:]) else { fail("转 PNG 失败") }
    try png.write(to: URL(fileURLWithPath: args[3]))
  } catch { fail("截图失败：\(error.localizedDescription)") }
  guard let current = window(app, String(win.id)), identity(app, current) == identity(app, win) else { fail("窗口已变化") }
  json(["size": "\(Int(win.frame.width))x\(Int(win.frame.height))", "origin": [Int(win.frame.minX), Int(win.frame.minY)], "target": identity(app, win), "window": Int(win.id),
        "page": axWindow(app, win).flatMap { pageURL(bundle, $0) } ?? ""])
case "click":
  guard args.count == 7, let x = Double(args[3]), let y = Double(args[4]) else { fail("click 要 x y") }
  needInput()
  needQuiet()
  let point = CGPoint(x: win.frame.minX + x, y: win.frame.minY + y)
  focusInside(app.processIdentifier, win.id)
  guard matches(point), pointer.click(point, still: { matches(point) }) else { fail("目标已变化，停止点击") }
  usleep(SETTLE)
  json(["status": "accepted", "click": "posted"])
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
    usleep(SETTLE)
    json(["status": "accepted", "clipboard": "untouched"]); exit(0)
  }
  json(["status": ["unsupported", "cancelled"].contains(result) ? "blocked" : result == "restored" ? "accepted" : "unknown", "clipboard": result])
case "key":
  guard args.count == 6 else { fail("key 要按键") }
  needInput()
  needQuiet()
  focusInside(app.processIdentifier, win.id)
  guard matches() else { fail("无法确认焦点") }
  press(args[3]); usleep(SETTLE)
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
  pointer.scroll(point, pixels: Int32(win.frame.height * 0.8 * pages) * (args[3] == "up" ? 1 : -1))
  usleep(SETTLE)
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
