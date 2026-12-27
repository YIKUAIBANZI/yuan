import AVFoundation
import Speech
import WebKit

// macOS 26 的 DictationTranscriber：和系统听写同一套本机模型，自带标点。
// 它按停顿把话切成一段段定稿，每段单独回来；老的 SFSpeechRecognizer 强制本机时停顿后会把前面的字清掉。
@available(macOS 26.0, *)
final class AppleSpeechEngine: SpeechEngine {
  var onResult: ((String, Bool) -> Void)?
  var onFailure: ((Error) -> Void)?
  private let source = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: 16000, channels: 1, interleaved: false)!
  private var format: AVAudioFormat?
  private var converter: AVAudioConverter?
  private var analyzer: SpeechAnalyzer?
  private var input: AsyncStream<AnalyzerInput>.Continuation?
  private var tasks: [Task<Void, Never>] = []
  private var committed = ""
  private var cancelled = false

  func start(locale: String, ready: @escaping (Error?) -> Void) {
    tasks.append(Task { @MainActor in
      do {
        guard let supported = await DictationTranscriber.supportedLocale(equivalentTo: Locale(identifier: locale)) else {
          throw SpeechFailure(code: "unavailable", message: "这台 Mac 不支持这种语言的本机听写")
        }
        let transcriber = DictationTranscriber(locale: supported, preset: .progressiveLongDictation)
        // 模型由系统管；已装好时这一步几十毫秒。
        if let request = try await AssetInventory.assetInstallationRequest(supporting: [transcriber]) { try await request.downloadAndInstall() }
        guard let format = await SpeechAnalyzer.bestAvailableAudioFormat(compatibleWith: [transcriber]) else {
          throw SpeechFailure(code: "unavailable", message: "本机语音识别暂不可用")
        }
        if format != self.source { self.converter = AVAudioConverter(from: self.source, to: format) }
        let (stream, input) = AsyncStream<AnalyzerInput>.makeStream()
        let analyzer = SpeechAnalyzer(modules: [transcriber])
        guard !self.cancelled else { return }
        self.format = format; self.input = input; self.analyzer = analyzer
        self.tasks.append(Task { @MainActor in
          do {
            for try await result in transcriber.results { self.received(String(result.text.characters), final: result.isFinal) }
            if !self.cancelled { self.onResult?(self.committed, true) }
          } catch { if !self.cancelled { self.onFailure?(error) } }
        })
        try await analyzer.start(inputSequence: stream)
        ready(nil)
      } catch { if !self.cancelled { ready(error) } }
    })
  }

  // 定稿段累进 committed；没定稿的那段每次整段换掉。往外报的总是整次的快照。
  private func received(_ text: String, final: Bool) {
    guard !cancelled else { return }
    if final { committed += text; onResult?(committed, false) }
    else { onResult?(committed + text, false) }
  }

  func append(_ pcm: Data) throws {
    guard let format, let input else { return }
    let frames = AVAudioFrameCount(pcm.count / 2)
    guard let buffer = AVAudioPCMBuffer(pcmFormat: source, frameCapacity: frames) else {
      throw SpeechFailure(code: "audio_buffer", message: "无法创建音频缓冲区")
    }
    buffer.frameLength = frames
    _ = pcm.withUnsafeBytes { bytes in memcpy(buffer.int16ChannelData![0], bytes.baseAddress!, pcm.count) }
    guard let converter else { input.yield(AnalyzerInput(buffer: buffer)); return }
    let capacity = AVAudioFrameCount(ceil(Double(frames) * format.sampleRate / source.sampleRate) + 1)
    guard let converted = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: capacity) else {
      throw SpeechFailure(code: "audio_buffer", message: "无法创建音频缓冲区")
    }
    var supplied = false
    var error: NSError?
    converter.convert(to: converted, error: &error) { _, status in
      if supplied { status.pointee = .noDataNow; return nil }
      supplied = true; status.pointee = .haveData; return buffer
    }
    if let error { throw error }
    input.yield(AnalyzerInput(buffer: converted))
  }

  func finish() {
    input?.finish()
    guard let analyzer else { return }
    tasks.append(Task { @MainActor in
      do { try await analyzer.finalizeAndFinishThroughEndOfInput() } catch { if !self.cancelled { self.onFailure?(error) } }
    })
  }

  func cancel() {
    guard !cancelled else { return }
    cancelled = true
    input?.finish()
    tasks.forEach { $0.cancel() }
    if let analyzer { Task { await analyzer.cancelAndFinishNow() } }
    analyzer = nil; input = nil
  }
}

// 只负责采音和转成统一 PCM；识别器也能直接接收外部挂件的 PCM。
final class MicrophoneSource {
  private let audio = AVAudioEngine()
  private var installed = false
  func start(onPCM: @escaping (Data) -> Void, onError: @escaping (Error) -> Void) throws {
    let input = audio.inputNode
    let inputFormat = input.outputFormat(forBus: 0)
    guard inputFormat.sampleRate > 0, inputFormat.channelCount > 0,
      let output = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: 16000, channels: 1, interleaved: false),
      let converter = AVAudioConverter(from: inputFormat, to: output) else {
      throw SpeechFailure(code: "microphone_unavailable", message: "找不到可用的麦克风")
    }
    input.installTap(onBus: 0, bufferSize: 1024, format: inputFormat) { buffer, _ in
      let capacity = AVAudioFrameCount(ceil(Double(buffer.frameLength) * 16000 / inputFormat.sampleRate) + 1)
      guard let converted = AVAudioPCMBuffer(pcmFormat: output, frameCapacity: capacity) else { return }
      var supplied = false
      var error: NSError?
      converter.convert(to: converted, error: &error) { _, status in
        if supplied { status.pointee = .noDataNow; return nil }
        supplied = true; status.pointee = .haveData; return buffer
      }
      if let error { DispatchQueue.main.async { onError(error) }; return }
      guard converted.frameLength > 0 else { return }
      let data = Data(bytes: converted.int16ChannelData![0], count: Int(converted.frameLength) * 2)
      DispatchQueue.main.async { onPCM(data) }
    }
    installed = true
    audio.prepare()
    try audio.start()
  }
  func stop() {
    audio.stop()
    if installed { audio.inputNode.removeTap(onBus: 0); installed = false }
  }
}

