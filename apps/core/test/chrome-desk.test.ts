import { afterEach, expect, it, vi } from 'vitest';
import { FakeChrome, startDesk } from './fakes/fake-chrome.ts';
import { present, waitFor } from './helpers.ts';

const cleanups: (() => unknown)[] = [];
afterEach(async () => { for (const c of cleanups.splice(0).reverse()) await c(); });

// 主人开着一页（正看着）。
async function setup() {
  const s = await startDesk(cleanups);
  const his = s.chrome.seed('https://his.com/', { title: '他的页' });
  // 连上时 core 问过一次正看着哪页；页是之后才放进假扩展的，补报一声。
  s.chrome.activate(his.id);
  await s.chrome.flush();
  return { ...s, his };
}
const idle = () => Promise.resolve();

it('Origin 不对、路径不对的连不进来；扩展连上、断开都叫一次 onChange', async () => {
  const s = await startDesk(cleanups, false);
  const onChange = vi.fn();
  s.desk.onChange(onChange);
  await expect(new FakeChrome().connect(s.url, 'https://evil.com')).rejects.toThrow();
  await expect(new FakeChrome().connect(s.url, 'chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa')).rejects.toThrow();
  await expect(new FakeChrome().connect(s.url.replace('/chrome', '/other'))).rejects.toThrow();
  expect(s.desk.connected).toBe(false);
  expect(onChange).not.toHaveBeenCalled();
  await expect(s.desk.tabs()).rejects.toThrow('没开着');

  await s.plug();
  expect(onChange).toHaveBeenCalledTimes(1);
  s.chrome.disconnect();
  await waitFor(() => !s.desk.connected);
  expect(onChange).toHaveBeenCalledTimes(2);
});

it('第二个 Chrome 资料也连着，还用第一个；第一个断了换它', async () => {
  const s = await setup();
  const second = new FakeChrome();
  cleanups.push(() => second.disconnect());
  await second.connect(s.url);
  await second.flush();
  expect(s.desk.connected).toBe(true);
  expect((await s.desk.tabs()).map((t) => t.id)).toEqual([s.his.id]);
  expect(second.calls).toEqual([]);
  const other = second.seed('https://other.com/');
  s.chrome.disconnect();
  await waitFor(() => second.calls.length > 0);
  expect((await s.desk.tabs()).map((t) => t.id)).toEqual([other.id]);
});

it('刚连上、开头那一问还没回就断开：不漏接，重连照常能用', async () => {
  const s = await startDesk(cleanups, false);
  const lost: unknown[] = [];
  const note = (e: unknown) => lost.push(e);
  process.on('unhandledRejection', note);
  cleanups.push(() => process.off('unhandledRejection', note));
  s.chrome.hold = (method) => (method === 'tabs.query' ? new Promise(() => {}) : undefined);
  await s.plug();
  await waitFor(() => s.chrome.of('tabs.query').length === 1);
  expect(s.chrome.of('tabs.query')).toEqual([[{ active: true }]]);
  s.chrome.disconnect();
  await waitFor(() => !s.desk.connected);
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(lost).toEqual([]);

  s.chrome.hold = undefined;
  await s.plug();
  const id = await s.desk.open('t1', '查一下');
  expect(s.chrome.attached).toEqual(new Set([id]));
});

it('一扇窗都没开：列出来是空的', async () => {
  const s = await startDesk(cleanups);
  await expect(s.desk.tabs()).resolves.toEqual([]);
});

it('列标签页：只列网页，最近看过的在前，带组名、正在看、你开的', async () => {
  const s = await setup();
  const old = s.chrome.seed('http://old.com/', { title: '旧页', lastAccessed: 1 });
  s.chrome.seed('chrome://extensions/', { lastAccessed: 999 });
  s.chrome.seed('chrome-extension://abc/x.html', { lastAccessed: 998 });
  s.chrome.group('比价', old);
  const mine = await s.desk.open('t1', '查一下');
  Object.assign(present(s.chrome.tabs.get(mine)), { url: 'https://mine.com/', title: '新页', lastAccessed: 500 });
  const list = await s.desk.tabs();
  expect(list).toEqual([
    { id: mine, title: '新页', url: 'https://mine.com/', group: '查一下', looking: false, mine: true },
    { id: s.his.id, title: '他的页', url: 'https://his.com/', looking: true, mine: false },
    { id: old.id, title: '旧页', url: 'http://old.com/', group: '比价', looking: false, mine: false },
  ]);
});

