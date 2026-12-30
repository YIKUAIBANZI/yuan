#!/usr/bin/env node
// 假助手：动词和输出格式照 src/computer/main.swift，不碰屏幕、鼠标、键盘。
// FAKE_PROBE 是 probe 回的字（默认草稿输入框；'' 是读不出字但窗口认得准，'none' 是点不在目标窗口上、什么都不印）；FAKE_SCREEN=0 / FAKE_AX=0 让 status 里那项是 false。
// FAKE_PANEL 是一个文件：写着 open 是系统的文件选择框开着；写着 after-press 是下一次 press 点开它。
// FAKE_LOG 是一个文件，每次调用追加一行参数。
// FAKE_PAGE 是一个文件，写着当前窗口的网址（主人的浏览器）；open 带网址就新开 77 号窗口。
// FAKE_TREE 是一个 JSON 文件，tree 回它的元素（默认一个窗口里一个按钮）；press/set 照真助手核对路径上的角色和名字。
import { Buffer } from 'node:buffer';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import process from 'node:process';
import { createInterface } from 'node:readline';

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const APPS = [
  { name: '计算器', bundle: 'com.apple.calculator', running: true },
  { name: '备忘录', bundle: 'com.apple.Notes', running: false },
  { name: '微信', bundle: 'com.tencent.xinWeChat', running: true },
];
const [verb, bundle, ...rest] = process.argv.slice(2);
if (process.env.FAKE_LOG) appendFileSync(process.env.FAKE_LOG, `${JSON.stringify(process.argv.slice(2))}\n`);
const say = (s) => process.stdout.write(`${s}\n`);
const TREE = process.env.FAKE_TREE ? JSON.parse(readFileSync(process.env.FAKE_TREE, 'utf8')) : [
  { d: 0, ref: 'w0', role: 'window', name: '计算器', value: '', act: false },
  { d: 1, ref: 'w0.0', role: 'button', name: '7', value: '', act: true },
];

// 窗口号在 target 第三段；点名了窗口就照它回。
const [chosen] = verb === 'tree' ? rest.slice(2) : verb === 'shot' ? rest.slice(1) : [];
const window = Number(chosen || 7);
const target = TREE[0]?.target ?? `123:1:${window}`;
const page = process.env.FAKE_PAGE ? readFileSync(process.env.FAKE_PAGE, 'utf8') : '';
const panel = process.env.FAKE_PANEL ? readFileSync(process.env.FAKE_PANEL, 'utf8') : '';
if (panel === 'after-press' && verb === 'press') writeFileSync(process.env.FAKE_PANEL, 'open');
if (panel === 'open' && verb === 'probe') say(JSON.stringify({ panel: true }));
else if (panel === 'open' && ['tree', 'shot', 'press', 'set', 'click', 'key', 'type', 'scroll'].includes(verb)) say(JSON.stringify({ status: 'file_panel', window: 7 }));
else if (verb === 'status') say(JSON.stringify({ screen: process.env.FAKE_SCREEN !== '0', accessibility: process.env.FAKE_AX !== '0' }));
else if (verb === 'open' || verb === 'front') say(JSON.stringify({ status: 'verified', window: rest[0] ? 77 : 7 }));
else if (verb === 'browsers') {
  const all = [{ name: 'Safari浏览器', bundle: 'com.apple.Safari', running: true, default: false, recent: true }, { name: 'Google Chrome', bundle: 'com.google.Chrome', running: true, default: true, recent: false }];
  say(JSON.stringify(bundle ? all.filter((b) => b.bundle === bundle).map((b) => ({ ...b, windows: [{ window: 41, title: '周报', url: 'https://docs.example.com/', tabs: [] }] })) : all));
}
// 光标常驻：带位置的走到了回一行，不带的是元在看这扇窗。
else if (verb === 'cursor') createInterface({ input: process.stdin }).on('line', (line) => { if (process.env.FAKE_LOG) appendFileSync(process.env.FAKE_LOG, `${JSON.stringify(['cursor-to', line])}\n`); if (JSON.parse(line).x !== undefined) say('ok'); });
else if (verb === 'apps') say(JSON.stringify(APPS));
else if (verb === 'icon') { const known = APPS.some((a) => a.bundle === bundle); if (known) writeFileSync(rest[0], Buffer.from(PNG, 'base64')); say(known ? 'ok' : 'none'); }
else if (verb === 'name') say(APPS.find((a) => a.bundle === bundle)?.name ?? bundle);
else if (verb === 'probe') {
  const label = process.env.FAKE_PROBE ?? 'AXTextField 草稿';
  if (label !== 'none') say(JSON.stringify({ label, target: TREE[0]?.target ?? `123:1:${rest[0] || 7}`, fingerprint: label || 'window' }));
}
else if (verb === 'shot') { writeFileSync(rest[0], Buffer.from(PNG, 'base64')); say(JSON.stringify({ target, size: '800x600', origin: [100, 50], window, page })); }
else if (verb === 'tree') say(JSON.stringify({ nodes: TREE, cut: false, target, window, page }));
else if (verb === 'press' || verb === 'set') {
  const n = TREE.find((t) => t.ref === rest[0]);
  if (n?.role !== rest[1] || n?.name !== rest[2]) { process.stderr.write('界面变了，先 ui_tree\n'); process.exit(1); }
  if (rest.at(-1).split(':').slice(0, 2).join() !== target.split(':').slice(0, 2).join() || (TREE[0]?.target && rest.at(-1) !== target)) { process.stderr.write('目标窗口变了'); process.exit(1); }
  const confirm = TREE[0]?.confirm ?? 'accepted';
  say(JSON.stringify(verb === 'press' ? { status: 'accepted', press: 'accepted' }
    : rest[4] === '1' ? { set: 'verified', confirm, status: confirm === 'accepted' ? 'accepted' : 'partial' }
    : { status: 'verified', set: 'verified' }));
}
else if (verb === 'click') say(JSON.stringify({ status: 'accepted', click: 'posted' }));
else if (verb === 'key') say(JSON.stringify({ status: 'accepted', key: 'posted' }));
else if (verb === 'scroll') say(JSON.stringify({ status: 'accepted', scroll: 'posted' }));
else if (verb === 'type') say(JSON.stringify({ status: 'accepted', clipboard: 'restored' }));
else say('ok');
