// 菜单栏和右键菜单：从无障碍信息读，按标题选，不打开菜单、不切到最前。
import AppKit
import ApplicationServices

private struct MenuEntry { let el: AXUIElement, title: String, enabled: Bool, row: [String: Any] }

// 没有字符的键按键号说；字符在菜单里是大写的，说成 main.swift 按键表里的写法。
private let menuKeys: [Int: String] = [36: "return", 48: "tab", 49: "space", 51: "delete", 53: "escape", 76: "enter", 115: "home", 116: "pageup", 117: "forwarddelete", 119: "end", 121: "pagedown",
  123: "left", 124: "right", 125: "down", 126: "up", 122: "f1", 120: "f2", 99: "f3", 118: "f4", 96: "f5", 97: "f6", 98: "f7", 100: "f8", 101: "f9", 109: "f10", 103: "f11", 111: "f12"]

private func menuEntry(_ el: AXUIElement) -> MenuEntry? {
  var out: CFArray?
  let keys = [kAXTitleAttribute, kAXEnabledAttribute, kAXMenuItemCmdCharAttribute, kAXMenuItemCmdModifiersAttribute, kAXMenuItemCmdVirtualKeyAttribute, kAXMenuItemMarkCharAttribute] as CFArray
  AXUIElementCopyMultipleAttributeValues(el, keys, AXCopyMultipleAttributeOptions(rawValue: 0), &out)
  // 分隔线没有标题。
  guard let v = out as? [Any], v.count == 6, let title = v[0] as? String, !title.isEmpty else { return nil }
  let enabled = v[1] as? Bool ?? false
  var row: [String: Any] = ["title": title, "enabled": enabled, "checked": (v[5] as? String)?.isEmpty == false, "hasSubmenu": !children(el).isEmpty]
  if let key = (v[4] as? Int).flatMap({ menuKeys[$0] }) ?? (v[2] as? String).flatMap({ $0.isEmpty || $0.unicodeScalars.contains { $0.value > 0xFFFF } ? nil : $0.lowercased() }) {
    // 系统的记法：0 就是只有 ⌘，第 3 位是「不要 ⌘」。
    let m = v[3] as? Int ?? 0
    row["shortcut"] = ((m & 8 == 0 ? ["cmd"] : []) + (m & 4 != 0 ? ["ctrl"] : []) + (m & 2 != 0 ? ["option"] : []) + (m & 1 != 0 ? ["shift"] : []) + [key]).joined(separator: "+")
  }
  return MenuEntry(el: el, title: title, enabled: enabled, row: row)
}

/// 一级菜单里的项。「最近使用」这类现填的，一读系统就让应用填好，不用显示出来；还是空的再等一下。
private func entries(_ menu: AXUIElement) -> [MenuEntry] {
  let found = children(menu).compactMap(menuEntry)
  if !found.isEmpty { return found }
  usleep(200_000)
  return children(menu).compactMap(menuEntry)
}

private func plain(_ title: String) -> String {
  var t = title.trimmingCharacters(in: .whitespaces).lowercased()
  for tail in ["…", "..."] where t.hasSuffix(tail) { t = String(t.dropLast(tail.count)) }
  return t.trimmingCharacters(in: .whitespaces)
}

private func refusal(_ why: String, _ items: [MenuEntry] = []) -> [String: Any] {
  ["status": "blocked", "why": why].merging(items.isEmpty ? [:] : ["items": items.map(\.title)]) { a, _ in a }
}

private enum Found { case level([MenuEntry]), leaf(MenuEntry), no([String: Any]) }
/// 从这一级按标题往下走。标题先要一字不差，没有再忽略大小写和末尾的省略号。
private func follow(_ top: [MenuEntry], _ path: [String]) -> Found {
  var level = top
  for (i, name) in path.enumerated() {
    let exact = level.filter { $0.title == name }, hits = exact.isEmpty ? level.filter { plain($0.title) == plain(name) } : exact
    guard let hit = hits.first else { return .no(refusal("菜单里没有「\(name)」", level)) }
    guard hits.count == 1 else { return .no(refusal("有 \(hits.count) 个「\(name)」，分不清是哪一个")) }
    if let menu = children(hit.el).first { level = entries(menu) }
    else if i == path.count - 1 { return .leaf(hit) }
    else { return .no(refusal("「\(name)」下面没有子菜单")) }
  }
  return .level(level)
}

