// 用系统自带的识别把主体抠出来，不联网。要 macOS 14 以上和命令行开发工具。用法：swift cutout.swift 原图 输出.png
import CoreImage
import Foundation
import Vision

func fail(_ s: String) -> Never { FileHandle.standardError.write(Data((s + "\n").utf8)); exit(1) }
let args = CommandLine.arguments
guard args.count == 3, let image = CIImage(contentsOf: URL(fileURLWithPath: args[1]), options: [.applyOrientationProperty: true]) else { fail("图读不出来") }
let request = VNGenerateForegroundInstanceMaskRequest()
let handler = VNImageRequestHandler(ciImage: image)
do {
  try handler.perform([request])
  guard let found = request.results?.first else { fail("图里没认出主体") }
  let out = CIImage(cvPixelBuffer: try found.generateMaskedImage(ofInstances: found.allInstances, from: handler, croppedToInstancesExtent: false))
  try CIContext().writePNGRepresentation(of: out, to: URL(fileURLWithPath: args[2]), format: .RGBA8, colorSpace: CGColorSpace(name: CGColorSpace.sRGB)!)
} catch { fail("抠不出来：\(error.localizedDescription)") }
