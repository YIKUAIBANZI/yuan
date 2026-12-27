// 本地 yuan-core 伴生进程（sidecar）的运行期监督：检查 run/core.lock 区分外部存活与陈旧锁，并用重启节流防崩溃死循环。
import Foundation

enum CoreLockState: Equatable {
  case none
  case stale
  case alive(pid: pid_t)
}

func inspectCoreLock(
  dataDir: String,
  isProcessAlive: (pid_t) -> Bool = { pid in kill(pid, 0) == 0 || errno == EPERM }
) -> CoreLockState {
  let file = ((dataDir as NSString).appendingPathComponent("run") as NSString).appendingPathComponent("core.lock")
  guard FileManager.default.fileExists(atPath: file) else { return .none }
  guard let raw = try? String(contentsOfFile: file, encoding: .utf8) else { return .stale }
  guard let pid = pid_t(raw.trimmingCharacters(in: .whitespacesAndNewlines)), pid > 0 else { return .stale }
  return isProcessAlive(pid) ? .alive(pid: pid) : .stale
}

// 类似 Erlang/OTP 的 intensity / period：窗口内超过上限或离上次太近就不再拉起，确认连上后清零。
struct RestartThrottle {
  let maxRestarts: Int
  let windowSeconds: TimeInterval
  let cooldownSeconds: TimeInterval
  private var attempts: [Date] = []

  init(maxRestarts: Int = 3, windowSeconds: TimeInterval = 60, cooldownSeconds: TimeInterval = 5) {
    self.maxRestarts = maxRestarts
    self.windowSeconds = windowSeconds
    self.cooldownSeconds = cooldownSeconds
  }

  mutating func allow(now: Date = Date()) -> Bool {
    attempts.removeAll { now.timeIntervalSince($0) >= windowSeconds }
    if let last = attempts.last, now.timeIntervalSince(last) < cooldownSeconds { return false }
    if attempts.count >= maxRestarts { return false }
    attempts.append(now)
    return true
  }

  mutating func reset() {
    attempts.removeAll()
  }
}

enum SupervisionDecision: Equatable {
  case alreadyManaged
  case externalAlive
  case throttled
  case spawn
}

func decideSupervision(
  managedRunning: Bool,
  lock: CoreLockState,
  throttle: inout RestartThrottle,
  now: Date = Date()
) -> SupervisionDecision {
  if managedRunning { return .alreadyManaged }
  if case .alive = lock { return .externalAlive }
  return throttle.allow(now: now) ? .spawn : .throttled
}

// core 的输出只追加，开它之前超过上限就改名留一份，只留一份。改名不动已经打开的句柄：还拿着它的进程接着写进 .1。
func rotateLog(_ path: String, over limit: Int = 5 * 1024 * 1024) {
  guard let size = (try? FileManager.default.attributesOfItem(atPath: path))?[.size] as? Int, size > limit else { return }
  _ = rename(path, path + ".1")
}

// 跑一条小命令拿它的标准输出；起不来或退出码不是 0 就是 nil，要看它报了什么就给 errors。
func capture(_ tool: String, _ args: [String], errors: Pipe? = nil) -> String? {
  let p = Process(), out = Pipe()
  p.executableURL = URL(fileURLWithPath: tool)
  p.arguments = args
  p.standardInput = FileHandle.nullDevice
  p.standardOutput = out
  p.standardError = errors ?? FileHandle.nullDevice
  guard (try? p.run()) != nil else { return nil }
  let text = String(decoding: out.fileHandleForReading.readDataToEndOfFile(), as: UTF8.self)
  p.waitUntilExit()
  return p.terminationStatus == 0 ? text.trimmingCharacters(in: .whitespacesAndNewlines) : nil
}

// 这串 PATH 里排最前的 git 真能跑吗。/usr/bin/git 是系统的垫片，没装命令行工具时一跑就弹系统的安装框，所以不跑它，
// 只看 xcode-select 指的那个目录里有没有真的 git（光看退出码不够：目录没了它照样回那条路径）。
func hasGit(path: String, shim: String = "/usr/bin/git", developerDir: () -> String? = { capture("/usr/bin/xcode-select", ["-p"]) }) -> Bool {
  let runnable = FileManager.default.isExecutableFile(atPath:)
  guard let git = path.split(separator: ":").map({ "\($0)/git" }).first(where: runnable) else { return false }
  return git != shim || developerDir().map { runnable($0 + "/usr/bin/git") } ?? false
}

// 登录 shell 的 PATH，core 就是从它起的。rc 文件可能先印别的，只取最后一行。
func loginPath() -> String {
  capture("/bin/zsh", ["-l", "-c", "print -r -- $PATH"])?.split(separator: "\n").last.map(String.init) ?? "/usr/bin:/bin"
}
