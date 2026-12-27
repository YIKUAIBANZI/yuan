// 系统通知和程序坞角标：看板算好发什么、几件，这里只交给系统（桥名 yuanNotify，命令的写法见 packages/shared/src/notice.ts）。
import Cocoa
import UserNotifications

final class NoticeBridge: NSObject, UNUserNotificationCenterDelegate {
  private let center = UNUserNotificationCenter.current()
  // 主人刚点的那条的落点：应用可能是被通知叫起来的，看板还没开，先存着等它来取。
  private var clicked: Any?
  var onClick: (() -> Void)?

  // 要赶在启动完成前接上，点通知把应用叫起来的那一下才收得到。
  func attach() { center.delegate = self }

  func handle(_ body: [String: Any], reply: @escaping (Any?, String?) -> Void) {
    switch body["op"] as? String {
    case "badge": badge(body["count"] as? Int ?? 0); reply(NSNull(), nil)
    case "state": state { reply($0, nil) }
    case "settings":
      NSWorkspace.shared.open(URL(string: "x-apple.systempreferences:com.apple.Notifications-Settings.extension?id=\(Bundle.main.bundleIdentifier ?? "")")!)
      reply(NSNull(), nil)
    case "take": reply(clicked ?? NSNull(), nil); clicked = nil
    case "notify":
      guard let id = body["id"] as? String, let title = body["title"] as? String, let text = body["body"] as? String, let open = body["open"] else {
        reply(nil, "通知缺了字段"); return
      }
      let content = UNMutableNotificationContent()
      content.title = title; content.body = text; content.sound = .default; content.userInfo = ["open": open]
      // 只有系统还没问过时这句才会弹框；问过了直接给上次的答案，被拒了就不发。
      center.requestAuthorization(options: [.alert, .sound]) { [center] allowed, _ in
        if allowed { center.add(UNNotificationRequest(identifier: id, content: content, trigger: nil)) }
        DispatchQueue.main.async { self.state { reply($0, nil) } }
      }
    default: reply(nil, "不认识的操作")
    }
  }

  func badge(_ count: Int) { NSApp.dockTile.badgeLabel = count > 0 ? String(count) : nil }

  /** 人回到窗口前了：看板上都看得见，通知中心里不留。 */
  func clearDelivered() { center.removeAllDeliveredNotifications() }

  private func state(_ done: @escaping (String) -> Void) {
    center.getNotificationSettings { settings in
      let word = settings.authorizationStatus == .notDetermined ? "ask" : settings.authorizationStatus == .denied ? "denied" : "allowed"
      DispatchQueue.main.async { done(word) }
    }
  }

  // 看板刚打开、还没被点过时说不准自己在不在眼前，这里再拦一次：窗口就在最前面，不弹。
  func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification, withCompletionHandler done: @escaping (UNNotificationPresentationOptions) -> Void) {
    DispatchQueue.main.async { done(NSApp.isActive && NSApp.keyWindow != nil ? [] : [.banner, .list, .sound]) }
  }
  func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse, withCompletionHandler done: @escaping () -> Void) {
    let open = response.notification.request.content.userInfo["open"]
    DispatchQueue.main.async { self.clicked = open; self.onClick?(); done() }
  }
}
