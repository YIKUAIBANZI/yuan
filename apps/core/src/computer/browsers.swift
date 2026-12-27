// 认主人自己的浏览器：装了哪些、哪个是默认、最近用的是哪个；点了名的再列它的窗口、网址和标签页。都从无障碍信息读，不装扩展、不开调试端口。
import AppKit
import ApplicationServices

private let https = URL(string: "https://example.com")!
private func browserApps() -> [URL] { NSWorkspace.shared.urlsForApplications(toOpen: https) }

/// Chromium 做的浏览器都带这个数据文件，不用按包名列单子。
func isChromium(_ bundle: String) -> Bool {
  guard let app = NSWorkspace.shared.urlForApplication(withBundleIdentifier: bundle) else { return false }
  let frameworks = app.appendingPathComponent("Contents/Frameworks")
  let names = (try? FileManager.default.contentsOfDirectory(atPath: frameworks.path)) ?? []
  return names.contains { FileManager.default.fileExists(atPath: frameworks.appendingPathComponent("\($0)/Versions/Current/Resources/icudtl.dat").path) }
}

/// 一个进程是带什么参数起的。
func launchArguments(_ pid: pid_t) -> String {
  var mib = [CTL_KERN, KERN_PROCARGS2, pid], size = 0
  guard sysctl(&mib, 3, nil, &size, nil, 0) == 0, size > 0 else { return "" }
  var buffer = [UInt8](repeating: 0, count: size)
  guard sysctl(&mib, 3, &buffer, &size, nil, 0) == 0 else { return "" }
  return String(decoding: buffer.prefix(size), as: UTF8.self)
}

private func first(_ el: AXUIElement, _ role: String, _ depth: Int = 25) -> AXUIElement? {
  if attribute(el, kAXRoleAttribute) as? String == role { return el }
  guard depth > 0 else { return nil }
  for child in children(el) { if let hit = first(child, role, depth - 1) { return hit } }
  return nil
}

func isBrowser(_ bundle: String) -> Bool { browserApps().contains { Bundle(url: $0)?.bundleIdentifier == bundle } }

/// 这扇窗口正显示的网址。只认浏览器：别的应用拿网页做界面，不算主人在看哪个网站。
func pageURL(_ bundle: String, _ window: AXUIElement) -> String? {
  guard isBrowser(bundle), let web = first(window, "AXWebArea") else { return nil }
  return (attribute(web, "AXURL") as? URL)?.absoluteString
}

/// 网页做的界面平时不给树，要先叫醒：Electron 认 AXManualAccessibility，Chrome 认有人读了应用的角色。别的应用不受影响。
func wake(_ root: AXUIElement) {
  AXUIElementSetAttributeValue(root, "AXManualAccessibility" as CFString, kCFBooleanTrue)
  _ = attribute(root, kAXRoleAttribute)
}

/// Chrome 光叫醒只给看不给按：按下去回成功，页面却没动静。要开这个旁白用的开关才真能按，它说开了以后还要 2 秒。
/// 开着浏览器会重一点，元歇下来就由 cursor.swift 关掉。主人自己开着旁白的不碰。
private let full = "AXEnhancedUserInterface" as CFString
func wakeFully(_ app: NSRunningApplication, _ bundle: String) {
  let root = AXUIElementCreateApplication(app.processIdentifier)
  AXUIElementSetMessagingTimeout(root, 2)
  wake(root)
  guard isBrowser(bundle), isChromium(bundle) else { return }
  if attribute(root, full as String) as? Bool == true { return }
  AXUIElementSetAttributeValue(root, full, kCFBooleanTrue)
  usleep(2_200_000)
}
func letSleep(_ pid: pid_t) {
  if !NSWorkspace.shared.isVoiceOverEnabled { AXUIElementSetAttributeValue(AXUIElementCreateApplication(pid), full, kCFBooleanFalse) }
}

/// 等这扇窗把网页载完、树也给出来；到时候没好也回，界面会照实给模型看。
func waitLoaded(_ app: NSRunningApplication, _ win: Window, seconds: Int) {
  for _ in 0..<seconds * 10 {
    if let ax = axWindow(app, win), let web = first(ax, "AXWebArea"), attribute(web, "AXLoaded") as? Bool ?? true, attribute(web, "AXURL") != nil, !children(web).isEmpty { return }
    usleep(100_000)
  }
}

