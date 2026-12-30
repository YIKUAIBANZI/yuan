import { createServer, type Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { product } from './kit.ts';
import { compile, cut, serve, source, swiftIO } from './swift-rig.ts';

describe.skipIf(process.platform !== 'darwin')('Mac 壳的重新载入', () => {
  let swift: ReturnType<typeof serve>;
  let server: Server;
  let base: string;
  beforeAll(async () => {
    server = createServer((_q, res) => { res.writeHead(200, { 'content-type': 'text/html', 'cache-control': 'no-store' }); res.end('<!doctype html><p>board'); });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const shell = source('apps/mac/Yuan.swift');
    const load = cut(shell, '  func load() {', '\n  // 双击就能用');
    const reload = cut(shell, '  @objc func reloadBoard', '  @objc func zoomIn');
    // 真的 WKWebView：是整页加载还是页内跳转由 WebKit 自己说了算。
    swift = serve(await compile(`
import Cocoa
import WebKit
let boardURL = URL(string: CommandLine.arguments[1] + "/")!
var code: String?
func pairCode() -> String? { code }
final class Host: NSObject {
  var web = WKWebView(frame: NSRect(x: 0, y: 0, width: 300, height: 200))
  var retry: Timer?
  var showingOffline = false, lockedReloads = 0
${load}
${reload}
}
_ = NSApplication.shared
let host = Host()
func spin(_ seconds: Double, until: () -> Bool) {
  let end = Date().addingTimeInterval(seconds)
  while !until() && Date() < end { RunLoop.main.run(until: Date().addingTimeInterval(0.005)) }
}
func js(_ script: String) -> String {
  var out: String?
  host.web.evaluateJavaScript(script) { value, _ in out = "\\(value ?? "")" }
  spin(2) { out != nil }
  return out ?? ""
}
func idle() { spin(0.02) { false }; spin(3) { !host.web.isLoading } }
${swiftIO}
for r in requests() {
  code = r["code"] as? String
  host.showingOffline = r["path"] is NSNull
  host.web.load(URLRequest(url: URL(string: "about:blank")!)); idle()
  if let path = r["path"] as? String { host.web.load(URLRequest(url: URL(string: CommandLine.arguments[1] + path)!)) }
  else { host.web.loadHTMLString("<!doctype html><p>offline", baseURL: nil) }
  idle()
  let marked = js("window.__old = 1")
  host.reloadBoard(nil)
  var fresh = false
  spin(1.5) { fresh = !host.web.isLoading && js("String(window.__old) + ' ' + document.body.textContent") == "undefined board"; return fresh }
  reply(["marked": marked, "fresh": fresh])
}
`), [base]);
  }, 60_000);
  afterAll(() => { swift?.close(); server?.close(); });

  it('不管当前地址带不带片段、是不是离线页，重新载入一次就整页重来', async () => {
    const paths = ['/', '/#pair=AAAA', '/#pair=BBBB', '/#settings', '/?x=1', '/tasks', '/tasks#pair=AAAA', null] as const;
    let cases = 0;
    for (const [path, code] of product(paths, ['AAAA', null])) {
      const out = await swift.ask<{ marked: string; fresh: boolean }>({ path, code });
      expect(out, `${path} ${code}`).toEqual({ marked: '1', fresh: true });
      cases++;
    }
    expect(cases).toBe(16);
  }, 30_000);
});
