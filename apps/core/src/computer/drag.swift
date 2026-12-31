// 拖。画线、选文字、拉滑块在后台拖；文件、列表排序、跨应用走系统的拖放，能在后台投就后台投，投不了才借主人的真鼠标。
// 借之前等主人空下来，借的时候挡住他的鼠标，拖完把鼠标、最前的应用和窗口还回去。
import AppKit
import ApplicationServices

struct DragEnd { let point: CGPoint, pid: pid_t, window: CGWindowID }

private let ownerEvents: [CGEventType] = [.mouseMoved, .leftMouseDown, .leftMouseUp, .leftMouseDragged, .rightMouseDown, .rightMouseUp, .rightMouseDragged, .otherMouseDown, .otherMouseUp, .otherMouseDragged, .scrollWheel, .keyDown, .keyUp, .flagsChanged]
/// 主人多久没碰鼠标键盘。逐种问：「任意事件」那个数会把元投给后台的也算进去。
func ownerIdle() -> Double {
  ownerEvents.map { CGEventSource.secondsSinceLastEventType(.hidSystemState, eventType: $0) }.min()!
}
private func ownerFree() -> Bool { ownerIdle() >= 0.8 && !CGEventSource.buttonState(.hidSystemState, button: .left) }

/// 借到手的鼠标。释放只做一次：拖完、到点、进程被叫停，谁先到谁还。
private final class BorrowedMouse {
  static let mark: Int64 = 0x5955_414E
  private let home: CGPoint, lock = NSLock(), source = CGEventSource(stateID: .combinedSessionState)
  private var tap: CFMachPort?, pressed: CGPoint?, returned = false, keys: [CGEvent] = []
  private let flags: CGEventFlags

  init?(flags: CGEventFlags) {
    home = CGEvent(source: nil)?.location ?? .zero
    self.flags = flags
    let mask = ownerEvents.reduce(CGEventMask(0)) { $0 | 1 << $1.rawValue }
    tap = CGEvent.tapCreate(tap: .cghidEventTap, place: .headInsertEventTap, options: .defaultTap, eventsOfInterest: mask, callback: { _, type, event, me in
      if event.getIntegerValueField(.eventSourceUserData) == BorrowedMouse.mark { return Unmanaged.passUnretained(event) }
      return Unmanaged<BorrowedMouse>.fromOpaque(me!).takeUnretainedValue().swallow(type, event) ? nil : Unmanaged.passUnretained(event)
    }, userInfo: Unmanaged.passUnretained(self).toOpaque())
    guard let tap else { return nil }
    let feed = CFMachPortCreateRunLoopSource(nil, tap, 0)
    Thread.detachNewThread { CFRunLoopAddSource(CFRunLoopGetCurrent(), feed, .commonModes); CFRunLoopRun() }
    // 截流之外再压一道：元一发鼠标事件，系统这段时间就不理硬件鼠标。
    source?.localEventsSuppressionInterval = 0.25
    for state in [CGEventSuppressionState.eventSuppressionStateSuppressionInterval, .eventSuppressionStateRemoteMouseDrag] {
      source?.setLocalEventsFilterDuringSuppressionState([.permitLocalKeyboardEvents, .permitSystemDefinedEvents], state: state)
    }
  }

  /// 鼠标的丢掉；按键先扣下，还回去以后补给他原来的窗口，不然会打进正在拖的应用。
  private func swallow(_ type: CGEventType, _ event: CGEvent) -> Bool {
    lock.lock(); defer { lock.unlock() }
    if returned { return false }
    if [.keyDown, .keyUp, .flagsChanged].contains(type), let copy = event.copy() { keys.append(copy) }
    return true
  }

  private func post(_ type: CGEventType, _ point: CGPoint) {
    guard let e = CGEvent(mouseEventSource: source, mouseType: type, mouseCursorPosition: point, mouseButton: .left) else { return }
    e.flags = type == .mouseMoved ? [] : flags
    e.setIntegerValueField(.eventSourceUserData, value: Self.mark)
    if type != .mouseMoved { e.setIntegerValueField(.mouseEventClickState, value: 1) }
    e.post(tap: .cghidEventTap)
  }

  /// 已经还了就什么都不发，回 false。
  func send(_ type: CGEventType, _ point: CGPoint) -> Bool {
    lock.lock(); defer { lock.unlock() }
    guard !returned else { return false }
    post(type, point)
    if type == .leftMouseDown { pressed = point }
    if type == .leftMouseUp { pressed = nil }
    return true
  }

