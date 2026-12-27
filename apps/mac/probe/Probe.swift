// 和 Mac 壳同一个引擎（系统 WKWebView）的探针：载入看板、注入一段量测脚本、收结果、拍快照。
// e2e 只跑 Chromium，WebKit 才有的毛病（伪元素上的自定义属性不跟过渡、clientWidth 少减一边槽位）靠它量。
// 关掉窗口遮挡检测：屏幕锁着或窗口被挡住时页面也照常出帧。只是量测工具，不进 元.app。
import Cocoa
import WebKit

setvbuf(stdout, nil, _IONBF, 0)
let args = CommandLine.arguments
let url = URL(string: args[1])!
let script = try! String(contentsOfFile: args[2], encoding: .utf8)
let outDir = args[3]
let vibrant = args.contains("--vibrant")
let dark = args.contains("--dark")

final class Probe: NSObject, NSApplicationDelegate, WKScriptMessageHandler, WKNavigationDelegate {
  var window: NSWindow!
  var web: WKWebView!
  let activity = ProcessInfo.processInfo.beginActivity(options: [.userInitiated, .latencyCritical, .idleSystemSleepDisabled], reason: "probe")
  func applicationDidFinishLaunching(_ n: Notification) {
    NSApp.appearance = NSAppearance(named: dark ? .darkAqua : .aqua)
    let config = WKWebViewConfiguration()
    config.websiteDataStore = .nonPersistent()
    let host = url.host! + (url.port.map { ":\($0)" } ?? "")
    if vibrant {
      config.userContentController.addUserScript(WKUserScript(source: "if (location.host === '\(host)') { document.documentElement.setAttribute('data-mac-lights', ''); document.documentElement.setAttribute('data-mac-vibrant', ''); }", injectionTime: .atDocumentStart, forMainFrameOnly: true))
    }
    config.userContentController.addUserScript(WKUserScript(source: script, injectionTime: .atDocumentEnd, forMainFrameOnly: true))
    config.userContentController.add(self, name: "probe")
    window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: args.contains("--wide") ? 1800 : 1320, height: 860), styleMask: [.titled, .closable, .resizable, .fullSizeContentView], backing: .buffered, defer: false)
    window.titlebarAppearsTransparent = true
    web = WKWebView(frame: .zero, configuration: config)
    web.navigationDelegate = self
    if vibrant { web.setValue(false, forKey: "drawsBackground"); web.underPageBackgroundColor = .clear }
    let sel = NSSelectorFromString("_setWindowOcclusionDetectionEnabled:")
    if web.responds(to: sel) {
      typealias F = @convention(c) (AnyObject, Selector, Bool) -> Void
      unsafeBitCast(web.method(for: sel), to: F.self)(web, sel, false)
    }
    let glass = NSVisualEffectView(); glass.material = .sidebar; glass.blendingMode = .behindWindow; glass.state = .active
    window.contentView = glass
    web.frame = glass.bounds; web.autoresizingMask = [.width, .height]; glass.addSubview(web)
    window.center(); window.makeKeyAndOrderFront(nil); NSApp.activate(ignoringOtherApps: true)
    web.load(URLRequest(url: url))
    DispatchQueue.main.asyncAfter(deadline: .now() + 240) { print("timeout"); exit(2) }
  }
  func webView(_ w: WKWebView, didFinish nav: WKNavigation!) { print("loaded") }
  func webViewWebContentProcessDidTerminate(_ w: WKWebView) { print("webcontent-terminated") }
  func webView(_ w: WKWebView, didFail nav: WKNavigation!, withError e: Error) { print("fail", e) }
  func webView(_ w: WKWebView, didFailProvisionalNavigation nav: WKNavigation!, withError e: Error) { print("failp", e) }
  func userContentController(_ c: WKUserContentController, didReceive m: WKScriptMessage) {
    guard let s = m.body as? String else { return }
    if s.hasPrefix("snap:") {
      let name = String(s.dropFirst(5))
      web.takeSnapshot(with: nil) { img, _ in
        if let img, let tiff = img.tiffRepresentation, let rep = NSBitmapImageRep(data: tiff), let png = rep.representation(using: .png, properties: [:]) {
          try? png.write(to: URL(fileURLWithPath: "\(outDir)/\(name).png")); print("snap", name)
        }
      }
      return
    }
    try? s.write(toFile: "\(outDir)/result.json", atomically: true, encoding: .utf8)
    if s.contains("\"done\":true") { print("done"); DispatchQueue.main.asyncAfter(deadline: .now() + 1) { exit(0) } }
  }
}
let app = NSApplication.shared
let probe = Probe()
app.delegate = probe
app.setActivationPolicy(.accessory)
app.run()
