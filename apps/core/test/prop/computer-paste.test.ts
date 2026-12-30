import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { product } from './kit.ts';
import { compile, cut, serve, source, swiftIO } from './swift-rig.ts';

// 主人可能干的三种事。
const KINDS = ['copy', 'private', 'clear'] as const;
type Outcome = { result: string; delivered: string[]; points: number; wrote: number };

describe.skipIf(process.platform !== 'darwin')('借剪贴板贴字', () => {
  let swift: ReturnType<typeof serve>;
  beforeAll(async () => {
    const main = source('apps/core/src/computer/main.swift');
    const paste = cut(main, '// MARK: Pasteboard', '/// 一个按键事件最多带');
    // 假剪贴板：每次被碰之前都是一个插进「别的应用写剪贴板」的点。
    // 最后一次查完到按键发出之间那一瞬系统没给原子办法，不插。
    swift = serve(await compile(`
import Foundation
var plan: [Int: String] = [:], points = 0, wrote = 0
func point() {
  if let kind = plan[points] { NSPasteboard.current!.external(kind); wrote += 1 }
  points += 1
}
final class NSPasteboardItem {
  var values: [NSPasteboard.PasteboardType: Data] = [:]
  var types: [NSPasteboard.PasteboardType] { point(); return values.keys.sorted { $0.rawValue < $1.rawValue } }
  func data(forType type: NSPasteboard.PasteboardType) -> Data? { point(); return values[type] }
  func setData(_ data: Data, forType type: NSPasteboard.PasteboardType) -> Bool { values[type] = data; return true }
}
final class NSPasteboard {
  struct PasteboardType: Hashable {
    let rawValue: String
    init(_ raw: String) { rawValue = raw }
    static let string = PasteboardType("public.utf8-plain-text"), rtf = PasteboardType("public.rtf"), rtfd = PasteboardType("rtfd"),
      html = PasteboardType("public.html"), png = PasteboardType("public.png"), tiff = PasteboardType("public.tiff"), pdf = PasteboardType("pdf")
  }
  static var current: NSPasteboard?
  private var count = 0, items: [NSPasteboardItem] = []
  var changeCount: Int { point(); return count }
  var pasteboardItems: [NSPasteboardItem]? { point(); return items }
  func clearContents() -> Int { point(); items = []; count += 1; return count }
  func setString(_ text: String, forType type: PasteboardType) -> Bool { point(); put(text, type); return true }
  func writeObjects(_ objects: [NSPasteboardItem]) -> Bool { point(); items += objects; return true }
  func put(_ text: String, _ type: PasteboardType) { let item = NSPasteboardItem(); item.values[type] = Data(text.utf8); items = [item] }
  func external(_ kind: String) {
    count += 1; items = []
    if kind == "copy" { put("主人刚复制的", .string) }
    if kind == "private" { put("密", PasteboardType("com.private.data")) }
  }
  // 按 Cmd+V 时目标收到什么。
  var front: String? { items.first?.values[.string].map { String(decoding: $0, as: UTF8.self) } }
}
${paste}
${swiftIO}
for r in requests() {
  let board = NSPasteboard(); NSPasteboard.current = board
  board.put("原来的", .string)
  plan = [:]; points = 0; wrote = 0
  for w in r["writes"] as! [[Any]] { plan[w[0] as! Int] = (w[1] as! String) }
  let ok = r["ready"] as! Bool
  var delivered: [String] = []
  let result = paste(board, "指定文本", ready: { point(); return ok }) { delivered.append(board.front ?? "(空)"); point(); return true }
  reply(["result": result, "delivered": delivered, "points": points, "wrote": wrote])
}
`));
  }, 60_000);
  afterAll(() => swift?.close());

  it('不管主人在哪一步动了剪贴板，贴进目标的只有指定文本，或者什么都不贴', async () => {
    const ask = (writes: [number, string][], ready = true) => swift.ask<Outcome>({ writes, ready });
    const clean = await ask([]);
    expect(clean).toMatchObject({ result: 'restored', delivered: ['指定文本'] });
    expect((await ask([], false)).delivered).toEqual([]);
    const points = Array.from({ length: clean.points + 4 }, (_, i) => i);
    let cases = 0, touched = 0, blocked = 0;
    const check = async (writes: [number, string][], ready: boolean) => {
      const out = await ask(writes, ready);
      for (const text of out.delivered) expect(text, JSON.stringify({ writes, ready })).toBe('指定文本');
      if (!ready) expect(out.delivered).toEqual([]);
      cases++; if (out.wrote) touched++; if (out.wrote && !out.delivered.length) blocked++;
    };
    for (const [at, kind, ready] of product(points, KINDS, [true, false])) await check([[at, kind]], ready);
    for (const [a, b, first, second] of product(points, points, KINDS, KINDS)) if (a < b) await check([[a, first], [b, second]], true);
    expect(clean.points).toBeGreaterThan(10);
    expect(cases).toBe(points.length * 6 + (points.length * (points.length - 1)) / 2 * 9);
    expect(touched).toBeGreaterThan(cases * 0.7);
    expect(blocked).toBeGreaterThan(100);
  }, 30_000);
});