  /// 还鼠标。还按着就回起点再松，等于没拖。
  func giveBack() {
    lock.lock(); defer { lock.unlock() }
    guard !returned else { return }
    if let start = pressed { post(.leftMouseDragged, start); usleep(20_000); post(.leftMouseUp, start); usleep(20_000) }
    post(.mouseMoved, home)
    returned = true
    // 上面几下要先过了截流再拆，拆早了主人的鼠标会插进来。
    usleep(20_000)
    if let tap { CGEvent.tapEnable(tap: tap, enable: false); CFMachPortInvalidate(tap) }
  }
  /// 窗口也还回去了再补按键。
  func replayKeys() { for key in keys { key.post(tap: .cghidEventTap) }; keys = [] }
}

/// 这个点上收鼠标的是哪扇窗；透明的、点不着的系统不算。
private func topWindow(_ point: CGPoint) -> CGWindowID {
  CGWindowID(NSWindow.windowNumber(at: NSPoint(x: point.x, y: CGDisplayBounds(CGMainDisplayID()).height - point.y), belowWindowWithWindowNumber: 0))
}
private func covered(_ ends: [(String, DragEnd)]) -> String? {
  for (name, end) in ends {
    let top = topWindow(end.point)
    if top == end.window { continue }
    let owner = (CGWindowListCopyWindowInfo([.optionIncludingWindow], top) as? [[String: Any]])?.first?[kCGWindowOwnerName as String] as? String
    return owner.map { "\(name)被「\($0)」的窗口挡着" } ?? "\(name)那里没有窗口"
  }
  return nil
}

/// 拖一下的总入口，全是屏幕坐标。how 是最后用的哪种：window 后台拖，background 后台投系统拖放，mouse 借了真鼠标。
/// 后台没拖成时不自己接着借鼠标再拖：收得慢的应用会当成没收下，再拖一次文件就投了两份。看过界面确认没放下，再带 mouse 来。
func drag(from: DragEnd, to: DragEnd, fromFrame: CGRect, via: [CGPoint] = [], flags: CGEventFlags = [], holdMs: Int = 120, mouse: Bool = false, still: () -> Bool) -> [String: Any] {
  _ = NSApplication.shared
  func borrow(_ why: String? = nil) -> [String: Any] {
    borrowDrag(from: from, to: to, via: via, flags: flags, holdMs: holdMs, still: still).merging(["how": "mouse"].merging(why.map { ["why": $0] } ?? [:]) { a, _ in a }) { a, _ in a }
  }
  if mouse { return borrow() }
  let pointer = Pointer(pid: from.pid, window: from.window, frame: fromFrame), changed = ["status": "blocked", "why": "目标已变化，没有拖"]
  if from.window == to.window {
    switch pointer.drag(path: [from.point] + via + [to.point], flags: flags, holdMs: holdMs, still: still) {
    case .done: return ["status": "accepted", "how": "window"]
    case .changed: return changed
    case .session: for _ in 0..<50 where dragImage(from.pid) { usleep(20_000) }
    }
  }
  func hidden() -> String? { covered([("终点", to)]) }
  let cover = hidden()
  // 后台投的时候目标看不到按着的修饰键，option 拖也会当成普通拖。
  // 访达起拖以后只认真鼠标在哪，后台投必定落空，看着还像收下了。
  let finder = NSRunningApplication(processIdentifier: from.pid)?.bundleIdentifier == "com.apple.finder"
  guard cover == nil, flags.isEmpty, !finder else { return borrow(cover ?? (finder ? "访达里的东西只能用真鼠标拖" : "要按着修饰键")) }
  guard let result = pointer.drop(from: from.point, to: to.point, flags: flags, holdMs: holdMs, cover: hidden, still: still) else { return changed }
  switch result {
  case .dropped: return ["status": "accepted", "how": "background"]
  case .covered(let why): return ["status": "blocked", "why": "松手前\(why)，没有放下"]
  case .refused: return ["status": "unknown", "how": "background", "why": "终点可能没收下：先看两边的界面，确实没放下才带 mouse 再拖一次"]
  case .none: return ["status": "blocked", "why": "起点的东西没拖起来：先看清那里是不是能拖的，确实能拖就带 mouse 再拖一次"]
  }
}

