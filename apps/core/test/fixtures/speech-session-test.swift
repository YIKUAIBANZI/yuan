import Foundation

// 只替换识别引擎；测试真实 SpeechSession 的音频、时间和结果协议，不申请系统权限。
final class FakeSpeechEngine: SpeechEngine {
  var onResult: ((String, Bool) -> Void)?
  var onFailure: ((Error) -> Void)?
  var onAppend: (() -> Void)?
  var startError: Error?
  var appendError: Error?
  var bytes = Data()
  var starts: [String] = []
  var finishes = 0
  var cancellations = 0
  /// 置 true 时模型「还在准备」，由测试手动调 pendingReady。
  var slow = false
  var pendingReady: ((Error?) -> Void)?
  func start(locale: String, ready: @escaping (Error?) -> Void) {
    starts.append(locale)
    if slow { pendingReady = ready; return }
    ready(startError)
  }
  func append(_ pcm: Data) throws {
    if let error = appendError { throw error }
    bytes.append(pcm); onAppend?()
  }
  func finish() { finishes += 1 }
  func cancel() { cancellations += 1 }
}

struct TestFailure: Error { let message: String }
func check(_ condition: @autoclosure () -> Bool, _ message: String) throws {
  if !condition() { throw TestFailure(message: message) }
}

final class Fixture {
  let engine = FakeSpeechEngine()
  var events: [[String: Any]] = []
  var stops = 0
  lazy var session = SpeechSession(id: "test-session", engine: engine, emit: { [weak self] in self?.events.append($0) }, stopCapture: { [weak self] in self?.stops += 1 })
  var types: [String] { events.compactMap { $0["type"] as? String } }
  func of(_ type: String) -> [[String: Any]] { events.filter { $0["type"] as? String == type } }
  func start(now: TimeInterval = 0) { session.start(locale: "zh-CN"); session.tick(now: now) }
}

func pcm(_ sample: Int16, count: Int = 160) -> Data {
  let word = UInt16(bitPattern: sample)
  return Data((0..<count).flatMap { _ in [UInt8(word & 0xff), UInt8(word >> 8)] })
}

func appendWord(_ value: UInt32, bytes: Int, to data: inout Data) {
  for shift in 0..<bytes { data.append(UInt8((value >> (shift * 8)) & 0xff)) }
}

// 一个普通 PCM WAV 文件：通过磁盘输入整条会话，识别结果仍由可控引擎产生。
func audioFile(_ directory: String) throws -> Data {
  var samples = Data()
  for frame in 0..<4000 {
    let value = Int16(sin(Double(frame) * 2 * .pi * 440 / 16000) * 8000)
    samples.append(pcm(value, count: 1))
  }
  var wav = Data("RIFF".utf8)
  appendWord(UInt32(36 + samples.count), bytes: 4, to: &wav)
  wav.append(Data("WAVEfmt ".utf8))
  appendWord(16, bytes: 4, to: &wav)
  appendWord(1, bytes: 2, to: &wav)
  appendWord(1, bytes: 2, to: &wav)
  appendWord(16000, bytes: 4, to: &wav)
  appendWord(32000, bytes: 4, to: &wav)
  appendWord(2, bytes: 2, to: &wav)
  appendWord(16, bytes: 2, to: &wav)
  wav.append(Data("data".utf8))
  appendWord(UInt32(samples.count), bytes: 4, to: &wav)
  wav.append(samples)
  let url = URL(fileURLWithPath: directory).appendingPathComponent("voice-16k.wav")
  try wav.write(to: url)
  let loaded = try Data(contentsOf: url)
  try check(String(data: loaded[0..<4], encoding: .utf8) == "RIFF", "WAV header")
  try check(loaded.count == samples.count + 44, "WAV frame count")
  return Data(loaded.dropFirst(44))
}

@main struct SpeechSessionTests {
  static func main() {
    let scenario = CommandLine.arguments[1]
    do {
      try run(scenario, directory: CommandLine.arguments[2])
      print("PASS \(scenario)")
    } catch {
      FileHandle.standardError.write(Data("FAIL \(scenario): \(error)\n".utf8))
      exit(1)
    }
  }

