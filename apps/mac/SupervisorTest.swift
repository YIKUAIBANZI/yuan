// 伴生进程锁检查与重启节流的测试。跑法：apps/mac/test.sh。
import Foundation

@main enum SupervisorTest {
  static var failed = 0
  static func check(_ ok: Bool, _ what: String) {
    if !ok { failed += 1; print("FAIL \(what)") }
  }

  static func main() {
    let dir = (NSTemporaryDirectory() as NSString).appendingPathComponent("yuan-sup-\(UUID().uuidString)")
    let run = (dir as NSString).appendingPathComponent("run")
    let lock = (run as NSString).appendingPathComponent("core.lock")
    try! FileManager.default.createDirectory(atPath: run, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(atPath: dir) }

    // 锁文件：无锁、存活 PID、陈旧 PID、坏内容。
    check(inspectCoreLock(dataDir: dir) == .none, "没有锁文件是 none")

    try! "\(getpid())\n".write(toFile: lock, atomically: true, encoding: .utf8)
    check(inspectCoreLock(dataDir: dir) == .alive(pid: getpid()), "当前进程 PID 判为 alive")
    check(inspectCoreLock(dataDir: dir, isProcessAlive: { _ in false }) == .stale, "进程已死判为 stale")

    try! "not-a-pid\n".write(toFile: lock, atomically: true, encoding: .utf8)
    check(inspectCoreLock(dataDir: dir) == .stale, "坏锁内容判为 stale")

    // 重启节流：冷却期、窗口上限、出窗恢复、reset 清零。
    var throttle = RestartThrottle(maxRestarts: 3, windowSeconds: 60, cooldownSeconds: 5)
    let t0 = Date(timeIntervalSince1970: 1_000)
    check(throttle.allow(now: t0), "第 1 次允许")
    check(!throttle.allow(now: t0.addingTimeInterval(2)), "冷却期内拒绝")
    check(throttle.allow(now: t0.addingTimeInterval(5)), "冷却期后第 2 次允许")
    check(throttle.allow(now: t0.addingTimeInterval(10)), "冷却期后第 3 次允许")
    check(!throttle.allow(now: t0.addingTimeInterval(15)), "达到窗口上限后拒绝")
    check(throttle.allow(now: t0.addingTimeInterval(61)), "滑出窗口后重新允许")
    throttle.reset()
    check(throttle.allow(now: t0.addingTimeInterval(62)), "reset 后立即允许")

    // 监督决策：自管在跑 / 外部存活 / 节流拦下 / 放行拉起。
    var t2 = RestartThrottle(maxRestarts: 1, windowSeconds: 60, cooldownSeconds: 5)
    check(decideSupervision(managedRunning: true, lock: .none, throttle: &t2, now: t0) == .alreadyManaged, "自己拉的还在跑不重复拉")
    check(decideSupervision(managedRunning: false, lock: .alive(pid: 123), throttle: &t2, now: t0) == .externalAlive, "外部进程拿着活锁不抢拉")
    check(decideSupervision(managedRunning: false, lock: .stale, throttle: &t2, now: t0) == .spawn, "陈旧锁放行拉起")
    check(decideSupervision(managedRunning: false, lock: .none, throttle: &t2, now: t0.addingTimeInterval(10)) == .throttled, "超限被节流")

    // 日志轮换：超过上限才改名、只留一份；改名前打开的句柄写的东西不丢。
    let log = (dir as NSString).appendingPathComponent("app.log")
    let read = { (p: String) in try? String(contentsOfFile: p, encoding: .utf8) }
    rotateLog(log, over: 8)
    check(!FileManager.default.fileExists(atPath: log) && !FileManager.default.fileExists(atPath: log + ".1"), "没有日志时什么都不做")
    try! "12345678".write(toFile: log, atomically: false, encoding: .utf8)
    rotateLog(log, over: 8)
    check(read(log) == "12345678" && read(log + ".1") == nil, "没超过上限不动")
    try! "上一份".write(toFile: log + ".1", atomically: false, encoding: .utf8)
    try! "123456789".write(toFile: log, atomically: false, encoding: .utf8)
    let held = open(log, O_WRONLY | O_APPEND)
    rotateLog(log, over: 8)
    check(!FileManager.default.fileExists(atPath: log), "超过上限后原名让出来")
    check(read(log + ".1") == "123456789", "旧内容改名留一份，更早那份被盖掉")
    _ = "尾巴".withCString { write(held, $0, strlen($0)) }
    close(held)
    check(read(log + ".1") == "123456789尾巴", "改名前打开的句柄接着写进 .1")
    try! Data(count: 5 * 1024 * 1024 + 1).write(to: URL(fileURLWithPath: log))
    rotateLog(log)
    check(!FileManager.default.fileExists(atPath: log), "默认上限 5MB")

    // 有没有真 git：垫片不算，看命令行工具的目录里有没有；PATH 里排最前的那个说了算。
    let bin = { (name: String, tool: String?) -> String in
      let at = (dir as NSString).appendingPathComponent(name)
      try! FileManager.default.createDirectory(atPath: at, withIntermediateDirectories: true)
      if let tool { FileManager.default.createFile(atPath: at + "/" + tool, contents: nil, attributes: [.posixPermissions: 0o755]) }
      return at
    }
    let system = bin("system", "git"), brew = bin("brew", "git"), empty = bin("empty", nil), shim = system + "/git"
    let tools = bin("tools", nil); _ = bin("tools/usr/bin", "git")
    check(!hasGit(path: "\(empty):\(system)", shim: shim, developerDir: { nil }), "只有垫片、没装命令行工具：没有 git")
    check(!hasGit(path: system, shim: shim, developerDir: { empty }), "xcode-select 指的目录里没有 git：没有")
    check(hasGit(path: "\(empty):\(system)", shim: shim, developerDir: { tools }), "垫片后面有命令行工具：有 git")
    check(hasGit(path: "\(brew):\(system)", shim: shim, developerDir: { nil }), "自己装的 git 排在垫片前面：有")
    check(!hasGit(path: "\(system):\(brew)", shim: shim, developerDir: { nil }), "垫片排在前面，跑到的还是垫片：没有")
    check(!hasGit(path: empty, shim: shim, developerDir: { tools }), "PATH 里没有 git：没有")

    print(failed == 0 ? "supervisor tests ok" : "supervisor tests: \(failed) failed")
    exit(failed == 0 ? 0 : 1)
  }
}
