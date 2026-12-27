import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { TaskView, WorkerEvent } from '@yuan/shared';

vi.mock('react', async (original) => {
  const actual = await original<typeof import('react')>();
  const { fakeHooks } = await import('./intro-hooks.ts');
  return { ...actual, ...fakeHooks(actual) };
});
import { renderToStaticMarkup } from 'react-dom/server';
import type { ReactNode } from 'react';
import { App, Board } from '../src/App.tsx';
import { Cmd } from '../src/channel-detail.tsx';
import { YuanAvatar } from '../src/yuan-avatar.tsx';
import { FakeSource, mountBoard, source, stubBoard } from './board-harness.ts';
import { mount as render, nodes } from './intro-harness.ts';

const workerEvent = (id: number): WorkerEvent => ({ id, assignment_id: 'a', kind: 'tool_call', payload: 'opaque', at: '' });
const task = (rev: number): TaskView => ({ id: 't', report_mode: 'phase', rev, assignment_ids: ['a'], title: 't', worker: 'fake', branch: null, baseline: null, status: 'running', ticket_status: 'running', outcome: null, accepted_at: null, branch_discarded_at: null, steers: [], delegations: [], wording: { recorded: '', delivered: null, confirmed: null }, events: [] });
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
// 假 core 没写到的接口一律 404，看板各处当「读不到」处理。
const missing = () => json({}, 404);
const http = vi.fn<typeof fetch>();
let cleanup: (() => void) | undefined;
beforeEach(() => {
  vi.useFakeTimers(); FakeSource.instances = []; http.mockReset(); onUnpaired.mockReset();
  vi.stubGlobal('fetch', http);
  http.mockImplementation(async (url) => String(url) === '/api/tasks' ? json({ tasks: [task(1)], plans: [], worker_event_cursor: 10 }) : missing());
});
afterEach(() => { cleanup?.(); cleanup = undefined; vi.unstubAllGlobals(); vi.useRealTimers(); });
// 门口用到的浏览器对象：地址、历史、<html> 上的属性、窗口和文档的监听。
function stubPage(hash = '') {
  const listeners: Record<string, (() => void)[]> = {};
  const on = (type: string, fn: () => void) => { (listeners[type] ??= []).push(fn); };
  const off = (type: string, fn: () => void) => { listeners[type] = (listeners[type] ?? []).filter(f => f !== fn); };
  const attrs = new Set<string>(); const changes: boolean[] = [];
  const location = { hash, pathname: '/', search: '' };
  vi.stubGlobal('location', location);
  vi.stubGlobal('history', { replaceState: vi.fn((_s: unknown, _t: string, url: string) => { location.hash = url.includes('#') ? url.slice(url.indexOf('#')) : ''; }) });
  vi.stubGlobal('window', { addEventListener: on, removeEventListener: off });
  vi.stubGlobal('document', {
    visibilityState: 'visible', addEventListener: on, removeEventListener: off,
    documentElement: {
      setAttribute: (name: string) => { attrs.add(name); changes.push(true); },
      removeAttribute: (name: string) => { if (attrs.delete(name)) changes.push(false); },
    },
  });
  return { location, locked: () => attrs.has('data-locked'), changes, fire: (type: string) => { for (const fn of listeners[type] ?? []) fn(); }, listeners };
}
let gate: { readonly tree: ReactNode; unmount: () => void };
const mountApp = () => { gate = render(App as never, {} as never, { opaque: [Board, Cmd, YuanAvatar] }); cleanup = gate.unmount; };
// 进门就挂看板；进不了门画的是门口。
const inside = () => nodes(gate.tree).some(e => e.type === Board);
const gateHtml = () => renderToStaticMarkup(gate.tree as ReactNode);
const OPEN = "node ~/Desktop/yuan/apps/core/bin/yuan.mjs --data-dir '/tmp/a b' open";
const onUnpaired = vi.fn();
let board: ReturnType<typeof mountBoard>;
const mount = () => { stubBoard(); board = mountBoard({ onUnpaired }); cleanup = board.unmount; };
const open = async () => { source().onopen?.(); await vi.waitFor(() => expect(http).toHaveBeenCalledWith('/api/tasks', expect.anything())); await vi.advanceTimersByTimeAsync(0); };
// 右栏拿到的就是主人在任务页上看到的那份。
const tasks = () => board.workspace().lists.tasks;
const incomplete = () => board.workspace().incomplete;