private func listed(_ found: Found) -> [String: Any] {
  switch found {
  case .no(let why): return why
  case .leaf(let item): return refusal("「\(item.title)」下面没有子菜单")
  case .level(let items): return items.isEmpty ? ["items": [], "why": "这一级读出来是空的"] : ["items": items.map(\.row)]
  }
}
private func picked(_ found: Found) -> [String: Any] {
  switch found {
  case .no(let why): return why
  case .level(let items): return refusal("这一项还有下一级，再往下选一个", items)
  case .leaf(let item):
    guard item.enabled else { return refusal("「\(item.title)」这一项现在不能用") }
    let err = AXUIElementPerformAction(item.el, kAXPressAction as CFString)
    // 弹出对话框的应用会一直等到关掉才答，超时不等于没选上。
    return ["status": err == .success ? "accepted" : err == .cannotComplete ? "unknown" : "rejected", "title": item.title]
  }
}

/// 应用自己的菜单。苹果菜单不给：关机、退出登录、主人最近开过的文件都在里面，不是这个应用的事。
private func menuBar(_ pid: pid_t, _ window: CGWindowID?) -> [MenuEntry] {
  // 能不能用要看哪扇是键盘窗口：不先给焦点，「拷贝」「存储」这类一律是灰的，按了也没反应。
  if let window { focusInside(pid, window) }
  guard let bar = attribute(AXUIElementCreateApplication(pid), kAXMenuBarAttribute) else { return [] }
  return entries(bar as! AXUIElement).filter { $0.title != "Apple" }
}

/// 列出某一级菜单，空路径是顶层。读到了回 items；走不到回 blocked 加原因，和那一级有哪些标题。
func menuItems(_ app: NSRunningApplication, window: CGWindowID?, path: [String]) -> [String: Any] {
  let bar = menuBar(app.processIdentifier, window)
  return bar.isEmpty ? refusal("读不到这个应用的菜单栏") : listed(follow(bar, path))
}

/// 按标题一级级走到那一项，按下去。
func menuPick(_ app: NSRunningApplication, window: CGWindowID?, path: [String]) -> [String: Any] {
  let bar = menuBar(app.processIdentifier, window)
  return bar.isEmpty ? refusal("读不到这个应用的菜单栏") : picked(follow(bar, path))
}

/// 后台右键点开的那个菜单：是这个应用在弹出菜单那一层的窗口，从窗口正中的元素往上找到它。没开着回 nil。
private func openMenu(_ pid: pid_t) -> AXUIElement? {
  let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) as? [[String: Any]] ?? []
  // 开着下一级时有好几扇，最后面那扇是最先开的。
  guard let bounds = list.last(where: { $0[kCGWindowOwnerPID as String] as? pid_t == pid && $0[kCGWindowLayer as String] as? Int == Int(CGWindowLevelForKey(.popUpMenuWindow)) })?[kCGWindowBounds as String],
        let frame = CGRect(dictionaryRepresentation: bounds as! CFDictionary) else { return nil }
  var hit: AXUIElement?
  AXUIElementCopyElementAtPosition(AXUIElementCreateApplication(pid), Float(frame.midX), Float(frame.midY), &hit)
  while let el = hit {
    if attribute(el, kAXRoleAttribute) as? String == kAXMenuRole { return el }
    hit = attribute(el, kAXParentAttribute).map { $0 as! AXUIElement }
  }
  return nil
}
func contextItems(_ app: NSRunningApplication, path: [String]) -> [String: Any] {
  openMenu(app.processIdentifier).map { listed(follow(entries($0), path)) } ?? refusal("没有打开着的右键菜单")
}
/// 选了菜单自己会关。
func contextPick(_ app: NSRunningApplication, path: [String]) -> [String: Any] {
  openMenu(app.processIdentifier).map { picked(follow(entries($0), path)) } ?? refusal("没有打开着的右键菜单")
}
/// 不选就要关：菜单盖在主人的窗口上面，开着时那个应用什么都不响应。
func contextClose(_ app: NSRunningApplication) {
  if let menu = openMenu(app.processIdentifier) { AXUIElementPerformAction(menu, kAXCancelAction as CFString) }
}
