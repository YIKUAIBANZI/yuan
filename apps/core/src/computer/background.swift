// 往后台的窗口投递鼠标和按键：主人的鼠标不动，最前的应用不换。
// 事件带着窗口号直接投给那个进程，不经过全局鼠标；Chromium 只认走 SkyLight 那条路的。做法照 Cua Driver 和 yabai（都是 MIT，见 THIRD_PARTY_NOTICES.md）。
// 用的是系统私有接口，系统升级可能失效：取不到时退回公开的 CGEvent.postToPid。
import AppKit
import ApplicationServices

// 有的在 SkyLight，有的在 HIServices：先载入 SkyLight，再在全部已载入的库里找。
private let loaded = dlopen("/System/Library/PrivateFrameworks/SkyLight.framework/SkyLight", RTLD_LAZY | RTLD_GLOBAL)
private func symbol<T>(_ name: String, _: T.Type) -> T? { _ = loaded; return dlsym(UnsafeMutableRawPointer(bitPattern: -2), name).map { unsafeBitCast($0, to: T.self) } }
private typealias PSN = (UInt32, UInt32)
private let skyPost = symbol("SLEventPostToPid", (@convention(c) (pid_t, CGEvent) -> Void).self)
private let skyField = symbol("SLEventSetIntegerValueField", (@convention(c) (CGEvent, UInt32, Int64) -> Void).self)
private let windowLocation = symbol("CGEventSetWindowLocation", (@convention(c) (CGEvent, CGPoint) -> Void).self)
private let postRecord = symbol("SLPSPostEventRecordTo", (@convention(c) (UnsafeRawPointer, UnsafePointer<UInt8>) -> Int32).self)
private let frontProcess = symbol("_SLPSGetFrontProcess", (@convention(c) (UnsafeMutableRawPointer) -> Int32).self)
private let psnOfPid = symbol("GetProcessForPID", (@convention(c) (pid_t, UnsafeMutableRawPointer) -> Int32).self)
private let pidOfPsn = symbol("GetProcessPID", (@convention(c) (UnsafeRawPointer, UnsafeMutablePointer<pid_t>) -> Int32).self)
private let axWindowID = symbol("_AXUIElementGetWindow", (@convention(c) (AXUIElement, UnsafeMutablePointer<CGWindowID>) -> AXError).self)

/// 无障碍窗口对应的系统窗口号。
func windowID(_ el: AXUIElement) -> CGWindowID? {
  var id: CGWindowID = 0
  return axWindowID?(el, &id) == .success && id != 0 ? id : nil
}

/// 现在最前的应用。NSWorkspace 那份要主循环才更新，一次性的命令行程序读到的是旧的。
func frontPid() -> pid_t? {
  var psn: PSN = (0, 0), pid: pid_t = 0
  guard frontProcess?(&psn) == 0, pidOfPsn?(&psn, &pid) == 0 else { return nil }
  return pid
}

/// 把最前还给这个应用，再把他正用的那扇抬回最上面：抢到过最前的应用，窗口还盖在上面。
private let setFront = symbol("_SLPSSetFrontProcessWithOptions", (@convention(c) (UnsafeRawPointer, UInt32, UInt32) -> Int32).self)
func giveBack(_ pid: pid_t) {
  var psn: PSN = (0, 0)
  if psnOfPid?(pid, &psn) != 0 || setFront?(&psn, 0, 0x400) != 0 { AXUIElementSetAttributeValue(AXUIElementCreateApplication(pid), kAXFrontmostAttribute as CFString, kCFBooleanTrue) }
  if let window = focusedWindow(pid) { AXUIElementPerformAction(window, kAXRaiseAction as CFString) }
}

func focusedWindow(_ pid: pid_t) -> AXUIElement? { attribute(AXUIElementCreateApplication(pid), kAXFocusedWindowAttribute).map { $0 as! AXUIElement } }

/// 刚刚这一下切换是不是主人自己点的、⌘Tab 的。只看切过去的那一刻：他平时打字也一直在按修饰键，时间放宽了会认错。
func byOwner() -> Bool {
  func within(_ type: CGEventType, _ seconds: Double) -> Bool { CGEventSource.secondsSinceLastEventType(.hidSystemState, eventType: type) < seconds }
  return within(.leftMouseDown, 0.25) || within(.leftMouseUp, 0.25) || within(.flagsChanged, 0.15)
}

