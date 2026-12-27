import AVFoundation
import Foundation
import Speech

// 渠道语音转写：读一个音频文件（Ogg Opus、m4a、mp3、wav…系统能解的都行），用 macOS 26 本机 DictationTranscriber 转成字打到 stdout。
// core 用 xcrun swiftc 编到 <dataDir>/run/transcribe。用法：transcribe <文件>。失败退出码 1，原因写 stderr。声音不出本机。
@main struct Transcribe {
  static func main() async {
    do {
      let file = try AVAudioFile(forReading: URL(fileURLWithPath: CommandLine.arguments[1]))
      guard let locale = await DictationTranscriber.supportedLocale(equivalentTo: Locale(identifier: "zh-CN")) else {
        throw Failure(errorDescription: "这台 Mac 不支持中文本机听写")
      }
      let transcriber = DictationTranscriber(locale: locale, preset: .longDictation)
      if let request = try await AssetInventory.assetInstallationRequest(supporting: [transcriber]) { try await request.downloadAndInstall() }
      // 结果按停顿一段段定稿，拼起来就是整条。
      let text = Task { try await transcriber.results.reduce("") { $0 + String($1.text.characters) } }
      let analyzer = try await SpeechAnalyzer(inputAudioFile: file, modules: [transcriber], finishAfterFile: true)
      print(try await text.value)
      _ = analyzer
    } catch {
      FileHandle.standardError.write(Data("\(error.localizedDescription)\n".utf8))
      exit(1)
    }
  }
}

struct Failure: LocalizedError { let errorDescription: String? }