it('开页：在后台开、收进以这件事命名的组，同一轮第二页进同一个组；组被主人拆了就重建', async () => {
  const s = await setup();
  const a = await s.desk.open('t1', '🔎 比机票');
  expect(s.chrome.of('tabs.create')).toEqual([[{ url: 'about:blank', active: false }]]);
  expect(present(s.chrome.tabs.get(s.his.id)).active).toBe(true);
  expect(s.chrome.attached).toEqual(new Set([a]));
  const group = present(s.chrome.tabs.get(a)).groupId;
  expect(s.chrome.groups.get(group)).toMatchObject({ title: '🔎 比机票' });

  const b = await s.desk.open('t1', '🔎 比机票');
  expect(present(s.chrome.tabs.get(b)).groupId).toBe(group);
  expect(s.chrome.groups.size).toBe(1);
  expect(s.chrome.attached).toEqual(new Set([b]));

  s.chrome.dissolve(group);
  const c = await s.desk.open('t1', '🔎 比机票');
  const next = present(s.chrome.tabs.get(c)).groupId;
  expect(next).not.toBe(group);
  expect(s.chrome.groups.get(next)).toMatchObject({ title: '🔎 比机票' });
});

it('开页：一扇窗都没有时新开一扇窗', async () => {
  const s = await startDesk(cleanups);
  const id = await s.desk.open('t1', '查一下');
  expect(s.chrome.of('windows.create')).toEqual([[{ url: 'about:blank', focused: false }]]);
  expect(s.chrome.of('tabs.create')).toEqual([]);
  expect(s.chrome.groups.get(present(s.chrome.tabs.get(id)).groupId)).toMatchObject({ title: '查一下' });
});

it('接手：主人的页不进组；列过之后换了网址的、没列过的拒绝并说重新列', async () => {
  const s = await setup();
  const other = s.chrome.seed('https://a.com/');
  await expect(s.desk.use('t1', '看看', other.id)).rejects.toThrow('重新 tabs 列一遍');
  await s.desk.tabs();
  await s.desk.use('t1', '看看', s.his.id);
  expect(s.chrome.attached).toEqual(new Set([s.his.id]));
  expect(present(s.chrome.tabs.get(s.his.id)).groupId).toBe(-1);
  expect(s.chrome.of('tabs.group')).toEqual([]);

  other.url = 'https://elsewhere.com/';
  await expect(s.desk.use('t1', '看看', other.id)).rejects.toThrow('换了网址，重新 tabs 列一遍');
  expect(s.chrome.attached).toEqual(new Set([s.his.id]));
});

it('接手省内存收起来的页：先 reload 再接', async () => {
  const s = await setup();
  const asleep = s.chrome.seed('https://a.com/', { discarded: true });
  await s.desk.tabs();
  await s.desk.use('t1', '看看', asleep.id);
  const methods = s.chrome.calls.map((c) => c.method);
  expect(s.chrome.of('tabs.reload')).toEqual([[asleep.id]]);
  expect(methods.indexOf('tabs.reload')).toBeLessThan(methods.indexOf('debugger.attach'));
});

