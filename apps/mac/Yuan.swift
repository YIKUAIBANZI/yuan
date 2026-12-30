// 元 · Mac 窗口壳（ADR-052）。只是一个原生窗口装着看板，不碰账本、不读密钥；看板逻辑全在 apps/web。
// 看板地址优先级：--url 参数 > 环境变量 YUAN_BOARD_URL > 默认 http://yuan.localhost:7788/。
// 数据目录优先级：--data-dir 参数 > 环境变量 YUAN_DATA_DIR > ~/yuan-data。壳往这里写一次性码替人进门，绝不从服务器回应里取路径。
// 用默认看板地址时，连不上就自己在后台起 core，⌘Q 时停掉自己起的那个；终端里起的不碰。
// 全局快捷键（叫出、收起窗口）和看板读写它的口子 yuanShell 在 Hotkey.swift。
// 自检参数（build.sh 和验收用）：--snapshot <png> [--wait 秒] [--js <文件> --after 秒] [--appearance light|dark] [--size 宽x高]；--make-icon <png>。
import Cocoa
import CryptoKit
import WebKit

let argv = CommandLine.arguments
func arg(_ name: String) -> String? {
  guard let i = argv.firstIndex(of: name), i + 1 < argv.count else { return nil }
  return argv[i + 1]
}

let defaultURL = "http://yuan.localhost:7788/"
let boardURL = URL(string: arg("--url") ?? ProcessInfo.processInfo.environment["YUAN_BOARD_URL"] ?? defaultURL)!
let boardHost = (boardURL.host ?? "") + (boardURL.port.map { ":\($0)" } ?? "")
let dataDir = NSString(string: arg("--data-dir") ?? ProcessInfo.processInfo.environment["YUAN_DATA_DIR"] ?? "~/yuan-data").expandingTildeInPath

// 一次性码：格式必须和 apps/core/src/pairing.ts 的 createPairCode / readPairCode 对上——
// 字母表相同；文件 secrets/pair-code.json 正好 0600、属主是自己；hash 是码的 sha256 小写十六进制；expires_at 是 ISO 时间。
let pairAlphabet = Array("0123456789ABCDEFGHJKMNPQRSTVWXYZ")
func writePairCode() -> String? {
  let secrets = (dataDir as NSString).appendingPathComponent("secrets")
  var isDir: ObjCBool = false
  guard FileManager.default.fileExists(atPath: secrets, isDirectory: &isDir), isDir.boolValue else { return nil }
  let code = String((0..<10).map { _ in pairAlphabet[Int.random(in: 0..<pairAlphabet.count)] })
  let hash = SHA256.hash(data: Data(code.utf8)).map { String(format: "%02x", $0) }.joined()
  let iso = ISO8601DateFormatter(); iso.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
  let body = Data("{\"hash\":\"\(hash)\",\"expires_at\":\"\(iso.string(from: Date().addingTimeInterval(5 * 60)))\"}".utf8)
  // 先写临时文件再改名，读的一方不会看到写了一半的文件。
  let temp = (secrets as NSString).appendingPathComponent("pair-code.\(UUID().uuidString).tmp")
  let fd = open(temp, O_WRONLY | O_CREAT | O_EXCL, 0o600)
  guard fd >= 0 else { return nil }
  let written = fchmod(fd, 0o600) == 0 && body.withUnsafeBytes { write(fd, $0.baseAddress, body.count) } == body.count
  close(fd)
  guard written, rename(temp, (secrets as NSString).appendingPathComponent("pair-code.json")) == 0 else { unlink(temp); return nil }
  return code
}
// 上一张码还在盘上、没到期就接着用：core 没起时每 3 秒重试一次，不必每次都写盘。core 一启动就清码，文件没了自然换新的。
var lastPair: (code: String, at: Date)?
func pairCode() -> String? {
  let file = ((dataDir as NSString).appendingPathComponent("secrets") as NSString).appendingPathComponent("pair-code.json")
  if let last = lastPair, Date().timeIntervalSince(last.at) < 4 * 60, FileManager.default.fileExists(atPath: file) { return last.code }
  guard let code = writePairCode() else { return nil }
  lastPair = (code, Date())
  return code
}

// 给人照着跑的命令，规则和 apps/core/src/command.ts 的 yuanCommand 对齐：数据目录是 ~/yuan-data 就省掉 --data-dir；
// home 底下写成 ~；有不安全字符就整条单引号。入口路径是 build.sh 编进 Info.plist 的，不从服务器或上次运行里取；
// release.sh 打的包自己带着 core 和 node，用包里的 yuan 脚本。
func shellQuote(_ s: String) -> String { "'" + s.replacingOccurrences(of: "'", with: "'\\''") + "'" }
func shellPath(_ path: String, _ home: String) -> String {
  let plain = { (s: String) in s.range(of: "^[A-Za-z0-9_@%+=:,./-]+$", options: .regularExpression) != nil }
  if !plain(path) { return shellQuote(path) }
  if plain(home) && path.hasPrefix(home + "/") { return "~" + path.dropFirst(home.count) }
  return path
}
// 包里带的那份 core 的启动脚本；每次按 app 眼下的位置现算，主人会把它拖到别处。build.sh 打的包没有，是 nil。
let bundledCLI: String? = {
  let path = Bundle.main.bundlePath + "/Contents/Resources/core/yuan"
  return FileManager.default.isExecutableFile(atPath: path) ? path : nil
}()
func yuanCommand(_ args: String) -> String {
  let home = NSHomeDirectory()
  let dir = dataDir == (home as NSString).appendingPathComponent("yuan-data") ? "" : " --data-dir \(shellPath(dataDir, home))"
  let run = bundledCLI.map { shellPath($0, home) } ?? "node \(shellPath(Bundle.main.object(forInfoDictionaryKey: "YuanCoreEntry") as! String, home))"
  return "\(run)\(dir) \(args)"
}
func escapeHTML(_ s: String) -> String {
  s.replacingOccurrences(of: "&", with: "&amp;").replacingOccurrences(of: "<", with: "&lt;").replacingOccurrences(of: ">", with: "&gt;")
    .replacingOccurrences(of: "\"", with: "&quot;").replacingOccurrences(of: "'", with: "&#39;")
}