/// 动作期间目标自己蹦到最前（新开的应用、弹窗常这样）就切回主人原来那个；是他自己切的就不再管。
/// 主人正用着的就是这个应用时，还的是他那扇窗：在他的 Chrome 里新开一扇，不能盖住他正在看的。window 是元在动的那扇，和他是同一扇就不管。
/// 单独一条线程盯到助手退出：等窗口、读界面这些步骤会卡住，不能等它们。
func keepFront(_ bundle: String, window: CGWindowID? = nil) {
  guard let owner = frontPid() else { return }
  func isTarget(_ pid: pid_t) -> Bool { NSRunningApplication(processIdentifier: pid)?.bundleIdentifier == bundle }
  let focused = isTarget(owner) ? focusedWindow(owner) : nil
  let mine = focused.flatMap { windowID($0) == window ? nil : $0 }, mineID = mine.flatMap(windowID)
  // 只管这会儿冒出来的窗，和元在动的那扇；主人原有的几扇他爱怎么切怎么切。每扇最多拉半秒，拉不动就算了，不和他抢。
  let had = Set(bigWindows(owner)).subtracting([window ?? 0])
  Thread.detachNewThread {
    var since: [CGWindowID: Date] = [:]
    while true {
      usleep(5_000)
      guard let now = frontPid() else { continue }
      if now != owner {
        guard isTarget(now), !byOwner() else { return }
        giveBack(owner)
      } else if let mine, let mineID, let top = bigWindows(owner).first, top != mineID, !had.contains(top) {
        since[top] = since[top] ?? Date()
        if Date().timeIntervalSince(since[top]!) > 0.5 { continue }
        // 问系统窗口表，不问应用自己：它正忙着开窗，要等它开完才答，主人这时打的字就进了新窗。
        if byOwner() { return }
        var psn: PSN = (0, 0)
        if psnOfPid?(owner, &psn) == 0 { _ = setFront?(&psn, mineID, 0x200) }
        makeKey(owner, mineID)
        AXUIElementPerformAction(mine, kAXRaiseAction as CFString)
      }
    }
  }
}

/// 这个应用的正经窗口，从上往下；下拉、气泡这类小窗不算。
private func bigWindows(_ pid: pid_t) -> [CGWindowID] {
  let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
  return list.filter { w in
    guard w[kCGWindowOwnerPID as String] as? pid_t == pid, w[kCGWindowLayer as String] as? Int == 0, let bounds = w[kCGWindowBounds as String] else { return false }
    return CGRect(dictionaryRepresentation: bounds as! CFDictionary)?.height ?? 0 > 400
  }.compactMap { $0[kCGWindowNumber as String] as? CGWindowID }
}

private func post(_ pid: pid_t, _ window: CGWindowID, _ fields: [Int: UInt8]) {
  var psn: PSN = (0, 0)
  guard psnOfPid?(pid, &psn) == 0 else { return }
  var record = [UInt8](repeating: 0, count: 0xF8)
  record[0x04] = 0xF8
  for (at, value) in fields { record[at] = value }
  withUnsafeBytes(of: window.littleEndian) { record.replaceSubrange(0x3C..<0x40, with: $0) }
  _ = postRecord?(&psn, record)
}
/// 在这扇窗外面虚点一下，它就成为键盘窗口，次序照旧（做法照 yabai）。
private func makeKey(_ pid: pid_t, _ window: CGWindowID) {
  let outside = Dictionary(uniqueKeysWithValues: (0x20..<0x30).map { ($0, UInt8(0xFF)) })
  for step: UInt8 in [1, 2] { post(pid, window, outside.merging([0x08: step, 0x3A: 0x10]) { $1 }) }
}

/// 让这个应用以为自己有焦点、这扇窗是它的键盘窗口，但不切到最前、不抬窗口。只发给目标，主人正在打字的那个应用收不到失焦。
/// 它本来就在最前就什么都不发：焦点在主人手里。
func focusInside(_ pid: pid_t, _ window: CGWindowID, on: Bool = true) {
  guard frontPid() != pid else { return }
  func ready() -> Bool { attribute(AXUIElementCreateApplication(pid), kAXFrontmostAttribute) as? Bool == true && focusedWindow(pid).flatMap(windowID) == window }
  // 已经给过就不再给：多点那一下会把刚展开的下拉、联想关掉。
  if on, ready() { return }
  post(pid, window, [0x08: 0x0D, 0x8A: on ? 1 : 2])
  usleep(50_000)
  guard on else { return }
  // 光说有焦点，贴字这类走菜单的还是进不去，得成为键盘窗口才行。
  makeKey(pid, window)
  usleep(50_000)
  for _ in 0..<15 where !ready() { usleep(20_000) }
}

func tapReturn(_ pid: pid_t) {
  for down in [true, false] { CGEvent(keyboardEventSource: CGEventSource(stateID: .hidSystemState), virtualKey: 36, keyDown: down)?.postToPid(pid); usleep(30_000) }
}