  static func run(_ scenario: String, directory: String) throws {
    let f = Fixture()
    switch scenario {
    case "wav-pipeline":
      let samples = try audioFile(directory)
      f.start()
      var chunk = 0
      f.engine.onAppend = { chunk += 1; f.engine.onResult?(chunk == 1 ? "元" : "元桌面语音输入", false) }
      for offset in stride(from: 0, to: samples.count, by: 1600) {
        f.session.append(Data(samples[offset..<min(offset + 1600, samples.count)]), now: Double(offset) / 32000)
      }
      try check(f.engine.bytes == samples, "entire WAV data reached recognizer unchanged")
      try check(f.engine.starts == ["zh-CN"], "locale delivered to recognizer")
      try check(f.of("final").isEmpty, "no final before recognizer confirms")
      f.session.finish(now: 0.25)
      f.engine.onResult?("元桌面语音输入。", true)
      try check(f.types.first == "ready" && f.types.suffix(2) == ["final", "end"], "stream ordering")
      try check(f.of("final").first?["text"] as? String == "元桌面语音输入。", "confirmed transcription")
      try check(f.events.allSatisfy { $0["sessionId"] as? String == "test-session" }, "all events are scoped")
    case "partial-snapshots":
      f.start(); f.engine.onResult?("元", false); f.engine.onResult?("元桌面", false)
      try check(f.of("partial").compactMap { $0["text"] as? String } == ["元", "元桌面"], "revision is a complete snapshot")
      try check(f.of("final").isEmpty && f.session.state == "listening", "partial is not a commit")
    case "manual-finish":
      f.start(); f.engine.onResult?("最后", false); f.session.finish(now: 1)
      try check(f.session.state == "finishing" && f.stops == 1, "capture stopped while recognizer drains")
      try check(f.of("end").isEmpty && f.of("final").isEmpty, "not complete until final")
      f.engine.onResult?("最后几个字。", true)
      try check(f.of("final").first?["text"] as? String == "最后几个字。", "last words retained")
      try check(f.of("end").first?["reason"] as? String == "stopped", "manual stop reason")
    case "silence":
      f.start(now: 1); f.session.append(pcm(2000), now: 1)
      f.session.append(pcm(0), now: 2.5); f.session.tick(now: 2.999)
      try check(f.session.state == "listening", "not before two seconds since voice")
      f.session.tick(now: 3)
      try check(f.session.state == "finishing" && f.engine.finishes == 1, "two seconds silence finishes input")
      try check(f.of("input_end").first?["reason"] as? String == "silence", "UI knows recording ended before final arrives")
      let bytes = f.engine.bytes.count
      f.session.append(pcm(2000), now: 3.1)
      try check(f.engine.bytes.count == bytes, "audio after stop is discarded")
      try check(f.of("final").isEmpty, "silence waits for recognizer")
      f.engine.onResult?("说完了。", true)
      try check(f.of("end").first?["reason"] as? String == "silence", "silence reason preserved")
    case "cancel-starting":
      f.session.finish(now: 0); f.session.start(locale: "zh-CN")
      f.engine.onResult?("迟到的授权", true)
      try check(f.engine.starts.isEmpty && f.types == ["end"], "cancelled permission request cannot restart")
      try check(f.of("end").first?["reason"] as? String == "cancelled", "pending stop is cancellation")
    case "cancel-late":
      f.start(); f.session.cancel(); f.session.cancel()
      f.engine.onResult?("迟到的字", false); f.engine.onResult?("迟到的字", true)
      f.engine.onFailure?(SpeechFailure(code: "late", message: "late"))
      f.session.tick(now: 100)
      try check(f.types == ["ready", "end"], "late callbacks cannot publish text or errors")
      try check(f.engine.cancellations == 1 && f.stops == 1, "cancel releases resources once")
    case "engine-failure":
      let badStart = Fixture()
      badStart.engine.startError = SpeechFailure(code: "unavailable", message: "本机不可用")
      badStart.start()
      try check(badStart.types == ["error", "end"], "start error has no ready")
      try check(badStart.of("error").first?["code"] as? String == "unavailable", "actionable start error")
      let badAppend = Fixture(); badAppend.start()
      badAppend.engine.appendError = SpeechFailure(code: "write", message: "write")
      badAppend.session.append(pcm(3000), now: 0)
      try check(badAppend.types == ["ready", "error", "end"] && badAppend.engine.cancellations == 1, "append failure releases engine")
      f.start(); f.engine.onFailure?(NSError(domain: "test", code: 1))
      try check(f.of("error").first?["code"] as? String == "recognition_failed", "system error is normalized")
      try check(f.of("end").first?["reason"] as? String == "error" && f.stops == 1, "failure ends recording")
      f.engine.onResult?("错误后的结果", true)
      try check(f.of("final").isEmpty && f.of("end").count == 1, "late final after error is suppressed")
      let failedFinish = Fixture(); failedFinish.start(); failedFinish.session.finish(now: 1)
      failedFinish.engine.onFailure?(SpeechFailure(code: "drain", message: "drain"))
      failedFinish.engine.onResult?("收尾失败后的字", true)
      try check(failedFinish.of("final").isEmpty && failedFinish.of("end").count == 1, "late final after finishing error is suppressed")
    case "final-timeout":
      f.start(now: 10); f.engine.onResult?("不确定", false); f.session.finish(now: 11)
      f.session.tick(now: 18.999)
      try check(f.of("error").isEmpty, "allow eight seconds to drain")
      f.session.tick(now: 19); f.engine.onResult?("迟到", true)
      try check(f.of("error").first?["code"] as? String == "final_timeout", "timeout is explicit")
      try check(f.of("final").isEmpty && f.of("end").count == 1, "never promote provisional text")
    case "initial-silence":
      f.start(now: 12); f.session.tick(now: 14); f.session.tick(now: 19.99)
      try check(f.engine.finishes == 0, "eight seconds to start talking")
      f.session.tick(now: 20)
      try check(f.engine.finishes == 1 && f.session.state == "finishing", "no speech still ends input")
      f.engine.onResult?("", true)
      try check(f.of("end").first?["reason"] as? String == "silence", "empty session terminates")
    case "invalid-pcm":
      for data in [Data(), Data([0]), Data(repeating: 0, count: 32002)] {
        let invalid = Fixture(); invalid.start(); invalid.session.append(data, now: 0)
        try check(invalid.of("error").first?["code"] as? String == "invalid_audio", "reject invalid PCM boundary")
        try check(invalid.engine.bytes.isEmpty && invalid.of("end").count == 1, "invalid samples do not reach recognizer")
      }
    case "repeated-finish":
      f.start(); f.session.finish(now: 1); f.session.finish(now: 2); f.session.tick(now: 3)
      try check(f.engine.finishes == 1 && f.stops == 1, "stop is idempotent")
      f.engine.onResult?("一次", true); f.engine.onResult?("两次", true)
      try check(f.of("final").count == 1 && f.of("end").count == 1, "one final and end")
    case "automatic-final":
      f.start(); f.engine.onResult?("完成。", true)
      try check(f.types == ["ready", "final", "end"] && f.stops == 1, "engine can complete before manual stop")
      f.session.cancel(); f.engine.onResult?("重复", true); f.session.tick(now: 99)
      try check(f.of("final").count == 1 && f.of("end").count == 1 && f.engine.cancellations == 1, "terminal result stays terminal")
    case "slow-ready":
      f.engine.slow = true
      var readies = 0
      f.session.onReady = { readies += 1 }
      f.session.start(locale: "zh-CN"); f.session.tick(now: 0); f.session.append(pcm(2000), now: 0.5); f.session.tick(now: 30)
      try check(f.types.isEmpty && f.session.state == "starting" && f.engine.bytes.isEmpty, "no ready, audio or silence stop while model prepares")
      f.engine.pendingReady?(nil)
      try check(f.types == ["ready"] && readies == 1 && f.session.state == "listening", "ready once the model is up")
      f.session.tick(now: 31); f.session.tick(now: 38.9)
      try check(f.session.state == "listening", "grace counts from when listening began")
      let cancelled = Fixture(); cancelled.engine.slow = true
      cancelled.session.onReady = { readies += 1 }
      cancelled.session.start(locale: "zh-CN"); cancelled.session.finish(now: 1)
      cancelled.engine.pendingReady?(nil)
      try check(cancelled.types == ["end"] && readies == 1 && cancelled.session.state == "ended", "stop while preparing cancels; late ready is ignored")
      let failed = Fixture(); failed.engine.slow = true
      failed.session.start(locale: "zh-CN")
      failed.engine.pendingReady?(SpeechFailure(code: "unavailable", message: "不支持"))
      try check(failed.types == ["error", "end"], "preparation failure is reported")
    case "level":
      f.start(now: 0)
      f.session.tick(now: 0.1)
      try check(f.of("level").isEmpty, "silence at rest sends nothing")
      f.session.append(pcm(3277), now: 0.2); f.session.append(pcm(100), now: 0.25); f.session.tick(now: 0.3)
      let loud = f.of("level").last?["value"] as? Double ?? -1
      try check(loud > 0.7 && loud <= 1, "peak in the window drives the level (got \(loud))")
      f.session.append(pcm(3277), now: 0.35); f.session.tick(now: 0.4)
      try check(f.of("level").count == 1, "unchanged level is not resent")
      f.session.append(pcm(0), now: 0.45); f.session.tick(now: 0.5)
      try check(f.of("level").last?["value"] as? Double == 0, "drops back to zero")
      f.session.finish(now: 0.6); f.session.tick(now: 0.7)
      try check(f.of("level").count == 2, "no level after input ends")
    case "permissions":
      let mic = speechPermissionRow("microphone", .granted)
      try check(mic["label"] as? String == "麦克风" && mic["granted"] as? Bool == true && mic["action"] is NSNull, "granted row has no action")
      let unasked = speechPermissionRow("speech", .unasked)
      try check(unasked["label"] as? String == "语音识别" && unasked["granted"] as? Bool == false && unasked["action"] as? String == "允许", "unasked row offers to ask")
      try check(speechPermissionRow("speech", .denied)["action"] as? String == "去系统设置", "denied row sends to System Settings")
      try check(JSONSerialization.isValidJSONObject([mic, unasked]), "rows cross the WebKit bridge as JSON")
    default: throw TestFailure(message: "unknown scenario \(scenario)")
    }
  }
}