final class SpeechBridge {
  private var session: SpeechSession?
  private var microphone: MicrophoneSource?
  private var timer: Timer?
  var onEvent: (([String: Any]) -> Void)?
  private var now: TimeInterval { ProcessInfo.processInfo.systemUptime }

  func handle(_ body: [String: Any]) throws {
    guard let op = body["op"] as? String, let id = body["sessionId"] as? String, !id.isEmpty else {
      throw SpeechFailure(code: "invalid_command", message: "语音请求格式错误")
    }
    if op == "start" {
      guard let source = body["source"] as? String, ["microphone", "external"].contains(source),
        let locale = body["locale"] as? String, !locale.isEmpty else {
        throw SpeechFailure(code: "invalid_command", message: "语音来源或语言无效")
      }
      guard #available(macOS 26.0, *) else { throw SpeechFailure(code: "unavailable", message: "语音输入要 macOS 26 以上") }
      cancel()
      let current = SpeechSession(id: id, engine: AppleSpeechEngine(), emit: { [weak self] event in
        self?.onEvent?(event)
        if event["type"] as? String == "end" { self?.timer?.invalidate(); self?.timer = nil }
      }, stopCapture: { [weak self] in self?.microphone?.stop(); self?.microphone = nil })
      session = current
      authorize(current, source: source, locale: locale)
      return
    }
    guard let current = session, current.id == id else { return }
    switch op {
    case "finish": current.finish(now: now)
    case "cancel": current.cancel()
    case "append":
      guard microphone == nil, let encoded = body["pcm"] as? String, encoded.count <= 42668,
        let pcm = Data(base64Encoded: encoded) else {
        current.fail(SpeechFailure(code: "invalid_audio", message: "音频格式错误")); return
      }
      current.append(pcm, now: now)
    default: throw SpeechFailure(code: "invalid_command", message: "不认识的语音操作")
    }
  }

  func cancel() { session?.cancel(); session = nil; timer?.invalidate(); timer = nil }

  func permissions() -> [[String: Any]] {
    [speechPermissionRow("microphone", microphoneAccess()), speechPermissionRow("speech", recognitionAccess())]
  }

  // 没问过就弹系统框，答完回新状态；拒过的打开系统设置对应那页，主人改完设置页自己会刷新。
  func grant(_ id: String, done: @escaping ([[String: Any]]) -> Void) {
    let reply = { DispatchQueue.main.async { done(self.permissions()) } }
    let mic = id == "microphone"
    switch mic ? microphoneAccess() : recognitionAccess() {
    case .unasked:
      if mic { AVCaptureDevice.requestAccess(for: .audio) { _ in reply() } } else { SFSpeechRecognizer.requestAuthorization { _ in reply() } }
    case .denied:
      NSWorkspace.shared.open(URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_\(mic ? "Microphone" : "SpeechRecognition")")!)
      done(permissions())
    case .granted: done(permissions())
    }
  }

  private func microphoneAccess() -> SpeechAccess {
    switch AVCaptureDevice.authorizationStatus(for: .audio) {
    case .authorized: return .granted
    case .notDetermined: return .unasked
    default: return .denied
    }
  }

  private func recognitionAccess() -> SpeechAccess {
    switch SFSpeechRecognizer.authorizationStatus() {
    case .authorized: return .granted
    case .notDetermined: return .unasked
    default: return .denied
    }
  }

  private func authorize(_ current: SpeechSession, source: String, locale: String) {
    SFSpeechRecognizer.requestAuthorization { [weak self, weak current] status in
      DispatchQueue.main.async {
        guard let self, let current, self.session === current, current.state == "starting" else { return }
        guard status == .authorized else {
          current.fail(SpeechFailure(code: "speech_denied", message: "请在系统设置 → 隐私与安全性 → 语音识别中允许元")); return
        }
        if source == "external" { self.begin(current, locale: locale, microphone: false); return }
        AVCaptureDevice.requestAccess(for: .audio) { [weak self, weak current] allowed in
          DispatchQueue.main.async {
            guard let self, let current, self.session === current, current.state == "starting" else { return }
            guard allowed else {
              current.fail(SpeechFailure(code: "microphone_denied", message: "请在系统设置 → 隐私与安全性 → 麦克风中允许元")); return
            }
            self.begin(current, locale: locale, microphone: true)
          }
        }
      }
    }
  }

  private func begin(_ current: SpeechSession, locale: String, microphone useMic: Bool) {
    current.onReady = { [weak self, weak current] in
      guard let self, let current, self.session === current else { return }
      self.listen(current, microphone: useMic)
    }
    current.start(locale: locale)
  }

  private func listen(_ current: SpeechSession, microphone useMic: Bool) {
    timer = Timer.scheduledTimer(withTimeInterval: 0.1, repeats: true) { [weak self, weak current] _ in
      guard let self else { return }; current?.tick(now: self.now)
    }
    if useMic {
      let mic = MicrophoneSource(); microphone = mic
      do {
        try mic.start(onPCM: { [weak self, weak current] pcm in
          guard let self else { return }; current?.append(pcm, now: self.now)
        }, onError: { [weak current] error in current?.fail(error) })
      } catch { current.fail(error) }
    }
  }
}
