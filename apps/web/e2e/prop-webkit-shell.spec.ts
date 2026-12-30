// Mac 壳的引擎（系统 WKWebView）才有的版面毛病：Chromium 里量不出来，这里用壳探针的同一份源码在屏外开一扇窗量。
import { execFile } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { test, expect } from './fixture.ts';
import { createPairCode } from '../../core/src/pairing.ts';
import { forAll } from '../../core/test/prop/kit.ts';

const run = promisify(execFile);
type Seen = { width: number; right: boolean; yuan: number; mine: number; box: [number, number]; scrolls: boolean; xs: number[]; slot: number };

/** 探针照抄，只改三处：窗口放到屏外不抢焦点；页面能叫它改窗宽；量完就退。 */
function offscreen(source: string) {
  const swap = (from: string, to: string) => { expect(source.includes(from), `探针源码里找不到 ${from}`).toBe(true); source = source.replace(from, to); };
  swap('styleMask: [.titled, .closable, .resizable, .fullSizeContentView]', 'styleMask: [.borderless]');
  swap('window.center(); window.makeKeyAndOrderFront(nil); NSApp.activate(ignoringOtherApps: true)', 'window.setFrameOrigin(NSPoint(x: -6000, y: -6000)); window.orderBack(nil)');
  swap('if s.hasPrefix("snap:") {', 'if s.hasPrefix("size:") { window.setContentSize(NSSize(width: Double(s.dropFirst(5))!, height: 800)); return }\n    if s.hasPrefix("snap:") {');
  return source;
}

/** 注进页面的量测：照清单改窗宽、开合右栏，量气泡和输入框的边，再开合一次左栏逐帧记对话栏左缘。 */
const script = (cases: { width: number; right: boolean }[]) => `(async () => {
  const say = m => window.webkit.messageHandlers.probe.postMessage(m);
  const out = { seen: [] };
  const wait = ms => new Promise(r => setTimeout(r, ms));
  const q = s => document.querySelector(s);
  const until = async fn => { for (let i = 0; i < 300 && !fn(); i++) await wait(50); };
  const toggle = () => q('.chat-head button.head-toggle[aria-label="任务"]');
  const rest = async () => { let last = '', same = 0; while (same < 6) { await wait(40); const c = q('.chat-column'); const b = c.getBoundingClientRect(); const now = b.left + ',' + b.width + ',' + q('form.composer').getBoundingClientRect().left; same = now === last && !c.hasAttribute('data-moving') && !q('.board[data-glide]') ? same + 1 : 0; last = now; } };
  try {
    await until(() => q('.msg-banz') && q('form.composer'));
    for (const c of ${JSON.stringify(cases)}) {
      say('size:' + c.width);
      await until(() => innerWidth === c.width); await wait(400);
      if (toggle().getAttribute('aria-pressed') !== String(c.right)) toggle().click();
      await wait(100); await rest();
      const text = sel => [...document.querySelectorAll(sel)].at(-1).querySelector('.msg-text').getBoundingClientRect();
      const composer = q('form.composer').getBoundingClientRect(); const log = q('.chat-log');
      const one = { width: innerWidth, right: c.right, yuan: text('.msg-yuan').left, mine: text('.msg-banz').right, box: [composer.left, composer.right], scrolls: log.scrollHeight > log.clientHeight, xs: [], slot: q('.chat-column').getBoundingClientRect().left - log.getBoundingClientRect().left - parseFloat(getComputedStyle(q('.chat-column')).marginLeft) };
      const button = q('.board').dataset.side === 'open' ? q('button[aria-label="收起侧边栏"]') : q('.chat-head button[aria-label="展开侧边栏"]');
      if (button) {
        const column = q('.chat-column');
        button.click();
        const start = performance.now();
        await new Promise(done => { const tick = () => { one.xs.push(Math.round(column.getBoundingClientRect().left)); if (performance.now() - start < 700) requestAnimationFrame(tick); else done(); }; requestAnimationFrame(tick); });
        await rest();
      }
      out.seen.push(one);
    }
  } catch (e) { out.error = String(e && e.stack || e); }
  out.done = true; say(JSON.stringify(out));
})();`;

