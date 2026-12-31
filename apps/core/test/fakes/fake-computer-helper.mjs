#!/usr/bin/env node
// 假助手：动词和输出格式照 src/computer/main.swift，不碰屏幕、鼠标、键盘。
// FAKE_PROBE 是 probe 回的字（默认草稿输入框；'' 是读不出字但窗口认得准，'none' 是点不在目标窗口上、什么都不印）；FAKE_SCREEN=0 / FAKE_AX=0 让 status 里那项是 false。
// FAKE_PANEL 是一个文件：写着 open 是系统的文件选择框开着；写着 after-press 是下一次 press 点开它。
// FAKE_LOG 是一个文件，每次调用追加一行参数。
// FAKE_PAGE 是一个文件，写着当前窗口的网址（主人的浏览器）；open 带网址就新开 77 号窗口。
// FAKE_TREE 是一个 JSON 文件，tree 回它的元素（默认一个窗口里一个按钮）；press/set 照真助手核对路径上的角色和名字。
// FAKE_SLOW 是一个文件，写着 {after, nodes}：再读第 after 次树才换成 nodes（慢的应用）。
// 截图：FAKE_SCALE 是图片像素比窗口点（默认 1；几个应用不一样就写 {bundle: 倍率}）；FAKE_WORDS 是一个 JSON 文件，写着图上认出来的字（默认没有）；FAKE_WORDS_ERROR 是识字失败的原因。
// FAKE_CHANGED 是一个文件，写着动作前后两张图变了多少（0 是没变；默认 0.2），只在带了上一张图时回；FAKE_PATCH 是一个文件，写着 moved 是要点的那一块画面变了。
// 右键（click、press 的怎么点里 button 是 right）回 MENU 这份菜单；菜单栏顶层是「文件」「编辑」，「文件」下面有这几项。
// FAKE_DRAG 是一个文件，写着 blocked 是终点被挡着，写着 mouse 是借了真鼠标，写着 unknown 是说不准收没收下。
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
const fileOf = (path) => (path ? readFileSync(path, 'utf8').trim() : '');
const scaleOf = (app) => { const s = JSON.parse(process.env.FAKE_SCALE ?? '1'); return typeof s === 'number' ? s : s[app] ?? 1; };
const treeNow = () => {
  const slow = JSON.parse(fileOf(process.env.FAKE_SLOW) || 'null');
  if (!slow?.after) return TREE;
  slow.after -= 1;
  writeFileSync(process.env.FAKE_SLOW, JSON.stringify(slow));
  return slow.after ? TREE : slow.nodes;
};
const item = (title, more = {}) => ({ title, enabled: true, checked: false, hasSubmenu: false, ...more });
const MENU = [item('打开'), item('发送给朋友'), item('灰的', { enabled: false }), item('更多', { hasSubmenu: true })];
const BARS = { '': [item('文件', { hasSubmenu: true }), item('编辑', { hasSubmenu: true })], 文件: [item('新建', { shortcut: 'cmd+n' }), item('存储为…'), item('灰的', { enabled: false }), item('发送…')] };
const wayOf = (text) => (text ? JSON.parse(text) : {});
const refuse = (why) => { process.stderr.write(`${why}\n`); process.exit(1); };
const page = process.env.FAKE_PAGE ? readFileSync(process.env.FAKE_PAGE, 'utf8') : '';
const panel = process.env.FAKE_PANEL ? readFileSync(process.env.FAKE_PANEL, 'utf8') : '';
if (panel === 'after-press' && verb === 'press') writeFileSync(process.env.FAKE_PANEL, 'open');
if (panel === 'open' && verb === 'probe') say(JSON.stringify({ panel: true }));
else if (panel === 'open' && ['tree', 'shot', 'zoom', 'press', 'set', 'click', 'key', 'type', 'scroll', 'drag', 'menu', 'menu-pick', 'context', 'context-pick'].includes(verb)) say(JSON.stringify({ status: 'file_panel', window: 7 }));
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
else if (verb === 'shot') {
  writeFileSync(rest[0], Buffer.from(PNG, 'base64'));
  const share = Number(fileOf(process.env.FAKE_CHANGED) || 0.2);
  const words = process.env.FAKE_WORDS_ERROR ? { wordsError: process.env.FAKE_WORDS_ERROR } : { words: JSON.parse(fileOf(process.env.FAKE_WORDS) || '[]') };
  // 真助手读得到那张图才比。
  if (rest[2]) readFileSync(rest[2]);
  say(JSON.stringify({ target, size: '800x600', scale: scaleOf(bundle), origin: [100, 50], window, page, ...words, ...(rest[2] && { changed: share > 0, share }) }));
}
else if (verb === 'zoom') { writeFileSync(rest[0], Buffer.from(PNG, 'base64')); say(JSON.stringify({ size: '400x300', window: Number(rest.at(-1).split(':')[2]), page })); }
else if (verb === 'windows') say(JSON.stringify([{ window: 7, title: '主窗口', size: '800x600', onscreen: true, minimized: false, front: true }, { window: 8, title: '设置', size: '400x300', onscreen: false, minimized: true, front: false }]));
else if (verb === 'tree') { if (rest[1] && rest[1] !== target) refuse('换了一扇窗口，先 ui_tree'); say(JSON.stringify({ nodes: treeNow(), cut: false, target, window, page })); }
else if (verb === 'press' || verb === 'set') {
  const n = TREE.find((t) => t.ref === rest[0]);
  if (n?.role !== rest[1] || n?.name !== rest[2]) { refuse('界面变了，先 ui_tree'); }
  if (rest.at(-1).split(':').slice(0, 2).join() !== target.split(':').slice(0, 2).join() || (TREE[0]?.target && rest.at(-1) !== target)) { refuse('原来那扇窗口没了，或者不在当前桌面，先 ui_tree'); }
  const confirm = TREE[0]?.confirm ?? 'accepted';
  say(JSON.stringify(verb === 'press' ? { status: 'accepted', press: rest[3] ? 'posted' : 'accepted', ...(wayOf(rest[3]).button === 'right' && { menu: MENU }) }
    : rest[4] === '1' ? { set: 'verified', confirm, status: confirm === 'accepted' ? 'accepted' : 'partial' }
    : { status: 'verified', set: 'verified' }));
}
else if (verb === 'click') {
  if (rest[2]) readFileSync(rest[2]);
  if (fileOf(process.env.FAKE_PATCH) === 'moved') refuse('那个位置的画面变了，先重新 screenshot');
  say(JSON.stringify({ status: 'accepted', click: 'posted', ...(wayOf(rest[3]).button === 'right' && { menu: MENU }) }));
}
else if (['menu', 'menu-pick', 'context', 'context-pick'].includes(verb)) {
  const path = JSON.parse(rest[0]), pick = verb.endsWith('pick'), level = verb.startsWith('context') ? MENU : BARS[(pick ? path.slice(0, -1) : path).join()] ?? [];
  const hit = level.find((i) => i.title === path.at(-1));
  if (!pick) say(JSON.stringify({ items: level }));
  else if (!hit) say(JSON.stringify({ status: 'blocked', why: `菜单里没有「${path.at(-1)}」`, items: level.map((i) => i.title) }));
  else say(JSON.stringify(hit.enabled ? { status: 'accepted', title: hit.title } : { status: 'blocked', why: `「${hit.title}」这一项现在不能用` }));
}
else if (verb === 'context-close') say(JSON.stringify({ status: 'accepted' }));
else if (verb === 'drag') {
  const spec = JSON.parse(rest[0]), how = fileOf(process.env.FAKE_DRAG);
  for (const end of [spec.from, spec.to]) if (end.shot) readFileSync(end.shot);
  say(JSON.stringify(how === 'unknown' ? { status: 'unknown' } : how === 'blocked' ? { status: 'blocked', why: '终点被「别的应用」的窗口挡着' } : { status: 'accepted', how: how || (spec.from.bundle === spec.to.bundle ? 'window' : 'background') }));
}
else if (verb === 'key') say(JSON.stringify({ status: 'accepted', key: 'posted' }));
else if (verb === 'scroll') say(JSON.stringify({ status: 'accepted', scroll: 'posted' }));
else if (verb === 'type') say(JSON.stringify({ status: 'accepted', clipboard: 'restored' }));
else say('ok');