/// 借真鼠标拖，全是屏幕坐标。status：accepted 拖完了，有没有生效看界面；blocked 没拖；unknown 拖到一半到点了，已松开。
/// session 是系统拖放有没有真启动，没启动多半是那东西拖不动。
func borrowDrag(from: DragEnd, to: DragEnd, via: [CGPoint] = [], flags: CGEventFlags = [], holdMs: Int = 120, still: () -> Bool = { true }) -> [String: Any] {
  _ = NSApplication.shared
  func blocked(_ why: String) -> [String: Any] { ["status": "blocked", "why": why] }
  let asked = Date()
  while !ownerFree() {
    if Date().timeIntervalSince(asked) > 8 { return blocked("主人正在用鼠标键盘，稍后再拖") }
    usleep(50_000)
  }
  // 哪个应用卡住了也不能让主人的鼠标陪着等。
  AXUIElementSetMessagingTimeout(AXUIElementCreateSystemWide(), 0.5)
  defer { AXUIElementSetMessagingTimeout(AXUIElementCreateSystemWide(), 0) }
  let front = frontPid(), window = front.flatMap(focusedWindow), windowNumber = window.flatMap(windowID)
  func restore() {
    if let front, let window, let windowNumber { bringFront(front, window, windowNumber) } else if let front { giveBack(front) }
  }
  guard let mouse = BorrowedMouse(flags: flags) else { return blocked("没有辅助功能权限：请主人在设置 → 电脑操控里授权") }
  let began = Date()
  mouseBorrowed = true
  let watchdog = DispatchSource.makeTimerSource(queue: .global(qos: .userInteractive))
  watchdog.schedule(deadline: .now() + 3.5)
  watchdog.setEventHandler { mouse.giveBack() }
  watchdog.resume()
  let signals = [SIGTERM, SIGINT, SIGHUP].map { number -> DispatchSourceSignal in
    signal(number, SIG_IGN)
    let s = DispatchSource.makeSignalSource(signal: number, queue: .global(qos: .userInteractive))
    s.setEventHandler { mouse.giveBack(); restore(); mouse.replayKeys(); exit(1) }
    s.resume()
    return s
  }
  func finish(_ result: [String: Any]) -> [String: Any] {
    mouse.giveBack(); restore(); mouse.replayKeys()
    watchdog.cancel(); signals.forEach { $0.cancel() }
    mouseBorrowed = false
    return result.merging(["ms": Int(Date().timeIntervalSince(began) * 1000)]) { a, _ in a }
  }

  // 后抬的在上面。两扇叠着时换个次序再试，总有一种两个点都露得出来，除非真的互相盖着。
  var cover: String? = "起点没露出来"
  for order in from.window == to.window ? [[from]] : [[to, from], [from, to]] {
    for end in order {
      if let el = children(AXUIElementCreateApplication(end.pid), kAXWindowsAttribute).first(where: { windowID($0) == end.window }) { bringFront(end.pid, el, end.window) }
      usleep(30_000)
    }
    for _ in 0..<15 {
      cover = covered([("起点", from), ("终点", to)])
      if cover == nil { break }
      usleep(20_000)
    }
    if cover == nil { break }
  }
  if let cover { return finish(blocked(cover)) }
  guard still() else { return finish(blocked("目标已变化，没有拖")) }

  let board = NSPasteboard(name: .drag), before = board.changeCount
  // 先挪几小步越过拖动的门槛，一下子跳远有的应用认不出是在拖。
  let path = [from.point] + via + [to.point], nudge = dragNudge(path)
  _ = mouse.send(.mouseMoved, from.point); usleep(40_000)
  _ = mouse.send(.leftMouseDown, from.point); usleep(UInt32(min(holdMs, 1000)) * 1000)
  // 有的目标要停一下才肯收。停着也要一直发：挡下来的鼠标事件照样会把指针带走，得按回来。
  let dwell = Array(repeating: to.point, count: 25)
  for point in nudge + dragSteps([nudge[3]] + path.dropFirst()) + dwell {
    guard mouse.send(.leftMouseDragged, point) else { return finish(["status": "unknown", "why": "拖得太久，已松开"]) }
    usleep(10_000)
  }
  // 还按着，finish 会带回起点再松。
  if let why = covered([("终点", to)]) { return finish(blocked("松手前\(why)，没有放下")) }
  let dropped = mouse.send(.leftMouseUp, to.point)
  // 目标收下之前切走最前的应用，这次拖放会作废。
  usleep(120_000)
  for _ in 0..<30 where dragImage(from.pid) { usleep(20_000) }
  return finish(["status": dropped ? "accepted" : "unknown", "session": board.changeCount != before])
}