func hex(_ v: UInt32) -> NSColor {
  NSColor(srgbRed: CGFloat((v >> 16) & 0xFF) / 255, green: CGFloat((v >> 8) & 0xFF) / 255, blue: CGFloat(v & 0xFF) / 255, alpha: 1)
}
// token 开头的常量是 build.sh 从看板的 tokens.css 生成的。
let pageColor = NSColor(name: nil) { appearance in
  appearance.bestMatch(from: [.aqua, .darkAqua]) == .darkAqua ? hex(tokenPageDark) : hex(tokenPageLight)
}

// 看板页还没画出来时盖住窗口：底下是毛玻璃，不盖就会先闪一整窗玻璃。不接点击。
final class Cover: NSView {
  override func draw(_ dirtyRect: NSRect) { pageColor.setFill(); dirtyRect.fill() }
  override func hitTest(_ point: NSPoint) -> NSView? { nil }
}

// 图标：淡紫清水圆角底 + 水线色椭圆环（照 yuan-idle 精灵的比例用矢量画，放大不糊）。底色跟令牌走；描边和水线的两个紫看板里没有，只写在这里。
func renderIcon(size: CGFloat) -> NSImage {
  let px = Int(size)
  let rep = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: px, pixelsHigh: px, bitsPerSample: 8, samplesPerPixel: 4,
                             hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
  NSGraphicsContext.saveGraphicsState()
  NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: rep)
  let inset = size * 0.1
  let rect = NSRect(x: inset, y: inset, width: size - inset * 2, height: size - inset * 2)
  let shape = NSBezierPath(roundedRect: rect, xRadius: rect.width * 0.225, yRadius: rect.width * 0.225)
  NSGradient(starting: hex(tokenBubbleMeLight), ending: hex(tokenPageLight))!.draw(in: shape, angle: -70)
  hex(0x5C62D6).withAlphaComponent(0.16).setStroke(); shape.lineWidth = size * 0.004; shape.stroke()
  let w = rect.width * 0.56, h = w * 0.46
  let ring = NSBezierPath(ovalIn: NSRect(x: rect.midX - w / 2, y: rect.midY - h / 2, width: w, height: h))
  ring.lineWidth = w * 0.08; hex(0x6066DC).setStroke(); ring.stroke()
  NSGraphicsContext.restoreGraphicsState()
  let image = NSImage(size: NSSize(width: size, height: size)); image.addRepresentation(rep)
  return image
}
func writePNG(_ image: NSImage, to path: String) -> Bool {
  guard let tiff = image.tiffRepresentation, let rep = NSBitmapImageRep(data: tiff),
        let png = rep.representation(using: .png, properties: [:]) else { return false }
  return (try? png.write(to: URL(fileURLWithPath: path))) != nil
}

// 红绿灯落在看板左上角那一行的竖直中线上，行高就是 --h-head；横向间距照系统默认。
let lightsBand = CGFloat(tokenHeadHeight), lightsLeft: CGFloat = 19
// 三颗灯的间距跟系统走（macOS 26 是 23，之前是 20），建窗口时量原生的。
var lightsGap: CGFloat = 20
// 看板缩放了多少：那一行跟着变高变矮，灯本身不缩放。
var lightsZoom: CGFloat = 1

final class AppDelegate: NSObject, NSApplicationDelegate, NSWindowDelegate, NSMenuItemValidation, WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandler, WKScriptMessageHandlerWithReply {
  var window: NSWindow!
  var web: WKWebView!
  var cover: Cover?
  var retry: Timer?
  var showingOffline = false
  var offlineStarting = false
  var landingFromSplash = false
  var core: Process?
  var coreStarted = Date.distantPast
  var coreFailed = false
  // 从源码跑的壳不问 git。
  var gitSettled = bundledCLI == nil, gitChecking = false
  var restartThrottle = RestartThrottle()
  var lockedReloads = 0
  var lastMouseDown: NSEvent?
  let speech = SpeechBridge()
  let notices = NoticeBridge()
  let dockIcon = DockIcon(frame: NSRect(x: 0, y: 0, width: 128, height: 128))

