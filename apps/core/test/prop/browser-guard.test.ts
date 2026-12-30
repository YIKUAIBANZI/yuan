import { writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { BrowserSites } from '@yuan/shared';
import { expect, it } from 'vitest';
import { browserGuard, tabUrls } from '../../src/agent/mcp-browser.ts';
import { browserRig, rules, toolEnv } from '../browser-rig.ts';
import { everyOne, forAll, product } from './kit.ts';

// 主人看得见、点得着的那些；别的一律不该能用。这份名单故意不从源码里取。
const ALLOWED = ['browser_navigate', 'browser_navigate_back', 'browser_close', 'browser_tabs', 'browser_snapshot', 'browser_take_screenshot', 'browser_click',
  'browser_type', 'browser_press_key', 'browser_hover', 'browser_select_option', 'browser_wait_for', 'browser_file_upload', 'browser_handle_dialog'];
const STAY = ['browser_snapshot', 'browser_take_screenshot', 'browser_click', 'browser_type', 'browser_press_key', 'browser_hover', 'browser_select_option',
  'browser_wait_for', 'browser_handle_dialog'];
const NOWHERE = [undefined, 'about:blank', 'data:text/html,<a>', 'file:///etc/hosts', 'chrome://settings', 'javascript:alert(1)', 'blob:null/1', 'about:srcdoc', '不是网址', ''];
const open: BrowserSites[] = [rules([]), rules([], 'ask'), rules([['x.com', 'allow']])];
const guard = (sites: BrowserSites) => browserGuard(() => sites);

it('不知道停在哪个网页时，读页面和动页面的工具一律拦下', () => {
  expect(everyOne(product(STAY, NOWHERE, open), ([tool, page, sites]) => {
    expect(guard(sites)(tool, {}, page, undefined, undefined)?.block, `${tool} @ ${page}`).toBeTruthy();
  })).toBe(STAY.length * NOWHERE.length * 3);
  expect(everyOne(STAY, (tool) => { expect(guard(rules([]))(tool, {}, 'https://ok.com/', undefined)?.block).toBeUndefined(); })).toBe(STAY.length);
});

it('名单外的工具在任何页面上都拦下；网页以外的地址去不了', () => {
  const outsiders = ['browser_evaluate', 'browser_run_code', 'browser_network_requests', 'browser_network_request', 'browser_console_messages', 'browser_pdf_save',
    'browser_cookie_list', 'browser_storage_state', 'browser_drag', 'browser_resize', 'browser_install', 'browser_future', 'browser_evaluate_unsafe', ''];
  expect(everyOne(product(outsiders, ['https://ok.com/', 'about:blank', undefined], open, [{}, { url: 'https://ok.com/' }, { paths: [] }]), ([tool, page, sites, args]) => {
    expect(guard(sites)(tool, args, page, undefined)?.block, tool).toBeTruthy();
  })).toBe(outsiders.length * 27);
  everyOne(product(NOWHERE.filter((u) => u !== 'about:blank'), open), ([url, sites]) => {
    expect(guard(sites)('browser_navigate', { url }, 'https://ok.com/', undefined)?.block, String(url)).toBeTruthy();
  });
});

it('随便什么工具和参数，放行只可能是名单里的：要么碰一个网页，要么只是离开', async () => {
  const tabs = tabUrls('### Result\n- 0: (current) [a](https://ok.com/)\n- 1: [b](file:///etc/hosts)');
  let passed = 0;
  await forAll((d) => ({ tool: d.pick([...ALLOWED, 'browser_evaluate', 'browser_future']),
    page: d.pick(['https://ok.com/a', 'http://ok.com/', ...NOWHERE]),
    args: { ...(d.bool() && { action: d.pick(['list', 'close', 'new', 'select', 'move']) }), ...(d.bool() && { url: d.pick(['https://ok.com/', 'about:blank', 'file:///x']) }),
      ...(d.bool() && { index: d.int(0, 2) }), ...(d.bool() && { paths: d.pick([[], ['/a']]) }) } }), ({ tool, page, args }) => {
    const r = guard(rules([]))(tool, args, page, undefined, tabs);
    if (r?.block) return;
    passed++;
    expect(ALLOWED).toContain(tool);
    const leaving = tool === 'browser_close' || tool === 'browser_navigate_back' || tool === 'browser_file_upload' && !args.paths?.length
      || tool === 'browser_tabs' && (args.action === 'list' || args.action === 'close');
    if (leaving) return;
    if (r === null) { expect(args.url ?? 'about:blank').toBe('about:blank'); return; }
    expect(['ok.com']).toContain(r.key);
  }, { runs: 1500 });
  expect(passed).toBeGreaterThan(200);
});

it('名单外的工具连工具表里都没有', async () => {
  const b = await browserRig(rules([]));
  try {
    const names = b.hub.tools(toolEnv()).map((t) => t.name.replace('mcp__browser__', ''));
    expect(names.length).toBeGreaterThan(5);
    expect(names.filter((n) => !ALLOWED.includes(n))).toEqual([]);
  } finally { await b.hub.close(); }
});

it('选择框在任何情形下都能不带文件关掉：不出卡，浏览器收得到', async () => {
  const pages = [undefined, 'about:blank', 'data:text/html,x', 'https://ok.com/', 'https://blocked.com/', 'file:///x'];
  expect(everyOne(product(pages, [...open, rules([['ok.com', 'block']], 'ask')], [{}, { paths: [] }]), ([page, sites, args]) => {
    const r = guard(sites)('browser_file_upload', args, page, undefined);
    expect(r, `${page}`).toBeNull();
  })).toBe(48);
  // 整台走一遍：上传传到一半断了、页面读不出来、选择框没开，关框都得过得去。
  const b = await browserRig(rules([['blocked.com', 'block']], 'ask'), true);
  const run = async (name: string, args: object = {}) => ((await (b.hub.tools(toolEnv()).find((t) => t.name === `mcp__browser__${name}`) as never as
    { execute: (id: string, a: object) => Promise<{ content: { text: string }[] }> }).execute('1', args)).content[0]?.text ?? '');
  const flag = (name: string) => writeFileSync(join(b.dataDir, name), '');
  try {
    mkdirSync(b.dataDir, { recursive: true });
    const states: [string, () => Promise<unknown>][] = [
      ['刚开', async () => {}],
      ['在网页上', () => run('browser_navigate', { url: 'https://ok.com/' })],
      ['选择框挡着快照', async () => { flag('chooser-open'); await run('browser_snapshot'); }],
      ['传到一半断了', async () => { flag('upload-dies'); const p = join(b.dataDir, 'a.txt'); writeFileSync(p, 'x'); await run('browser_file_upload', { paths: [p] }); }],
      ['选择框没开', async () => { flag('no-chooser'); }],
      ['去了不许的网站', () => run('browser_navigate', { url: 'https://blocked.com/' })],
    ];
    for (const [name, reach] of states) {
      await reach();
      const asks = b.asks.length; const sent = b.calls().filter((c) => c.tool.startsWith('browser_file_upload')).length;
      await run('browser_file_upload');
      expect(b.asks.length, name).toBe(asks);
      expect(b.calls().filter((c) => c.tool.startsWith('browser_file_upload')).length, name).toBe(sent + 1);
    }
  } finally { await b.hub.close(); }
});