struct Pointer {
  let pid: pid_t, window: CGWindowID, frame: CGRect
  private let source = CGEventSource(stateID: .hidSystemState)
  private let gesture = Int64(Date().timeIntervalSince1970 * 1000) & 0x7FFF_FFFF
  init(pid: pid_t, window: CGWindowID, frame: CGRect) { self.pid = pid; self.window = window; self.frame = frame }

  // 字段号：40 目标进程，51、91、92 窗口号，58 同一次点击的编号，0 手势阶段，1 连击数，7 触控来源。少了窗口号后台窗口收不到。
  private func stamp(_ e: CGEvent, _ local: CGPoint, _ fields: [UInt32: Int64] = [:]) {
    for (field, value) in fields.merging([40: Int64(pid), 51: Int64(window), 91: Int64(window), 92: Int64(window)], uniquingKeysWith: { a, _ in a }) { skyField?(e, field, value) }
    windowLocation?(e, local)
    e.flags = []
  }
  private func post(_ e: CGEvent) { if let skyPost { skyPost(pid, e) } else { e.postToPid(pid) } }
  private func mouse(_ type: CGEventType, _ point: CGPoint, phase: Int64, clicks: Int64) {
    guard let e = CGEvent(mouseEventSource: source, mouseType: type, mouseCursorPosition: point, mouseButton: .left) else { return }
    let outside = point.x < 0 && point.y < 0
    stamp(e, outside ? point : CGPoint(x: point.x - frame.minX, y: point.y - frame.minY), [0: phase, 1: clicks, 3: 0, 7: 3, 58: gesture])
    post(e)
  }

  /// still：真按下去之前再核对一次目标。
  func click(_ point: CGPoint, still: () -> Bool) -> Bool {
    mouse(.mouseMoved, point, phase: 2, clicks: 0); usleep(15_000)
    // 窗口外的一下空点：Chromium 要先有一次点击才肯把后面的当成人点的，不碰页面上任何东西。
    let outside = CGPoint(x: -1, y: -1)
    mouse(.leftMouseDown, outside, phase: 1, clicks: 1); usleep(1_000)
    mouse(.leftMouseUp, outside, phase: 2, clicks: 1); usleep(100_000)
    guard still() else { return false }
    mouse(.leftMouseDown, point, phase: 3, clicks: 1); usleep(20_000)
    mouse(.leftMouseUp, point, phase: 3, clicks: 1)
    return true
  }

  func scroll(_ point: CGPoint, pixels: Int32) {
    mouse(.mouseMoved, point, phase: 2, clicks: 0); usleep(15_000)
    for _ in 0..<8 {
      guard let e = CGEvent(scrollWheelEvent2Source: source, units: .pixel, wheelCount: 1, wheel1: pixels / 8, wheel2: 0, wheel3: 0) else { return }
      e.location = point
      stamp(e, CGPoint(x: point.x - frame.minX, y: point.y - frame.minY))
      post(e); usleep(20_000)
    }
  }
}

/// 元自己那台浏览器：旁边留一个看守，再原地换成真的 Chrome（进程号、和 Playwright 相连的管道都不变）。
func becomeChrome() -> Never {
  guard let app = NSWorkspace.shared.urlForApplication(withBundleIdentifier: "com.google.Chrome"), let chrome = Bundle(url: app)?.executablePath else { fail("没装 Google Chrome") }
  let keeper = Process()
  keeper.executableURL = Bundle.main.executableURL
  keeper.arguments = ["keep", String(getpid())]
  keeper.standardInput = FileHandle.nullDevice; keeper.standardOutput = FileHandle.nullDevice; keeper.standardError = FileHandle.nullDevice
  try? keeper.run()
  var argv = ([chrome] + CommandLine.arguments.dropFirst()).map { strdup($0) }
  argv.append(nil)
  execv(chrome, argv)
  fail("起不来 Google Chrome")
}

/// 看守：这个进程一蹦到最前就切回主人原来那个应用，它退了就跟着退。主人自己点过去、⌘Tab 过去的放行。
func keepBehind(_ pid: pid_t) -> Never {
  var owner = frontPid()
  let started = Date()
  let gone = DispatchSource.makeProcessSource(identifier: pid, eventMask: .exit, queue: .main)
  gone.setEventHandler { exit(0) }
  gone.resume()
  NSWorkspace.shared.notificationCenter.addObserver(forName: NSWorkspace.didActivateApplicationNotification, object: nil, queue: .main) { note in
    guard let now = (note.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication)?.processIdentifier else { return }
    if now != pid { owner = now; return }
    // 刚起来的时候窗口还没有，主人不可能是自己点过去的。
    if Date().timeIntervalSince(started) < 10 || !byOwner(), let owner { giveBack(owner) }
  }
  if kill(pid, 0) != 0 { exit(0) }
  RunLoop.main.run()
  exit(0)
}
