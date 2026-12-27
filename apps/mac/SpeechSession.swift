import Foundation

protocol SpeechEngine: AnyObject {
  /// 本次会话的完整文本快照；final 只在输入结束、引擎收尾后给一次。
  var onResult: ((String, Bool) -> Void)? { get set }
  var onFailure: ((Error) -> Void)? { get set }
  /// 准备模型可能要几百毫秒，好了再回调；失败带错误。
  func start(locale: String, ready: @escaping (Error?) -> Void)
  func append(_ pcm: Data) throws
  func finish()
  func cancel()
}

struct SpeechFailure: LocalizedError {
  let code: String
  let message: String
  var errorDescription: String? { message }
}

// 设置页的语音权限行。没问过的能当场弹系统框；拒过的系统不再弹，只能去系统设置里改。
enum SpeechAccess { case granted, unasked, denied }
func speechPermissionRow(_ id: String, _ access: SpeechAccess) -> [String: Any] {
  let label = id == "microphone" ? "麦克风" : "语音识别"
  switch access {
  case .granted: return ["id": id, "label": label, "granted": true, "state": "已允许", "action": NSNull()]
  case .unasked: return ["id": id, "label": label, "granted": false, "state": "没允许", "action": "允许"]
  case .denied: return ["id": id, "label": label, "granted": false, "state": "被拒了", "action": "去系统设置"]
  }
}

// 这一层只接收 PCM 和时间，不依赖麦克风、WebKit 或 Apple 识别引擎。
final class SpeechSession {
  let id: String
  private let engine: SpeechEngine
  private let emit: ([String: Any]) -> Void
  private let stopCapture: () -> Void
  /// 引擎就绪、可以开始采音时调；桥接在这里起麦克风和计时器。
  var onReady: (() -> Void)?
  private(set) var state = "starting"
  private var listenedAt: TimeInterval?
  private var lastVoice: TimeInterval?
  private var finishAt: TimeInterval = 0
  private var reason = "stopped"
  private var peak = 0.0
  private var shownLevel = 0.0

  init(id: String, engine: SpeechEngine, emit: @escaping ([String: Any]) -> Void, stopCapture: @escaping () -> Void) {
    self.id = id; self.engine = engine; self.emit = emit; self.stopCapture = stopCapture
    engine.onResult = { [weak self] text, final in self?.result(text, final: final) }
    engine.onFailure = { [weak self] error in self?.fail(error) }
  }

  func start(locale: String) {
    guard state == "starting" else { return }
    engine.start(locale: locale) { [weak self] error in
      guard let self, self.state == "starting" else { return }
      if let error { self.fail(error); return }
      self.state = "listening"
      self.send(["type": "ready"])
      self.onReady?()
    }
  }

  func append(_ pcm: Data, now: TimeInterval) {
    guard state == "listening" else { return }
    guard !pcm.isEmpty, pcm.count % 2 == 0, pcm.count <= 32000 else {
      fail(SpeechFailure(code: "invalid_audio", message: "音频须为 16kHz 单声道 PCM，每块不超过一秒")); return
    }
    if listenedAt == nil { listenedAt = now }
    // RMS 是本次轻量断句策略；独立于识别引擎，后续可换 VAD。
    let energy = pcm.withUnsafeBytes { raw -> Double in
      var sum = 0.0
      for i in stride(from: 0, to: raw.count, by: 2) {
        let sample = Double(Int16(bitPattern: UInt16(raw[i]) | UInt16(raw[i + 1]) << 8)) / 32768
        sum += sample * sample
      }
      return sqrt(sum / Double(raw.count / 2))
    }
    if energy >= 0.01 { lastVoice = now }
    peak = max(peak, energy)
    do { try engine.append(pcm) } catch { fail(error) }
  }

  // 计时器每 0.1 秒一拍：报一次音量，再看要不要按静音收尾。
  func tick(now: TimeInterval) {
    if state == "listening" {
      if listenedAt == nil { listenedAt = now }
      reportLevel()
      // 说过话后停两秒算说完；还没开口给八秒，开口慢不会被掐掉。
      if let lastVoice, now - lastVoice >= 2 { finish(reason: "silence", now: now) }
      else if lastVoice == nil, let listenedAt, now - listenedAt >= 8 { finish(reason: "silence", now: now) }
    }
    if state == "finishing", now - finishAt >= 8 {
      fail(SpeechFailure(code: "final_timeout", message: "识别收尾超时，请再试一次"))
    }
  }

  func finish(reason: String = "stopped", now: TimeInterval) {
    if state == "starting" { cancel(); return }
    guard state == "listening" else { return }
    self.reason = reason; finishAt = now; state = "finishing"
    stopCapture(); send(["type": "input_end", "reason": reason]); engine.finish()
  }

  func cancel() {
    guard state != "ended" else { return }
    state = "ended"; stopCapture(); engine.cancel()
    send(["type": "end", "reason": "cancelled"])
  }

  func fail(_ error: Error) {
    guard state != "ended" else { return }
    state = "ended"; stopCapture(); engine.cancel()
    let failure = error as? SpeechFailure
    send(["type": "error", "code": failure?.code ?? "recognition_failed", "message": failure?.message ?? "本机语音识别失败，请再试一次"])
    send(["type": "end", "reason": "error"])
  }

  // 0–1，按分贝铺开：-50 dB 以下算静，-10 dB 算满。没变就不发。
  private func reportLevel() {
    let level = peak > 0 ? min(1, max(0, (20 * log10(peak) + 50) / 40)) : 0
    peak = 0
    let rounded = (level * 20).rounded() / 20
    guard rounded != shownLevel else { return }
    shownLevel = rounded
    send(["type": "level", "value": rounded])
  }

  private func result(_ text: String, final: Bool) {
    guard state == "listening" || state == "finishing" else { return }
    if !final { send(["type": "partial", "text": text]); return }
    state = "ended"; stopCapture()
    send(["type": "final", "text": text])
    engine.cancel()
    send(["type": "end", "reason": reason])
  }

  private func send(_ event: [String: Any]) {
    emit(event.merging(["sessionId": id]) { _, new in new })
  }
}