  func applicationDidFinishLaunching(_ notification: Notification) {
    if let a = arg("--appearance") { NSApp.appearance = NSAppearance(named: a == "dark" ? .darkAqua : .aqua) }
    NSApp.applicationIconImage = Bundle.main.image(forResource: "Yuan") ?? renderIcon(size: 512)
    if arg("--snapshot") == nil { dockIcon.start() }
    buildMenu()

    let config = WKWebViewConfiguration()
    config.websiteDataStore = .default() // 看板会话的 cookie 存这里；进门靠每次载入时带上的一次性码，不用人配对。
    // 「登录 Codex」要等 core 给了授权页地址才开，那时已经不算点击，不放开就开不出去。
    config.preferences.javaScriptCanOpenWindowsAutomatically = true
    // 看板手动切日夜时，窗口外观跟着切，红绿灯和标题栏底色才对得上。
    let themeJS = """
    (() => { const post = () => window.webkit.messageHandlers.theme.postMessage(document.documentElement.dataset.theme || 'system');
      new MutationObserver(post).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] }); post(); })();
    """
    config.userContentController.addUserScript(WKUserScript(source: themeJS, injectionTime: .atDocumentEnd, forMainFrameOnly: true))
    config.userContentController.add(self, name: "theme")
    // 页面每次问清进没进门都会动一下 <html data-locked>：锁着就换一张新码重载，进来了就清零重试次数。
    let lockedJS = """
    new MutationObserver(() => window.webkit.messageHandlers.locked.postMessage(document.documentElement.hasAttribute('data-locked')))
      .observe(document.documentElement, { attributes: true, attributeFilter: ['data-locked'] });
    """
    config.userContentController.addUserScript(WKUserScript(source: lockedJS, injectionTime: .atDocumentStart, forMainFrameOnly: true))
    config.userContentController.add(self, name: "locked")
    config.userContentController.add(self, name: "copy")
    config.userContentController.add(self, name: "core")
    // 红绿灯画在看板左上角：给 <html> 打 data-mac-lights，看板按它让出位置；
    // data-mac-vibrant 告诉看板窗口底下是毛玻璃，html/body 透明、左栏只罩一层 --side-glass。都只对看板页，浏览器里打开不受影响。
    // 没有标题栏了，页面里标了 data-drag 的空白处按下就拖窗，双击按系统设置缩放。
    let chromeJS = """
    if (location.host === '\(boardHost)') { document.documentElement.setAttribute('data-mac-lights', ''); document.documentElement.setAttribute('data-mac-vibrant', ''); }
    addEventListener('mousedown', e => {
      if (e.button !== 0 || !e.target.closest('[data-drag]') || e.target.closest('button,a,input,textarea,select,[role=separator],[popover]')) return;
      e.preventDefault(); window.webkit.messageHandlers.drag.postMessage(e.detail >= 2 ? 'zoom' : 'drag');
    });
    """
    config.userContentController.addUserScript(WKUserScript(source: chromeJS, injectionTime: .atDocumentStart, forMainFrameOnly: true))
    config.userContentController.add(self, name: "drag")
    // 看板的设置页读写全局快捷键：postMessage({ op: 'get' }) 或 ({ op: 'set', hotkey })，拿到的是 Promise。
    config.userContentController.addScriptMessageHandler(self, contentWorld: .page, name: "yuanShell")
    config.userContentController.addScriptMessageHandler(self, contentWorld: .page, name: "yuanSpeech")
    speech.onEvent = { [weak self] event in
      guard let data = try? JSONSerialization.data(withJSONObject: event), let json = String(data: data, encoding: .utf8) else { return }
      self?.web.evaluateJavaScript("window.dispatchEvent(new CustomEvent('yuan:speech', {detail: \(json)}))")
    }
    config.userContentController.addScriptMessageHandler(self, contentWorld: .page, name: "yuanNotify")
    notices.onClick = { [weak self] in
      self?.bringForward()
      self?.web.evaluateJavaScript("window.dispatchEvent(new Event('yuan:notice'))")
    }
    notices.attach()
    // 窗口收起来以后看板还得接着算角标、发通知，不让系统把网页停掉。
    if #available(macOS 14.0, *) { config.preferences.inactiveSchedulingPolicy = .none }
    // performDrag 要拿原生的按下事件，网页那头的消息到了再用它。
    NSEvent.addLocalMonitorForEvents(matching: .leftMouseDown) { [weak self] e in self?.lastMouseDown = e; return e }

    var size = NSSize(width: 1320, height: 860)
    if let s = arg("--size")?.split(separator: "x"), s.count == 2, let w = Double(s[0]), let h = Double(s[1]) { size = NSSize(width: w, height: h) }
    window = NSWindow(contentRect: NSRect(origin: .zero, size: size),
                      styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView],
                      backing: .buffered, defer: false)
    window.title = "元"
    window.titleVisibility = .hidden
    window.titlebarAppearsTransparent = true
    // 系统只给带工具栏的窗口那种大圆角（约 26pt，备忘录、访达一样），没工具栏只有 17pt；挂一条空的拿到它，里面什么都不放。
    window.toolbar = NSToolbar()
    window.toolbarStyle = .unified
    window.backgroundColor = pageColor
    window.minSize = NSSize(width: 380, height: 520)
    window.delegate = self
    window.isReleasedWhenClosed = false
    if arg("--snapshot") == nil { window.setFrameAutosaveName("YuanMain") }
    if arg("--size") != nil || !window.setFrameUsingName("YuanMain") { window.center() }

    // 灯距比 20 宽出来的那一点，看板左上角跟着多让出来。
    if let close = window.standardWindowButton(.closeButton), let mini = window.standardWindowButton(.miniaturizeButton) {
      lightsGap = mini.frame.minX - close.frame.minX
      let extraJS = "if (location.host === '\(boardHost)') document.documentElement.style.setProperty('--lights-extra', '\((lightsGap - 20) * 2)px')"
      config.userContentController.addUserScript(WKUserScript(source: extraJS, injectionTime: .atDocumentStart, forMainFrameOnly: true))
    }
    web = WKWebView(frame: .zero, configuration: config)
    web.navigationDelegate = self
    web.uiDelegate = self
    web.setValue(false, forKey: "drawsBackground") // 看板透明的地方（左栏）露出底下的毛玻璃。
    web.underPageBackgroundColor = .clear
    // 捏合不缩放整个看板；预览里的图自己接这个手势（网页里的 gesture 事件照样发）。
    web.allowsMagnification = false

