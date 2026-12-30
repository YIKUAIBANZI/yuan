import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { forAll } from './kit.ts';
import { compile, cut, serve, source, swiftIO } from './swift-rig.ts';

type Lights = { bandHeight: number; bandTop: number; winHeight: number; x: number[]; midY: number[] };
type Op = [string, number, number];
// 左上角那一行的高，灯要落在它的中线上。
const head = Number(/--h-head:\s*(\d+)px/.exec(source('apps/web/src/styles/tokens.css'))?.[1]);

describe.skipIf(process.platform !== 'darwin')('Mac 壳的红绿灯', () => {
  let swift: ReturnType<typeof serve>;
  beforeAll(async () => {
    const shell = source('apps/mac/Yuan.swift');
    const constants = cut(shell, 'let lightsBand', 'final class AppDelegate');
    const measure = cut(shell, '    if let close = window.standardWindowButton(.closeButton), let mini', '      config.userContentController.addUserScript(WKUserScript(source: extraJS');
    const place = cut(shell, '  var watchingLights = false', '  // 全屏时红绿灯不在');
    const fullScreen = cut(shell, '  func windowDidExitFullScreen', '\n');
    // 真的 AppKit 窗口，不上屏；系统重排就是把那几块放回建窗口时的原位。
    swift = serve(await compile(`
import Cocoa
let tokenHeadHeight = ${head}.0
let boardHost = "h"
${constants}
final class Host: NSObject, NSWindowDelegate {
  var window: NSWindow!
  var extra = ""
  func measure() {
${measure}      extra = extraJS
    }
  }
${place}
  func setLightsAttr(_ on: Bool) {}
${fullScreen}
}
_ = NSApplication.shared
var keep: [Host] = []
${swiftIO}
for r in requests() {
  let host = Host()
  let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 900, height: 700), styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView], backing: .buffered, defer: false)
  window.isReleasedWhenClosed = false; window.toolbar = NSToolbar(); window.toolbarStyle = .unified
  host.window = window; keep.append(host)
  let buttons = [NSWindow.ButtonType.closeButton, .miniaturizeButton, .zoomButton].map { window.standardWindowButton($0)! }
  let band = buttons[0].superview!.superview!
  window.layoutIfNeeded()
  let native = buttons[1].frame.minX - buttons[0].frame.minX
  let gap = (r["gap"] as? NSNumber).map { CGFloat($0.doubleValue) } ?? native
  for i in 1..<3 { buttons[i].setFrameOrigin(NSPoint(x: buttons[0].frame.minX + CGFloat(i) * gap, y: buttons[i].frame.minY)) }
  let original = buttons.map { $0.frame.origin }, originalBand = band.frame
  lightsGap = 20; lightsZoom = 1
  host.measure()
  window.delegate = host
  func read() -> [String: Any] {
    ["bandHeight": band.frame.height, "bandTop": band.frame.maxY, "winHeight": window.frame.height,
     "x": buttons.map { $0.frame.minX }, "midY": buttons.map { $0.frame.midY }]
  }
  // 机器忙时几毫秒内不一定轮到它摆，等到摆好或满 2 秒再读；没摆回去的读到的就是错位置。
  func settle() {
    let end = Date().addingTimeInterval(2)
    let tall = tokenHeadHeight * lightsZoom
    repeat { for _ in 0..<3 { RunLoop.main.run(until: Date().addingTimeInterval(0.001)) } }
    while (abs(band.frame.height - tall) > 0.01 || band.frame.maxY != window.frame.height || buttons[0].frame.minX != 19 || buttons.contains { abs($0.frame.midY - tall / 2) > 0.01 }) && Date() < end
  }
  host.placeLights()
  // 和壳里 ⌘+ ⌘- 一样：改倍数，再摆一次。
  if let zoom = r["zoom"] as? NSNumber { lightsZoom = CGFloat(zoom.doubleValue); host.placeLights() }
  settle()
  var seen: [[String: Any]] = [read()]
  for op in r["ops"] as! [[Any]] {
    let a = (op[1] as! NSNumber).doubleValue, b = (op[2] as! NSNumber).doubleValue
    func relayout() {
      band.frame = NSRect(x: originalBand.minX, y: window.frame.height - originalBand.height, width: window.frame.width, height: originalBand.height)
      for (i, button) in buttons.enumerated() { button.setFrameOrigin(original[i]) }
    }
    switch op[0] as! String {
    case "relayout": relayout()
    case "band": band.frame = NSRect(x: 0, y: window.frame.height - originalBand.height, width: window.frame.width, height: originalBand.height)
    case "buttons": for (i, button) in buttons.enumerated() { button.setFrameOrigin(original[i]) }
    case "resize": window.setFrame(NSRect(x: 0, y: 0, width: a, height: b), display: false)
    case "title": window.title = String(repeating: "元", count: Int(a) % 40)
    case "layout": window.layoutIfNeeded()
    case "exitFullScreen": relayout(); host.windowDidExitFullScreen(Notification(name: NSWindow.didExitFullScreenNotification))
    default: fatalError()
    }
    settle()
    seen.append(read())
  }
  reply(["native": native, "gap": gap, "extra": host.extra, "seen": seen])
  window.delegate = nil; window.close()
}
`));
  }, 180_000);
  afterAll(() => swift?.close());

  type Reply = { native: number; gap: number; extra: string; seen: Lights[] };
  const expectPlaced = (s: Lights, gap: number) => {
    expect({ height: s.bandHeight, top: s.bandTop, x: s.x, midY: s.midY }).toEqual({ height: head, top: s.winHeight, x: [19, 19 + gap, 19 + 2 * gap], midY: [head / 2, head / 2, head / 2] });
  };

  it('改标题、重排、缩放、出全屏之后，红绿灯都回到标题行的设定位置', async () => {
    let moved = 0, checked = 0;
    await forAll((d) => d.list((): Op => [d.pick(['relayout', 'band', 'buttons', 'resize', 'title', 'layout', 'exitFullScreen']), d.int(400, 1600), d.int(520, 1100)], 1, 8), async (ops) => {
      const out = await swift.ask<Reply>({ ops });
      for (const s of out.seen) { expectPlaced(s, out.native); checked++; }
      moved += ops.filter(([k]) => k !== 'layout' && k !== 'title').length;
    }, { runs: 60 });
    expect(checked).toBeGreaterThan(200);
    expect(moved).toBeGreaterThan(150);
  });

  it('系统的灯距是多少，壳里就照多少摆，看板左上角按差值多让', async () => {
    let cases = 0;
    for (let gap = 20; gap <= 28; gap++) {
      const out = await swift.ask<Reply>({ gap, ops: [['relayout', 0, 0]] });
      for (const s of out.seen) expectPlaced(s, gap);
      expect(out.extra).toContain(`'--lights-extra', '${((gap - 20) * 2).toFixed(1)}px'`);
      cases++;
    }
    expect(cases).toBe(9);
    // 这台机器上没改过灯距的原生窗口，壳摆出来的也是它。
    const real = await swift.ask<Reply>({ ops: [] });
    for (const s of real.seen) expectPlaced(s, real.native);
    expect(real.seen).toHaveLength(1);
    expect(real.native).toBeGreaterThanOrEqual(20);
  });

  it('看板缩到几倍，灯那一行就高几倍，灯自己不缩不横移、落在这一行中线上', async () => {
    let checked = 0;
    for (let tenth = 6; tenth <= 20; tenth++) {
      const zoom = tenth / 10;
      const out = await swift.ask<Reply>({ zoom, ops: [['relayout', 0, 0], ['resize', 700, 560], ['exitFullScreen', 0, 0]] });
      expect(out.seen).toHaveLength(4);
      for (const s of out.seen) {
        expect(s.bandHeight, `缩放 ${zoom}`).toBeCloseTo(head * zoom);
        expect(s.bandTop, `缩放 ${zoom}`).toBeCloseTo(s.winHeight);
        expect(s.x, `缩放 ${zoom}`).toEqual([19, 19 + out.native, 19 + 2 * out.native]);
        for (const y of s.midY) expect(y, `缩放 ${zoom}`).toBeCloseTo(head * zoom / 2);
        checked++;
      }
    }
    expect(checked).toBe(60);
  });
});
