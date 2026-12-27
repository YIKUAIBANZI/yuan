import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';

it.runIf(process.platform === 'darwin')('Swift 写入与 Confirm 分开验证，隔离剪贴板逐项还原，拒绝私有类型和空承诺，保留中途复制', () => {
  const source = readFileSync(new URL('../src/computer/main.swift', import.meta.url), 'utf8');
  const functions = source.slice(source.indexOf('// MARK: Pasteboard'));
  const fixture = `
import AppKit
import ApplicationServices
${functions}
var calls = 0
func run(_ code: AXError, supported: Bool = true, same: Bool = true, readback: String = "a") -> String {
  let result = writeValue("a", submit: true, set: { .success }, read: { readback },
    supports: { supported }, unchanged: { same }, confirm: { calls += 1; return code })
  return result["status"] as! String
}
precondition(run(.success, supported: false) == "partial")
precondition(run(.success, same: false) == "partial")
precondition(run(.success, readback: "b") == "unknown")
precondition(calls == 0)
precondition(run(.failure) == "partial")
precondition(run(.cannotComplete) == "partial")
precondition(run(.success) == "accepted")
precondition(calls == 3)
let board = NSPasteboard.withUniqueName()
defer { board.releaseGlobally() }
let a = NSPasteboardItem(), b = NSPasteboardItem()
a.setData(Data([1,2,3]), forType: .png)
a.setData(Data(#"{\\rtf1 hello}"#.utf8), forType: .rtf)
a.setData(Data(), forType: .init("org.nspasteboard.ConcealedType"))
b.setString("原文", forType: .string)
precondition(board.writeObjects([a,b]))
let old = materialize(board)!
precondition(paste(board, "临时") { true } == "restored")
precondition(materialize(board) == old)
precondition(paste(board, "临时", ready: {
  board.clearContents()
  board.setString("人工复制", forType: .string)
  return true
}) { fatalError("人工复制后不能发键") } == "changed")
precondition(board.string(forType: .string) == "人工复制")
for kind in ["com.private.data", "com.apple.filepromise"] {
  board.clearContents()
  board.setData(Data([9]), forType: .init(kind))
  let count = board.changeCount
  precondition(paste(board, "不可写") { fatalError() } == "unsupported")
  precondition(board.changeCount == count)
}
board.declareTypes([.string], owner: nil)
precondition(paste(board, "不可写") { fatalError() } == "unsupported")
let long = String(repeating: "字", count: 19) + "😀尾巴"
let parts = typedParts(long)
precondition(parts.map(\\.count) == [19, 4])
precondition(parts.map { String(decoding: $0, as: UTF16.self) }.joined() == long)
print("ok")
`;
  expect(execFileSync('/usr/bin/swift', ['-'], { input: fixture, encoding: 'utf8' }).trim()).toBe('ok');
}, 60_000);

// 与真实引导共用原生视图和拖放数据，不打开系统设置、不写通用剪贴板。
it.runIf(process.platform === 'darwin')('授权面板分别定位两项权限，整张卡拖出的是应用文件 URL', () => {
  const source = readFileSync(new URL('../src/computer/main.swift', import.meta.url), 'utf8');
  const guide = source.slice(source.indexOf('// MARK: Permission guide'), source.indexOf('// MARK: End permission guide'));
  const fixture = `
import AppKit
func fail(_ message: String) -> Never { fatalError(message) }
${guide}
let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let target = URL(fileURLWithPath: "/Applications/元.app", isDirectory: true)
precondition(ComputerPrivacy(rawValue: "other") == nil)
for (kind, pane) in [(ComputerPrivacy.screen, "Privacy_ScreenCapture"), (.accessibility, "Privacy_Accessibility")] {
  precondition(kind.settings.absoluteString == "x-apple.systempreferences:com.apple.preference.security?" + pane)
  let panel = YuanPermissionPanel(kind, target)
  precondition(!panel.hidesOnDeactivate && panel.level == .floating)
  let tile = panel.contentView!.subviews.compactMap { $0 as? YuanDragTile }.first!
  for x in [32, 90, 214] { precondition(tile.hitTest(NSPoint(x: x, y: 80)) === tile) }
  let board = NSPasteboard.withUniqueName()
  defer { board.releaseGlobally() }
  precondition(board.writeObjects([tile.dragFile]))
  precondition(board.string(forType: .fileURL) == target.absoluteString)
}
print("ok")
`;
  expect(execFileSync('/usr/bin/swift', ['-'], { input: fixture, encoding: 'utf8' }).trim()).toBe('ok');
}, 60_000);

// 助手只在主人的机器上现编，写坏了要到打开开关才看得见。
it.runIf(process.platform === 'darwin')('助手的几个文件合起来编得过', () => {
  const dir = new URL('../src/computer/', import.meta.url).pathname;
  execFileSync('/usr/bin/swiftc', ['-typecheck', ...readdirSync(dir).filter((f) => f.endsWith('.swift')).map((f) => join(dir, f))], { stdio: 'pipe' });
}, 60_000);

it.runIf(process.platform === 'darwin')('应用图标画成 128×128 像素的 PNG，不是空白', () => {
  const source = readFileSync(new URL('../src/computer/main.swift', import.meta.url), 'utf8');
  const fixture = `
import AppKit
${source.slice(source.indexOf('// MARK: App icon'), source.indexOf('// MARK: End app icon'))}
let image = NSBitmapImageRep(data: iconPNG("/System/Library/CoreServices/Finder.app")!)!
precondition(image.pixelsWide == 128 && image.pixelsHigh == 128)
precondition(image.colorAt(x: 64, y: 64)!.alphaComponent > 0.9)
print("ok")
`;
  expect(execFileSync('/usr/bin/swift', ['-'], { input: fixture, encoding: 'utf8' }).trim()).toBe('ok');
}, 60_000);