    // 窗口底是系统的侧栏毛玻璃，跟窗口外观走日夜；看板铺在上面，只有左栏透明。
    let glass = NSVisualEffectView()
    glass.material = .sidebar
    glass.blendingMode = .behindWindow
    glass.state = .followsWindowActiveState
    window.contentView = glass
    web.frame = glass.bounds
    web.autoresizingMask = [.width, .height]
    glass.addSubview(web)
    coverUp()
    load()
    window.makeKeyAndOrderFront(nil)
    placeLights()
    NSApp.activate(ignoringOtherApps: true)
    startHotkey { [weak self] in self?.toggleWindow() }
    NSWorkspace.shared.notificationCenter.addObserver(forName: NSWorkspace.didWakeNotification, object: nil, queue: .main) { [weak self] _ in
      self?.handleWake()
    }
    if let out = arg("--snapshot") { selfCheck(out) }
  }

  // 每次载入都带着码：已有会话时页面直接进看板并抹掉码，没有时拿码换会话。
  func load() {
    var parts = URLComponents(url: boardURL, resolvingAgainstBaseURL: false)!
    if let code = pairCode() { parts.fragment = "pair=\(code)" }
    web.load(URLRequest(url: parts.url!))
  }

  // 双击就能用：连不上 core 时自己在后台起一个。经登录 shell 起，PATH 和终端里一样，工人（claude、codex）才找得到；
  // exec 成 node 本身（包里的 yuan 脚本最后也是 exec），⌘Q 时发的 SIGTERM 直接到 core。输出追加到 logs/app.log，太大了先轮换。
  // 起来不到 10 秒就退了是起不来（锁被别的 core 占着、配置坏了），不再自动拉，离线页给命令让人在终端里看报错。
  func startCore() -> Bool {
    if let c = core, c.isRunning { return true }
    guard boardURL.absoluteString == defaultURL, arg("--snapshot") == nil, !coreFailed else { return false }
    // 还没问完 git 就先不起，继续显示开屏。
    guard gitSettled else { checkGit(); return true }
    let run = bundledCLI.map { [$0] } ?? ["node", Bundle.main.object(forInfoDictionaryKey: "YuanCoreEntry") as! String]
    let p = Process()
    p.executableURL = URL(fileURLWithPath: "/bin/zsh")
    p.arguments = ["-l", "-c", "exec \"$@\"", "yuan"] + run + ["--data-dir", dataDir, "start"]
    p.currentDirectoryURL = URL(fileURLWithPath: NSHomeDirectory())
    let logPath = (dataDir as NSString).appendingPathComponent("logs/app.log")
    rotateLog(logPath)
    let fd = open(logPath, O_WRONLY | O_CREAT | O_APPEND, 0o644)
    let log = fd >= 0 ? FileHandle(fileDescriptor: fd, closeOnDealloc: true) : FileHandle.nullDevice
    p.standardInput = FileHandle.nullDevice
    p.standardOutput = log
    p.standardError = log
    p.terminationHandler = { [weak self] ended in
      DispatchQueue.main.async {
        guard let self, self.core === ended else { return }
        self.coreFailed = Date().timeIntervalSince(self.coreStarted) < 10
        // 在离线页等着的马上再试一次；在看板上的留着不动，它会报断线，由 superviseCore 拉起来。
        if self.showingOffline { self.retry?.invalidate(); self.load() }
      }
    }
    guard (try? p.run()) != nil else { return false }
    core = p; coreStarted = Date()
    return true
  }

  // 装好的应用起 core 前先看有没有能跑的 git，一次启动只问一回：没有它元记不住东西，也派不了活。
  func checkGit() {
    guard !gitChecking else { return }
    gitChecking = true
    DispatchQueue.global(qos: .userInitiated).async {
      let path = loginPath(), found = hasGit(path: path)
      DispatchQueue.main.async { found ? self.gitDone() : self.askForGit(path) }
    }
  }
  func askForGit(_ path: String) {
    let ask = NSAlert()
    ask.messageText = "元要用 Apple 的命令行工具"
    ask.informativeText = "没有它，元记不住东西，也派不了活。"
    ask.addButton(withTitle: "安装")
    ask.addButton(withTitle: "先不装")
    ask.beginSheetModal(for: window) { [weak self] in $0 == .alertFirstButtonReturn ? self?.installGit(path) : self?.gitDone() }
  }
  // 下载和进度都在系统自己的安装框里。那边取消了不会告诉我们，所以这张一直留着「先不装」；装好了自己收起来。
  func installGit(_ path: String) {
    let wait = NSAlert(), errors = Pipe()
    wait.messageText = "正在装 Apple 的命令行工具"
    wait.informativeText = "装好后元会自己启动。"
    if capture("/usr/bin/xcode-select", ["--install"], errors: errors) == nil {
      wait.messageText = "命令行工具没装成"
      wait.informativeText = String(decoding: errors.fileHandleForReading.readDataToEndOfFile(), as: UTF8.self)
    }
    wait.addButton(withTitle: "先不装")
    let poll = Timer.scheduledTimer(withTimeInterval: 3, repeats: true) { [weak self] _ in
      if hasGit(path: path) { self?.window.endSheet(wait.window) }
    }
    wait.beginSheetModal(for: window) { [weak self] _ in poll.invalidate(); self?.gitDone() }
  }
  // 离线页上重新载入：连不上就照常走到起 core；等的时候别处已经起了一个，就直接进看板。
  func gitDone() {
    gitSettled = true
    if showingOffline { retry?.invalidate(); load() } else { _ = startCore() }
  }

  // 运行期监督：前端报控制面失联或系统唤醒时，若自己没管着且外部没有活锁，就按节流策略拉起 core 并叫醒前端重连。
  func superviseCore() {
    guard boardURL.absoluteString == defaultURL, arg("--snapshot") == nil else { return }
    let decision = decideSupervision(managedRunning: core?.isRunning == true, lock: inspectCoreLock(dataDir: dataDir), throttle: &restartThrottle)
    if decision == .spawn {
      coreFailed = false
      if startCore() {
        DispatchQueue.main.asyncAfter(deadline: .now() + 1) { [weak self] in self?.dispatchWake() }
      }
    }
  }
  func dispatchWake() {
    guard !showingOffline else { return }
    web.evaluateJavaScript("window.dispatchEvent(new Event('yuan:wake'))")
  }
  func handleWake() {
    superviseCore()
    dispatchWake()
  }

  // 核心没起或连不上：自己在拉 core 时显示开屏，每 0.2 秒重试（它一秒多就起来，隔久了是白等）；拉不起来时原生页是标题和一条点了就复制的启动命令，每 3 秒重试。不弹窗。
  func showOffline(_ error: Error) {
    let starting = startCore()
    retry?.invalidate()
    retry = Timer.scheduledTimer(withTimeInterval: starting ? 0.2 : 3, repeats: false) { [weak self] _ in self?.load() }
    // 已经是这一页就不重画：重试失败时页面原封不动，悬停和复制后的对勾不被打断。
    guard !showingOffline || offlineStarting != starting else { return }
    showingOffline = true
    notices.badge(0) // 看板不在了，数字没人更新；连上后它会再报一次。
    offlineStarting = starting
    if starting {
      web.loadHTMLString(splashHTML, baseURL: nil)
      return
    }
    let cmd = escapeHTML(yuanCommand("start"))
    let body = """
    <h1>元没在运行</h1>
    <button type="button" class="cmd" title="复制" aria-label="复制 \(cmd)"><code>\(cmd)</code><span class="cmd-mark">
    <svg class="off" viewBox="0 0 16 16" aria-hidden="true"><rect x="5.5" y="5.5" width="7.5" height="7.5" rx="1.6"/><path d="M10.5 5.5V4.1A1.1 1.1 0 0 0 9.4 3H4.1A1.1 1.1 0 0 0 3 4.1v5.3a1.1 1.1 0 0 0 1.1 1.1h1.4"/></svg>
    <svg class="on" viewBox="0 0 16 16" aria-hidden="true"><path d="M3.5 8.4 6.5 11.2 12.5 4.8"/></svg></span></button>
    """
    // 取值全用 tokens.css 的变量；.cmd 照 base.css，图标照 icon.tsx。
    let html = """
    <!doctype html><meta charset="utf-8"><style>
    \(tokensCSS)
    body{margin:0;height:100vh;display:grid;place-items:center;background:var(--page);color:var(--ink);font:var(--f-m)/var(--lh) var(--sans)}
    main{display:flex;flex-direction:column;align-items:center;gap:var(--s3);box-sizing:border-box;width:100%;max-width:var(--measure);padding:0 var(--s4)}
    h1{font-size:17px;font-weight:500;margin:0}
    .cmd{display:flex;align-items:center;gap:var(--s2);max-width:100%;min-height:var(--h-l);padding:var(--s1) var(--s1) var(--s1) var(--s3);border:none;border-radius:var(--r-row);
      background:var(--code);color:var(--ink);font-family:var(--mono);font-size:var(--f-code);text-align:left;transition:background-color var(--t-1) ease,transform var(--t-1) ease}
    .cmd:hover{background:var(--pressed)} .cmd:active{transform:scale(.99)}
    .cmd code{flex:1 1 auto;min-width:0;overflow-wrap:anywhere;font:inherit}
    .cmd-mark{flex:none;width:var(--h-m);height:var(--h-m);display:inline-flex;align-items:center;justify-content:center;color:var(--ink-2)}
    .cmd[data-copied] .cmd-mark{color:var(--accent)}
    .cmd .on,.cmd[data-copied] .off{display:none} .cmd[data-copied] .on{display:block}
    svg{width:16px;height:16px;fill:none;stroke:currentColor;stroke-width:1.5;stroke-linecap:round;stroke-linejoin:round}
    </style><body data-drag=""><main>\(body)</main>
    <script>
    // 这页不是安全上下文，navigator.clipboard 用不了，交给原生写剪贴板；之后 1.5 秒显示对勾，和看板的命令条一样。
    const b = document.querySelector('.cmd'); let t;
    if (b) b.onclick = () => { window.webkit.messageHandlers.copy.postMessage(''); b.setAttribute('data-copied', ''); clearTimeout(t); t = setTimeout(() => b.removeAttribute('data-copied'), 1500); };
    </script>
    """
    web.loadHTMLString(html, baseURL: nil)
  }

  // MARK: 导航
  func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) { showOffline(error) }
  func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
    speech.cancel()
    // 连上了（哪怕是终端里起的那个）就清掉「起不来」：它之后停了，壳照样会自己再起。
    landingFromSplash = showingOffline && offlineStarting && webView.url?.host == boardURL.host
    if webView.url?.host == boardURL.host { showingOffline = false; coreFailed = false; coverUp() }
  }
  func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
    if window.styleMask.contains(.fullScreen) { setLightsAttr(false) }
    sendLightsZoom()
    coverDown()
    if landingFromSplash {
      landingFromSplash = false
      webView.evaluateJavaScript(splashHandoff)
    }
  }
  func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
    if (error as NSError).code != NSURLErrorCancelled { showOffline(error) }
  }
  func webViewWebContentProcessDidTerminate(_ webView: WKWebView) { load() }
  func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
    // 看板以外的链接交给默认浏览器，窗口里只放看板。
    if let url = action.request.url, action.navigationType == .linkActivated, url.host != boardURL.host || url.port != boardURL.port {
      NSWorkspace.shared.open(url); decisionHandler(.cancel); return
    }
    decisionHandler(.allow)
  }
  // 看板为了躲浏览器的弹窗拦截会先开一个空标签再跳；壳里不给空标签，看板拿到地址后会再开一次。
  func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for action: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
    if let url = action.request.url, !["", "about:blank"].contains(url.absoluteString) { NSWorkspace.shared.open(url) }
    return nil
  }
  // 网页里的选文件框：WKWebView 自己不弹，不接这个回调「添加文件」就点不动。
  func webView(_ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping ([URL]?) -> Void) {
    let panel = NSOpenPanel()
    panel.allowsMultipleSelection = parameters.allowsMultipleSelection
    panel.beginSheetModal(for: window) { completionHandler($0 == .OK ? panel.urls : nil) }
  }
  func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
    if message.name == "copy" {
      NSPasteboard.general.clearContents(); NSPasteboard.general.setString(yuanCommand("start"), forType: .string)
      return
    }
    if message.name == "core" {
      if message.body as? String == "up" { coreFailed = false; restartThrottle.reset() }
      else if message.body as? String == "down" { superviseCore() }
      return
    }
    if message.name == "locked" {
      // 连续最多再试 3 次；进了看板清零。
      if message.body as? Bool == true { if lockedReloads < 3 { lockedReloads += 1; lastPair = nil; load() } } else { lockedReloads = 0 }
      return
    }
    if message.name == "drag" {
      if message.body as? String == "zoom" { zoomByDoubleClick() } else if let e = lastMouseDown { window.performDrag(with: e) }
      return
    }
    guard arg("--appearance") == nil, let theme = message.body as? String else { return }
    window.appearance = theme == "dark" ? NSAppearance(named: .darkAqua) : theme == "light" ? NSAppearance(named: .aqua) : nil
  }

  // 只认自己加载的看板页发来的话：主框架、同一个地址，而且眼下不是离线页。
  func fromBoard(_ message: WKScriptMessage) -> Bool {
    let origin = message.frameInfo.securityOrigin
    return message.frameInfo.isMainFrame && origin.protocol == boardURL.scheme && origin.host == boardURL.host
      && origin.port == (boardURL.port ?? (boardURL.scheme == "https" ? 443 : 80)) && !showingOffline
  }

  func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage, replyHandler: @escaping (Any?, String?) -> Void) {
    if message.name == "yuanNotify" {
      guard fromBoard(message), let body = message.body as? [String: Any] else { replyHandler(nil, "只能从元看板发通知"); return }
      notices.handle(body, reply: replyHandler)
      return
    }
    if message.name == "yuanSpeech" {
      guard fromBoard(message), let body = message.body as? [String: Any] else {
        replyHandler(nil, "只能从元看板使用语音输入"); return
      }
      switch (body["op"] as? String, body["permission"] as? String) {
      case ("permissions", _): replyHandler(speech.permissions(), nil); return
      case ("grant", "microphone"?), ("grant", "speech"?): speech.grant(body["permission"] as! String) { replyHandler($0, nil) }; return
      default: break
      }
      do { try speech.handle(body); replyHandler(NSNull(), nil) }
      catch { replyHandler(nil, error.localizedDescription) }
      return
    }
    guard let body = message.body as? [String: Any], let op = body["op"] as? String, op == "get" || op == "set" else {
      replyHandler(nil, "不认识的操作"); return
    }
    if op == "set" {
      let value = body["hotkey"]
      guard value is String || value is NSNull else { replyHandler(nil, "认不出这个组合键"); return }
      do { try setHotkey(value as? String) } catch { replyHandler(nil, (error as! HotkeyError).reason); return }
    }
    replyHandler(["hotkey": currentHotkey.map { $0.text as Any } ?? NSNull()], nil)
  }

  // 全局快捷键：元在最前就收起（hide 把焦点还给刚才那个应用），否则叫到最前。
  func toggleWindow() {
    if NSApp.isActive && window.isVisible && !window.isMiniaturized { speech.cancel(); NSApp.hide(nil); return }
    bringForward()
  }
  func bringForward() {
    window.makeKeyAndOrderFront(nil)
    NSApp.activate(ignoringOtherApps: true)
  }
  func applicationDidBecomeActive(_ notification: Notification) { notices.clearDelivered() }

  // 双击标题栏的系统设置：最小化、什么都不做，或（默认）缩放。
  func zoomByDoubleClick() {
    switch UserDefaults.standard.string(forKey: "AppleActionOnDoubleClick") {
    case "Minimize": window.performMiniaturize(nil)
    case "None": break
    default: window.performZoom(nil)
    }
  }

  // 系统重排标题栏时（缩放、改标题、睡眠唤醒、换屏……）会把红绿灯和装它的那层放回原位，
  // 所以盯着那层和关闭钮的尺寸，一被动就等这轮排版完再摆回来。
  // 装红绿灯的那层会吞掉它底下的点击，所以只留红绿灯那一小块：标题行那么高、刚好装下三个钮宽，钮在里面竖直居中。
  var watchingLights = false
  func placeLights() {
    guard !window.styleMask.contains(.fullScreen), let close = window.standardWindowButton(.closeButton),
          let container = close.superview?.superview else { return }
    if !watchingLights {
      watchingLights = true
      for v in [container, close] {
        v.postsFrameChangedNotifications = true
        NotificationCenter.default.addObserver(forName: NSView.frameDidChangeNotification, object: v, queue: nil) { [weak self] _ in
          DispatchQueue.main.async { self?.placeLights() }
        }
      }
    }
    let band = lightsBand * lightsZoom
    var frame = container.frame
    frame.size = NSSize(width: lightsLeft * 2 + lightsGap * 2 + close.frame.width, height: band)
    frame.origin.y = window.frame.height - band
    if container.frame != frame { container.frame = frame }
    // 窗口上沿那圈高光和顶角是这层里的装饰视图画的，跟着缩窄就会在红绿灯右边画出一个假的右上角；拉回整窗宽，伸出去的部分不接点击。
    if let decoration = container.subviews.first(where: { String(describing: type(of: $0)).contains("Decoration") }) {
      let full = NSRect(x: 0, y: 0, width: window.frame.width, height: band)
      if decoration.frame != full { decoration.frame = full }
    }
    for (i, kind) in [NSWindow.ButtonType.closeButton, .miniaturizeButton, .zoomButton].enumerated() {
      guard let b = window.standardWindowButton(kind) else { continue }
      let origin = NSPoint(x: lightsLeft + CGFloat(i) * lightsGap, y: (band - b.frame.height) / 2)
      if b.frame.origin != origin { b.setFrameOrigin(origin) }
    }
  }
  func windowDidResize(_ notification: Notification) { placeLights() }
  // 全屏时红绿灯不在，看板收回让出的位置。
  func setLightsAttr(_ on: Bool) {
    web.evaluateJavaScript("location.host === '\(boardHost)' && document.documentElement.toggleAttribute('data-mac-lights', \(on))")
  }
  // 带工具栏的窗口全屏后顶上会常驻一条工具栏盖住看板，全屏期间把那条空工具栏藏掉。
  func windowWillEnterFullScreen(_ notification: Notification) { window.toolbar?.isVisible = false; setLightsAttr(false) }
  func windowDidExitFullScreen(_ notification: Notification) { window.toolbar?.isVisible = true; setLightsAttr(true); placeLights() }

  func coverUp() {
    guard cover == nil else { return }
    let c = Cover(frame: window.contentView!.bounds)
    c.autoresizingMask = [.width, .height]
    window.contentView!.addSubview(c)
    cover = c
  }
  // 离线页自己是不透明底，载完也一样揭开。
  func coverDown() {
    guard let c = cover else { return }
    cover = nil
    NSAnimationContext.runAnimationGroup({ $0.duration = 0.18; c.animator().alphaValue = 0 }) { c.removeFromSuperview() }
  }

  // MARK: 窗口：关掉只是藏起来，点 Dock 图标再出来；⌘Q 才退出。
  func windowShouldClose(_ sender: NSWindow) -> Bool { speech.cancel(); sender.orderOut(nil); return false }
  func applicationDidHide(_ notification: Notification) { speech.cancel() }
  // 退出元就停掉自己起的 core（它收到 SIGTERM 自己收尾，不用等它）。
  func applicationWillTerminate(_ notification: Notification) { speech.cancel(); if let c = core, c.isRunning { c.terminate() } }
  func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
    dockIcon.poke()
    window.makeKeyAndOrderFront(nil); return true
  }

  // 已经在看板上时不能用 load()：网址只差 # 后面那张码，WebKit 当页内跳转，页面不会重来。
  @objc func reloadBoard(_ sender: Any?) {
    lockedReloads = 0
    if showingOffline { retry?.invalidate(); load() } else { web.reload() }
  }
  @objc func zoomIn(_ sender: Any?) { zoom(to: min(web.pageZoom + 0.1, 2)) }
  @objc func zoomOut(_ sender: Any?) { zoom(to: max(web.pageZoom - 0.1, 0.6)) }
  @objc func zoomReset(_ sender: Any?) { zoom(to: 1) }
  func zoom(to zoom: CGFloat) {
    web.pageZoom = zoom
    lightsZoom = zoom
    placeLights()
    sendLightsZoom()
  }
  // 网页量不到 pageZoom，壳告诉它，它才知道灯在它的尺寸里占多宽。
  func sendLightsZoom() {
    web.evaluateJavaScript("location.host === '\(boardHost)' && document.documentElement.style.setProperty('--lights-zoom', '\(lightsZoom)')")
  }
  // 设置、旁聊、新建对话、搜索：交给看板自己开，快捷键和看板里的一样。
  @objc func boardCommand(_ sender: NSMenuItem) {
    web.evaluateJavaScript("window.dispatchEvent(new CustomEvent('yuan:command', { detail: '\(sender.representedObject as! String)' }))")
  }
  func validateMenuItem(_ item: NSMenuItem) -> Bool { item.action != #selector(boardCommand(_:)) || !showingOffline }

  func buildMenu() {
    let main = NSMenu()
    func submenu(_ title: String, _ items: [NSMenuItem]) {
      let host = NSMenuItem(); let menu = NSMenu(title: title)
      items.forEach(menu.addItem); host.submenu = menu; main.addItem(host)
    }
    func item(_ title: String, _ action: Selector?, _ key: String, _ mods: NSEvent.ModifierFlags = .command, target: AnyObject? = nil) -> NSMenuItem {
      let i = NSMenuItem(title: title, action: action, keyEquivalent: key); i.keyEquivalentModifierMask = mods; i.target = target; return i
    }
    func command(_ title: String, _ name: String, _ key: String, _ mods: NSEvent.ModifierFlags = .command) -> NSMenuItem {
      let i = item(title, #selector(boardCommand(_:)), key, mods, target: self); i.representedObject = name; return i
    }
    submenu("元", [
      item("关于元", #selector(NSApplication.orderFrontStandardAboutPanel(_:)), ""), .separator(),
      command("设置…", "settings", ","), .separator(),
      item("隐藏元", #selector(NSApplication.hide(_:)), "h"),
      item("隐藏其他", #selector(NSApplication.hideOtherApplications(_:)), "h", [.command, .option]), .separator(),
      item("退出元", #selector(NSApplication.terminate(_:)), "q"),
    ])
    submenu("文件", [command("旁聊", "side", "n"), command("新建对话", "new-conversation", "n", [.command, .shift]), command("搜索", "search", "k")])
    submenu("编辑", [
      item("撤销", Selector(("undo:")), "z"), item("重做", Selector(("redo:")), "z", [.command, .shift]), .separator(),
      item("剪切", #selector(NSText.cut(_:)), "x"), item("拷贝", #selector(NSText.copy(_:)), "c"),
      item("粘贴", #selector(NSText.paste(_:)), "v"), item("全选", #selector(NSText.selectAll(_:)), "a"),
    ])
    submenu("显示", [
      item("重新载入", #selector(reloadBoard(_:)), "r", target: self), .separator(),
      command("显示／隐藏侧边栏", "sidebar", "s", [.command, .control]), command("显示／隐藏右栏", "workspace", "\\"), .separator(),
      item("实际大小", #selector(zoomReset(_:)), "0", target: self),
      item("放大", #selector(zoomIn(_:)), "=", target: self), item("缩小", #selector(zoomOut(_:)), "-", target: self), .separator(),
      item("进入全屏", #selector(NSWindow.toggleFullScreen(_:)), "f", [.command, .control]),
    ])
    let windowMenu = NSMenu(title: "窗口")
    [item("最小化", #selector(NSWindow.performMiniaturize(_:)), "m"), item("缩放", #selector(NSWindow.performZoom(_:)), ""),
     item("关闭", #selector(NSWindow.performClose(_:)), "w")].forEach(windowMenu.addItem)
    let windowHost = NSMenuItem(); windowHost.submenu = windowMenu; main.addItem(windowHost)
    NSApp.mainMenu = main
    NSApp.windowsMenu = windowMenu
  }

  // 网页快照里没有原生的红绿灯，照它们在窗口里的位置补画上去，走查时才看得到它们落在哪。
  func withLights(_ page: NSImage) -> NSImage {
    let out = NSImage(size: page.size)
    out.lockFocus()
    page.draw(in: NSRect(origin: .zero, size: page.size))
    for kind in [NSWindow.ButtonType.closeButton, .miniaturizeButton, .zoomButton] {
      guard let b = window.standardWindowButton(kind), let rep = b.bitmapImageRepForCachingDisplay(in: b.bounds) else { continue }
      b.cacheDisplay(in: b.bounds, to: rep)
      rep.draw(in: b.convert(b.bounds, to: nil))
    }
    out.unlockFocus()
    return out
  }

  // 自检：等页面加载，可选执行一段脚本，再把窗口内容存成 PNG 后退出。
  func selfCheck(_ out: String) {
    let wait = Double(arg("--wait") ?? "3") ?? 3, after = Double(arg("--after") ?? "2") ?? 2
    DispatchQueue.main.asyncAfter(deadline: .now() + wait) { [self] in
      let shoot = {
        self.web.takeSnapshot(with: nil) { image, error in
          let ok = image.map { writePNG(self.withLights($0), to: out) } ?? false
          FileHandle.standardError.write("snapshot \(ok ? "ok" : "fail \(String(describing: error))") url=\(self.web.url?.absoluteString ?? "-") offline=\(self.showingOffline)\n".data(using: .utf8)!)
          exit(ok ? 0 : 1)
        }
      }
      guard let file = arg("--js"), let js = try? String(contentsOfFile: file, encoding: .utf8) else { shoot(); return }
      self.web.evaluateJavaScript(js) { _, error in
        if let error { FileHandle.standardError.write("js error \(error)\n".data(using: .utf8)!) }
        DispatchQueue.main.asyncAfter(deadline: .now() + after, execute: shoot)
      }
    }
  }
}

// 壳的顶层语句只放在入口里。
@main enum Main {
  static func main() {
    if let out = arg("--make-icon") {
      _ = NSApplication.shared
      exit(writePNG(renderIcon(size: 1024), to: out) ? 0 : 1)
    }
    let app = NSApplication.shared
    let delegate = AppDelegate()
    app.delegate = delegate
    app.setActivationPolicy(.regular)
    app.run()
  }
}