it('叫醒的页没有大小：借它那扇窗里正看着那页的宽高；平常的后台页不设', async () => {
  const s = await setup();
  s.chrome.seed('https://other-window.com/', { windowId: 2, width: 800, height: 600 });
  Object.assign(s.his, { width: 1440, height: 900 });
  const asleep = s.chrome.seed('https://a.com/', { windowId: s.his.windowId, discarded: true });
  const back = s.chrome.seed('https://b.com/', { windowId: s.his.windowId });
  await s.desk.tabs();
  const overrides = () => s.chrome.of('debugger.sendCommand').filter(([, method]) => method === 'Emulation.setDeviceMetricsOverride');
  await s.desk.use('t1', '看看', back.id);
  expect(overrides()).toEqual([]);
  await s.desk.use('t1', '看看', asleep.id);
  expect(overrides()).toEqual([[{ tabId: asleep.id }, 'Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 0, mobile: false }]]);
});

it('操作中点开的新页：收进组、报出来、主人原来那页切回最前', async () => {
  const s = await setup();
  const page = await s.desk.open('t1', '查一下');
  let popup = 0;
  const { popped } = await s.desk.act('t1', async () => {
    popup = s.chrome.popup(page, 'https://new.com/').id;
    await s.chrome.flush();
  });
  expect(popped).toEqual([popup]);
  await waitFor(() => present(s.chrome.tabs.get(s.his.id)).active);
  await waitFor(() => present(s.chrome.tabs.get(popup)).groupId === present(s.chrome.tabs.get(page)).groupId);
  // 它算元开的：收尾时一起关。
  await s.desk.end('t1');
  expect([...s.chrome.tabs.keys()]).toEqual([s.his.id]);
});

it('操作中主人自己开的新页：不收、不切、不关', async () => {
  const s = await setup();
  await s.desk.open('t1', '查一下');
  let own = 0;
  const { popped } = await s.desk.act('t1', async () => {
    own = s.chrome.spawn('https://mine.com/').id;
    await s.chrome.flush();
  });
  expect(popped).toEqual([]);
  await s.desk.end('t1');
  expect(s.chrome.tabs.get(own)).toMatchObject({ groupId: -1, active: true });
  expect(s.chrome.of('tabs.update')).toEqual([]);
});

it('收尾：只关自己开的、没点名留的；主人的页放开不关', async () => {
  const s = await setup();
  const gone = await s.desk.open('t1', '查一下');
  const kept = await s.desk.open('t1', '查一下');
  await s.desk.tabs();
  await s.desk.use('t1', '查一下', s.his.id);
  expect(s.desk.keep('t1', [s.his.id])).toEqual([]);
  expect(s.desk.keep('t1', [kept])).toEqual([kept]);
  await s.desk.end('t1');
  expect([...s.chrome.tabs.keys()].sort()).toEqual([s.his.id, kept].sort());
  expect(s.chrome.of('tabs.remove')).toEqual([[[gone]]]);
  expect(s.chrome.attached.size).toBe(0);
});

it('另一轮来用：拒绝并说正在做哪件事；那一轮收尾后就能用', async () => {
  const s = await setup();
  await s.desk.tabs();
  await s.desk.open('t1', '比机票');
  await expect(s.desk.open('t2', '别的事')).rejects.toThrow('比机票');
  await expect(s.desk.use('t2', '别的事', s.his.id)).rejects.toThrow('比机票');
  await expect(s.desk.act('t2', idle)).rejects.toThrow('还没接着哪一页');
  expect(s.desk.keep('t2', [s.his.id])).toEqual([]);
  // 别的轮收尾不动它。
  await s.desk.end('t2');
  await expect(s.desk.open('t2', '别的事')).rejects.toThrow('比机票');
  await s.desk.end('t1');
  await s.desk.open('t2', '别的事');
});

it('主人在调试提示上点取消：这一轮不能再动，下一轮正常', async () => {
  const s = await setup();
  const page = await s.desk.open('t1', '查一下');
  s.chrome.emit('debugger.onDetach', { tabId: page }, 'canceled_by_user');
  await s.chrome.flush();
  await expect(s.desk.act('t1', idle)).rejects.toThrow('主人在 Chrome 里叫停了');
  await expect(s.desk.open('t1', '查一下')).rejects.toThrow('主人在 Chrome 里叫停了');
  await s.desk.tabs();
  await expect(s.desk.use('t1', '查一下', s.his.id)).rejects.toThrow('主人在 Chrome 里叫停了');
  await s.desk.end('t1');
  await s.desk.open('t2', '再查');
  await expect(s.desk.act('t2', idle)).resolves.toMatchObject({ popped: [] });
});