it('快照不覆盖 SSE 新 rev；每种监听事件都记录 SSE id，手动重建携带最后 id', async () => {
  let resolveSnapshot: (response: Response) => void = () => {};
  // chat.done 之后按手上最后一段往下读：假 core 的消息接口要像样地回一份列表。
  http.mockImplementation(async (url) => String(url) === '/api/tasks' ? new Promise<Response>((resolve) => { resolveSnapshot = resolve; }) : json(String(url) === '/api/messages' ? { messages: [], notes: {}, pending: [], status: 'idle' } : {}, String(url) === '/api/messages' ? 200 : 404));
  mount(); source().onopen?.(); source().send('task.updated', task(5), 'boot:1');
  resolveSnapshot(json({ tasks: [task(1)], plans: [], worker_event_cursor: 10 })); await vi.advanceTimersByTimeAsync(0);
  expect(tasks()).toEqual([task(5)]);
  const events = [
    ['worker.event', workerEvent(11)], ['chat.delta', {}], ['chat.done', {}], ['task.updated', task(6)],
  ] as const;
  for (const [index, [type, data]] of events.entries()) {
    const id = `boot:${index + 2}`; source().send(type, data, id); source().close(); source().onerror?.();
    await vi.advanceTimersByTimeAsync(2000); expect(source().url).toBe(`/api/stream?last_event_id=${encodeURIComponent(id)}`);
  }
});
it('只由 REST 推 confirmed；失败页重试，SSE 不跳过空洞，成功去掉 incomplete', async () => {
  let attempts = 0;
  http.mockImplementation(async (url) => {
    if (String(url) === '/api/tasks') return json({ tasks: [task(1)], plans: [], worker_event_cursor: 1000 });
    if (String(url) === '/api/worker-events?after=1000') return json({ events: [workerEvent(1001), workerEvent(1002)], next_after: 1002 });
    if (String(url) === '/api/worker-events?after=1002') return ++attempts === 1 ? json({}, 503) : json({ events: [workerEvent(1003)], next_after: null });
    return missing();
  });
  mount(); await open(); source().send('worker.event', workerEvent(9000), 'boot:9');
  await open(); expect(incomplete()).toBe(true);
  await vi.advanceTimersByTimeAsync(2000); expect(incomplete()).toBe(false); expect(attempts).toBe(2);
  expect(board.workspace().eventsOf(task(1))).toEqual([workerEvent(1001), workerEvent(1002), workerEvent(1003), workerEvent(9000)]);
  expect(http.mock.calls.some(([url]) => String(url).includes('after=9000'))).toBe(false);
});
it('初始快照网络失败会重试，卸载清掉重连和对账 timer', async () => {
  http.mockImplementation(async (url) => { if (String(url) === '/api/tasks') throw new Error('offline'); return missing(); });
  mount(); await open(); expect(incomplete()).toBe(true);
  const count = http.mock.calls.length; await vi.advanceTimersByTimeAsync(2000); expect(http.mock.calls.length).toBeGreaterThan(count);
  source().close(); source().onerror?.(); cleanup?.(); cleanup = undefined;
  expect(vi.getTimerCount()).toBe(0); const calls = http.mock.calls.length;
  await vi.advanceTimersByTimeAsync(4000); expect(http.mock.calls).toHaveLength(calls); expect(FakeSource.instances).toHaveLength(1);
});
it('外壳：没会话也没码，不挂看板、不建 SSE，门口只有 core 给的那条命令，没有输入框', async () => {
  const page = stubPage();
  http.mockImplementation(async (url) => String(url) === '/api/session' ? json({ error: '需要看板配对' }, 401) : String(url) === '/api/pair' ? json({ open: OPEN }) : json({ tasks: [task(1)], worker_event_cursor: 1 }));
  mountApp();
  await vi.advanceTimersByTimeAsync(5000);
  expect(inside()).toBe(false);
  expect(http.mock.calls.map(([url, init]) => `${init?.method ?? 'GET'} ${String(url)}`)).toEqual(['GET /api/session', 'GET /api/pair']);
  expect(FakeSource.instances).toHaveLength(0);
  expect(page.locked()).toBe(true);
  const html = gateHtml();
  expect(html).toContain(`<code>${OPEN.replace(/'/g, '&#x27;')}</code>`);
  expect(html.match(/<button/g)).toHaveLength(1);
  expect(html).not.toContain('<input');
});
it('外壳：旧 core 的 /api/pair 回 401，门口只有图标，没有空命令条', async () => {
  const page = stubPage();
  http.mockImplementation(async () => json({ error: '需要看板配对' }, 401));
  mountApp();
  await vi.advanceTimersByTimeAsync(0);
  expect(inside()).toBe(false); expect(page.locked()).toBe(true);
  const html = gateHtml();
  expect(html).toContain('yuan-av yuan-av-xl');
  expect(html).not.toContain('<button');
});
it('外壳：地址带 #pair= 就拿码换会话，问到答案先抹掉码，进门后去掉 data-locked', async () => {
  const page = stubPage('#pair=ABCDE-FGHJK');
  http.mockImplementation(async (url, init) => String(url) === '/api/session' ? json({}, 401) : String(url) === '/api/pair' && init?.method === 'POST' ? json({ paired: true, session_id: 's' }) : json({}));
  mountApp();
  await vi.advanceTimersByTimeAsync(0);
  expect(http.mock.calls[1]).toEqual(['/api/pair', expect.objectContaining({ method: 'POST', body: JSON.stringify({ code: 'ABCDE-FGHJK' }) })]);
  expect(page.location.hash).toBe('');
  expect(history.replaceState).toHaveBeenCalledWith(null, '', '/');
  expect(inside()).toBe(true);
  expect(page.locked()).toBe(false); expect(page.changes.at(-1)).toBe(false);
});
it('外壳：已有会话时带来的码也抹掉，不再拿去换', async () => {
  const page = stubPage('#pair=ABCDE-FGHJK');
  http.mockImplementation(async () => json({ paired: true, session_id: 's' }));
  mountApp();
  await vi.advanceTimersByTimeAsync(0);
  expect(http.mock.calls.map(([url]) => String(url))).toEqual(['/api/session']);
  expect(page.location.hash).toBe(''); expect(inside()).toBe(true);
});
it('外壳：码换不到会话就锁在门外；回到窗口、换了地址再试，换到了 data-locked 就消失', async () => {
  const page = stubPage('#pair=OLD');
  let good = '';
  http.mockImplementation(async (url, init) => {
    if (String(url) === '/api/session') return json({}, 401);
    if (init?.method === 'POST') return json({}, JSON.parse(String(init.body)).code === good ? 200 : 401);
    return json({ open: OPEN });
  });
  mountApp(); await vi.advanceTimersByTimeAsync(0);
  expect(inside()).toBe(false); expect(page.locked()).toBe(true);
  page.fire('focus'); await vi.advanceTimersByTimeAsync(0);
  expect(page.locked()).toBe(true); expect(page.changes).toEqual([true, true]);
  good = 'NEW'; page.location.hash = '#pair=NEW'; page.fire('hashchange'); await vi.advanceTimersByTimeAsync(0);
  expect(inside()).toBe(true); expect(page.locked()).toBe(false); expect(page.location.hash).toBe('');
});
it('外壳：门口没有定时器；隐藏时不问，切回可见才问', async () => {
  const page = stubPage();
  http.mockImplementation(async (url) => String(url) === '/api/session' ? json({}, 401) : json({ open: OPEN }));
  mountApp(); await vi.advanceTimersByTimeAsync(0);
  expect(vi.getTimerCount()).toBe(0); const calls = http.mock.calls.length;
  (document as { visibilityState: string }).visibilityState = 'hidden'; page.fire('visibilitychange'); await vi.advanceTimersByTimeAsync(0);
  expect(http.mock.calls).toHaveLength(calls);
  (document as { visibilityState: string }).visibilityState = 'visible'; page.fire('visibilitychange'); await vi.advanceTimersByTimeAsync(0);
  expect(http.mock.calls.length).toBeGreaterThan(calls);
  cleanup?.(); cleanup = undefined; expect(Object.values(page.listeners).flat()).toHaveLength(0);
});
it('外壳：连不上不当成未配对，也不当成已配对，重试到有答案；码留着等答案', async () => {
  const page = stubPage('#pair=KEEP');
  let up = false;
  http.mockImplementation(async () => { if (!up) throw new Error('offline'); return json({ paired: true, session_id: 's' }); });
  mountApp();
  await vi.advanceTimersByTimeAsync(0);
  // 没有答案：不挂看板、不给桌面端锁上或放行的信号，门口说一句连不上。
  expect(inside()).toBe(false); expect(page.changes).toEqual([]); expect(gateHtml()).toContain('无法连接到元'); expect(page.location.hash).toBe('#pair=KEEP');
  up = true; await vi.advanceTimersByTimeAsync(2000);
  expect(inside()).toBe(true); expect(gateHtml()).not.toContain('无法连接到元'); expect(page.location.hash).toBe('');
});
it('外壳：5xx 也不当成未配对', async () => {
  stubPage();
  http.mockImplementation(async () => json({}, 503));
  mountApp();
  await vi.advanceTimersByTimeAsync(0);
  expect(inside()).toBe(false); expect(gateHtml()).toContain('无法连接到元');
});
it('看板：任一读接口 401 就回配对页', async () => {
  http.mockImplementation(async (url) => String(url) === '/api/tasks' ? json({ error: '需要看板配对' }, 401) : missing());
  mount(); await open();
  expect(onUnpaired).toHaveBeenCalled();
});
it('看板：SSE 被关后 /api/session 401 就回配对页；非 401 只重连', async () => {
  let status = 503;
  http.mockImplementation(async (url) => String(url) === '/api/session' ? json({}, status) : String(url) === '/api/tasks' ? json({ tasks: [task(1)], plans: [], worker_event_cursor: 10 }) : missing());
  mount(); await open();
  source().close(); source().onerror?.(); await vi.advanceTimersByTimeAsync(0);
  expect(onUnpaired).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(2000); await open();
  status = 401; source().close(); source().onerror?.(); await vi.advanceTimersByTimeAsync(0);
  expect(onUnpaired).toHaveBeenCalled();
});
it('每次onopen补齐inbox/threads；晚到的旧快照不能覆盖新快照', async () => {
  const pending: ((r: Response) => void)[] = [];
  http.mockImplementation(async url => {
    if (String(url) === '/api/threads') return new Promise<Response>(resolve => pending.push(resolve));
    if (String(url) === '/api/inbox') return json({ items: [{ id: 'card', kind: 'alert', ref_id: 'x', status: 'open', body: {} }] });
    if (String(url) === '/api/tasks') return json({ tasks: [], plans: [], worker_event_cursor: 0 });
    return missing();
  });
  mount(); await open(); await open();
  expect(pending).toHaveLength(2);
  expect(http.mock.calls.filter(([url]) => url === '/api/inbox')).toHaveLength(2);
  pending[1]?.(json({ threads: [{ id: 'new' }] })); await vi.advanceTimersByTimeAsync(0);
  pending[0]?.(json({ threads: [{ id: 'old' }] })); await vi.advanceTimersByTimeAsync(0);
  expect(board.sidebar().threads).toEqual([{ id: 'new' }]);
  expect(board.workspace().lists.inbox).toMatchObject([{ id: 'card' }]);
});
