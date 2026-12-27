import AVFoundation
import Foundation

// 真引擎：把一段 16kHz WAV 按 0.1 秒一块喂给 SpeechSession + AppleSpeechEngine，打印事件。不碰麦克风。
@main struct AppleSpeechTest {
  static func main() async throws {
    let file = try AVAudioFile(forReading: URL(fileURLWithPath: CommandLine.arguments[1]), commonFormat: .pcmFormatInt16, interleaved: false)
    let buffer = AVAudioPCMBuffer(pcmFormat: file.processingFormat, frameCapacity: AVAudioFrameCount(file.length))!
    try file.read(into: buffer)
    let audio = Data(bytes: buffer.int16ChannelData![0], count: Int(buffer.frameLength) * 2)

    var events: [[String: Any]] = []
    let session = SpeechSession(id: "apple", engine: AppleSpeechEngine(), emit: { events.append($0) }, stopCapture: {})
    await withCheckedContinuation { (ready: CheckedContinuation<Void, Never>) in
      session.onReady = { ready.resume() }
      session.start(locale: "zh-CN")
    }
    var clock = 0.0
    for offset in stride(from: 0, to: audio.count, by: 3200) {
      session.append(audio[offset..<min(offset + 3200, audio.count)], now: clock)
      clock += 0.1
      try await Task.sleep(nanoseconds: 25_000_000)
    }
    session.finish(now: clock)
    for _ in 0..<200 where !events.contains(where: { $0["type"] as? String == "end" }) {
      try await Task.sleep(nanoseconds: 100_000_000)
    }
    let out = try JSONSerialization.data(withJSONObject: events.map { $0.mapValues { "\($0)" } })
    print(String(data: out, encoding: .utf8)!)
  }
}