/// 在元自己那扇窗里换网址：地址栏填上再回车。换不了就回 false，另开一扇。
func navigate(_ app: NSRunningApplication, _ win: Window, _ url: String) -> Bool {
  guard let ax = axWindow(app, win), let bar = first(ax, "AXToolbar").flatMap({ first($0, "AXTextField") }) else { return false }
  let before = first(ax, "AXWebArea").flatMap { attribute($0, "AXURL") as? URL }
  focusInside(app.processIdentifier, win.id)
  AXUIElementSetAttributeValue(bar, kAXFocusedAttribute as CFString, kCFBooleanTrue)
  guard AXUIElementSetAttributeValue(bar, kAXValueAttribute as CFString, url as CFString) == .success else { return false }
  usleep(100_000)
  tapReturn(app.processIdentifier)
  // 网址变了才算走了；本来就在这一页的等于刷新，等满就行。
  for _ in 0..<20 {
    if let web = first(ax, "AXWebArea"), let now = attribute(web, "AXURL") as? URL, now != before { return true }
    usleep(100_000)
  }
  return before?.absoluteString == url
}
func close(_ app: NSRunningApplication, _ win: Window) {
  if let button = axWindow(app, win).flatMap({ attribute($0, kAXCloseButtonAttribute) }) { AXUIElementPerformAction(button as! AXUIElement, kAXPressAction as CFString) }
}

/// 不是 Chromium 的（Safari）没有「在新窗口打开」的参数：按它菜单里的 ⌘N。
func newWindow(_ app: NSRunningApplication) {
  guard let bar = attribute(AXUIElementCreateApplication(app.processIdentifier), kAXMenuBarAttribute) else { return }
  for menu in children(bar as! AXUIElement) {
    for item in children(menu).flatMap({ children($0) }) where attribute(item, kAXMenuItemCmdCharAttribute) as? String == "N" && attribute(item, kAXMenuItemCmdModifiersAttribute) as? Int == 0 {
      AXUIElementPerformAction(item, kAXPressAction as CFString); return
    }
  }
}

func browsers(_ bundle: String?) -> [[String: Any]] {
  let standard = NSWorkspace.shared.urlForApplication(toOpen: https)
  // 窗口表从前往后排：排得最靠前的那个浏览器就是主人最近在用的。
  let owners = (CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? [])
    .filter { $0[kCGWindowLayer as String] as? Int == 0 }.compactMap { $0[kCGWindowOwnerPID as String] as? pid_t }
  var list: [(rank: Int, row: [String: Any])] = []
  var seen: Set<String> = []
  for url in browserApps() {
    guard let id = Bundle(url: url)?.bundleIdentifier, bundle == nil || bundle == id, seen.insert(id).inserted else { continue }
    let app = instances(id).first
    let rank = app.flatMap { owners.firstIndex(of: $0.processIdentifier) } ?? Int.max
    var row: [String: Any] = ["name": appName(url), "bundle": id, "running": app != nil, "default": url == standard]
    if bundle != nil, let app {
      let root = AXUIElementCreateApplication(app.processIdentifier)
      AXUIElementSetMessagingTimeout(root, 2)
      wake(root)
      row["windows"] = windows(app).compactMap { win -> [String: Any]? in
        guard let ax = axWindow(app, win) else { return nil }
        let tabs = first(ax, "AXTabGroup").map { group in children(group).isEmpty ? [] : tabTitles(group) } ?? []
        return ["window": Int(win.id), "title": attribute(ax, kAXTitleAttribute) as? String ?? "", "url": pageURL(id, ax) ?? "", "tabs": tabs]
      }
    }
    list.append((rank, row))
  }
  let sorted = list.sorted { $0.rank < $1.rank }
  return sorted.enumerated().map { i, item in item.row.merging(["recent": i == 0 && item.rank != Int.max]) { a, _ in a } }
}

private func tabTitles(_ el: AXUIElement, _ depth: Int = 6) -> [[String: Any]] {
  if attribute(el, kAXRoleAttribute) as? String == "AXRadioButton" {
    let title = [kAXTitleAttribute, kAXDescriptionAttribute].compactMap { attribute(el, $0) as? String }.first { !$0.isEmpty } ?? ""
    return [["title": title, "current": (attribute(el, kAXValueAttribute) as? NSNumber)?.boolValue ?? false]]
  }
  return depth == 0 ? [] : children(el).flatMap { tabTitles($0, depth - 1) }
}