test('壳的引擎里随便什么窗宽：气泡两边和输入框对齐，开合左栏时对话栏左缘一路单向滑过去', async ({ yuan }) => {
  test.skip(process.platform !== 'darwin', '只有 macOS 有 WKWebView');
  for (let i = 0; i < 8; i++) {
    const asked = yuan.writer.user(`问第 ${i} 句`);
    yuan.ledger.recordUser(asked);
    yuan.writer.assistant(`回第 ${i} 句：${'这是一段比较长的回复。'.repeat(8)}`, `turn-wk-${i}`, [asked.event_id]);
  }
  const last = yuan.writer.user('这一句写得很长，好让我的气泡撑到最宽。'.repeat(8));
  yuan.ledger.recordUser(last);
  yuan.ledger.db.prepare('UPDATE inbound SET processed=1').run();
  const cases: { width: number; right: boolean }[] = [];
  await forAll((d) => ({ width: d.pick([d.int(800, 1000), d.int(1000, 1300), d.int(1300, 1700)]), right: d.bool() }), c => { cases.push(c); }, { runs: 10 });

  const tmp = mkdtempSync(join(tmpdir(), 'yuan-wk-'));
  const app = join(tmp, 'WKProbe.app'); const macos = join(app, 'Contents/MacOS'); mkdirSync(macos, { recursive: true });
  writeFileSync(join(tmp, 'Probe.swift'), offscreen(readFileSync(fileURLToPath(new URL('../../mac/probe/Probe.swift', import.meta.url)), 'utf8')));
  writeFileSync(join(tmp, 'script.js'), script(cases));
  writeFileSync(join(app, 'Contents/Info.plist'), `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict>
    <key>CFBundleExecutable</key><string>WKProbe</string><key>CFBundleIdentifier</key><string>local.yuan.wkprobe.prop</string>
    <key>CFBundlePackageType</key><string>APPL</string><key>LSUIElement</key><true/>
    <key>NSAppTransportSecurity</key><dict><key>NSAllowsLocalNetworking</key><true/><key>NSExceptionDomains</key><dict><key>yuan.localhost</key><dict><key>NSExceptionAllowsInsecureHTTPLoads</key><true/></dict></dict></dict>
  </dict></plist>`);
  await run('swiftc', ['-swift-version', '5', '-o', join(macos, 'WKProbe'), join(tmp, 'Probe.swift'), '-framework', 'Cocoa', '-framework', 'WebKit']);
  await run('codesign', ['-f', '-s', '-', app]);
  const url = `http://yuan.localhost:${yuan.proxy.port}/#pair=${createPairCode(yuan.data).code}`;
  // core 就在本进程里，得异步等。末两个参数让这个进程的滚动条常驻：浮层滚动条不占槽位，量不出槽位的毛病。
  await run('open', ['-n', '-W', '--stdout', join(tmp, 'log.txt'), '--stderr', join(tmp, 'err.txt'), app, '--args', url, join(tmp, 'script.js'), tmp, '-AppleShowScrollBars', 'Always'], { timeout: 80_000 });
  const result = JSON.parse(readFileSync(join(tmp, 'result.json'), 'utf8')) as { error?: string; seen: Seen[] };
  expect(result.error).toBeUndefined();
  expect(result.seen.length).toBe(cases.length);
  let slid = 0;
  for (const s of result.seen) {
    const where = `窗宽 ${s.width} 右栏${s.right ? '开' : '关'}`;
    expect(s.scrolls, where).toBe(true);
    // 槽位真的在，对齐那两条才算数。
    expect(s.slot, where).toBeGreaterThan(2);
    expect(Math.abs(s.yuan - s.box[0]), `${where} 左边 ${s.yuan} 对 ${s.box[0]}`).toBeLessThanOrEqual(1);
    expect(Math.abs(s.mine - s.box[1]), `${where} 右边 ${s.mine} 对 ${s.box[1]}`).toBeLessThanOrEqual(1);
    const [first = 0] = s.xs; const end = s.xs.at(-1) ?? 0;
    const moves = s.xs.slice(1).map((x, i) => x - (s.xs[i] as number)).filter(d => d !== 0);
    expect(moves.every(d => d > 0) || moves.every(d => d < 0), `${where} 不单向 ${s.xs.join()}`).toBe(true);
    // 挪得够远的那几次，中间得真有过渡的位置，不是停着等到头再跳。
    if (Math.abs(end - first) > 40) { expect(new Set(s.xs).size, `${where} 原地等着再跳 ${s.xs.join()}`).toBeGreaterThanOrEqual(5); slid++; }
  }
  expect(slid).toBeGreaterThanOrEqual(3);
});
