import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LEDGER_ONLY_EVENT_KINDS } from '@yuan/shared';
import type { CoreEvent, TasksResponse, WorkerEvent, WorkerEventsResponse } from '@yuan/shared';
import { Ledger } from '../src/ledger/db.ts';
import { Tickets } from '../src/ledger/tickets.ts';
import { WorkerRunner } from '../src/workers/runner.ts';
import { loadWorkers } from '../src/workers/registry.ts';
import { createHttpApp, StreamHub } from '../src/http/server.ts';
import { MemoryWriter } from '../src/memory/writer.ts';
import { Yuan } from '../src/agent/yuan.ts';
import { createCore } from '../src/start.ts';
import { boardClient, present, testConfig } from './helpers.ts';

let dir: string;
let ledger: Ledger;
let tickets: Tickets;
let runner: WorkerRunner;
let router: Yuan;
let hub: StreamHub;
let app: ReturnType<typeof createHttpApp>;
let emitted: CoreEvent[];
const port = 7788;
let client: Awaited<ReturnType<typeof boardClient>>;
const request = (path: string, headers: Record<string, string> = {}) => headers.Host ? app.request(`http://yuan.localhost:${port}${path}`, { headers }) : client(path, { headers });
function assignment(op: string) {
  const ticket = tickets.dispatch(op, { title: op, goal: op, repo: dir, worker: 'claude-code', threadId: 'thread', nodeId: 'mac' });
  return { ticket, id: present(tickets.latest(ticket.id)).id };
}
const pushed = () => emitted.flatMap((e) => e.type === 'worker.event' ? [e.data] : []);
// 聚焦 runner 原有的唯一事件入口，避免启动外部工人和无关的 worktree/完成核验。
const event = (id: string, kind = 'message_chunk', payload: unknown = {}) => runner['event'](id, kind, payload);
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'yuan-m3-events-'));
  const config = testConfig(dir, 'http://127.0.0.1:1'); config.models.router = null;
  ledger = new Ledger(dir); tickets = new Tickets(ledger); emitted = []; hub = new StreamHub();
  runner = new WorkerRunner({ ledger, dataDir: dir, workers: loadWorkers(join(dir, 'config/workers.yaml')), env: {}, adapter: { start: async () => { throw new Error('不启动外部工人'); } }, emit: (e) => { emitted.push(e); hub.publish(e); }, wakeRouter: () => {}, wakeEffects: () => {} });
  const writer = new MemoryWriter({ dataDir: dir, deviceId: 'mac', timezone: 'UTC' });
  router = new Yuan({ dataDir: dir, config, ledger, writer, env: {}, emit: () => {} });
  app = createHttpApp({ dataDir: dir, config, ledger, writer, yuan: router, hub, port: () => port });
  client = await boardClient(dir, port, (url, init) => app.request(url, init));
});
afterEach(async () => { await runner.close(); hub.close(); await router.close(); if (ledger.db.open) ledger.close(); vi.useRealTimers(); vi.restoreAllMocks(); rmSync(dir, { recursive: true, force: true }); });

describe('runner 进展节流', () => {
  it('50 条都落盘，只推首条和窗口末最新条，压住的事件不算 view 或推 task.updated', () => {
    vi.useFakeTimers(); const a = assignment('a'); const view = vi.spyOn(runner.tickets, 'view');
    for (let i = 0; i < 50; i++) event(a.id, 'message_chunk', { text: String(i) });
    expect(ledger.db.prepare('SELECT COUNT(*) AS n FROM worker_events').get()).toEqual({ n: 50 });
    expect(pushed().map((e) => e.id)).toEqual([1]); expect(view).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(999); expect(pushed()).toHaveLength(1);
    vi.advanceTimersByTime(1); expect(pushed().map((e) => e.id)).toEqual([1, 50]);
    expect(view).toHaveBeenCalledTimes(2); expect(emitted.filter((e) => e.type === 'task.updated')).toHaveLength(2);
    event(a.id); vi.advanceTimersByTime(999); expect(pushed()).toHaveLength(2);
    vi.advanceTimersByTime(1); expect(pushed().at(-1)?.id).toBe(51);
  });
  it('关键及未知事件立即穿透，待推进展留到窗口末，不提前', () => {
    vi.useFakeTimers(); const a = assignment('a'); event(a.id); event(a.id); event(a.id, 'tool_call');
    expect(pushed().map((e) => [e.id, e.kind])).toEqual([[1, 'message_chunk'], [3, 'tool_call']]);
    event(a.id, 'thought'); event(a.id, 'future_kind'); expect(pushed().at(-1)?.kind).toBe('future_kind');
    vi.advanceTimersByTime(999); expect(pushed().map((e) => e.id)).toEqual([1, 3, 5]);
    vi.advanceTimersByTime(1); expect(pushed().map((e) => e.id)).toEqual([1, 3, 5, 4]);
    expect(new Set(pushed().map((e) => e.id)).size).toBe(pushed().length);
  });
  it('工具调用和进展交替时，进展仍是每秒最多 1 条', () => {
    vi.useFakeTimers(); const a = assignment('a');
    for (let i = 0; i < 300; i++) { event(a.id); event(a.id, 'tool_call'); vi.advanceTimersByTime(20); }
    vi.advanceTimersByTime(1000);
    expect(pushed().filter((e) => e.kind === 'tool_call')).toHaveLength(300);
    expect(pushed().filter((e) => e.kind === 'message_chunk').length).toBeLessThanOrEqual(8);
  });
  it('两个 assignment 窗口独立', () => {
    vi.useFakeTimers(); const a = assignment('a'); const b = assignment('b'); event(a.id); event(a.id);
    vi.advanceTimersByTime(500); event(b.id); event(b.id);
    expect(pushed().map((e) => e.id)).toEqual([1, 3]);
    vi.advanceTimersByTime(500); expect(pushed().map((e) => e.id)).toEqual([1, 3, 2]);
    vi.advanceTimersByTime(500); expect(pushed().map((e) => e.id)).toEqual([1, 3, 2, 4]);
  });
  it('close 清理定时器，ledger 关闭后不会再访问', async () => {
    vi.useFakeTimers(); const a = assignment('a'); event(a.id); event(a.id);
    await runner.close(); const count = emitted.length; ledger.close();
    expect(() => vi.advanceTimersByTime(5000)).not.toThrow(); expect(emitted).toHaveLength(count); expect(vi.getTimerCount()).toBe(0);
  });
});

it('eventsAfter 关键全有、每 assignment 最新进展；limit=2 稳定翻页、不漏不重', () => {
  const a = assignment('a'); const b = assignment('b');
  const saved = [tickets.event(a.id, 'message_chunk', {}), tickets.event(a.id, 'tool_call', {}), tickets.event(b.id, 'plan', {}), tickets.event(a.id, 'thought', {}), tickets.event(b.id, 'future_kind', {}), tickets.event(b.id, 'tool_result', {}), tickets.event(a.id, 'stop', {})];
  const expected = saved.filter((e) => [2, 4, 5, 6, 7].includes(e.id));
  expect(tickets.workerEventCursor()).toBe(7); expect(tickets.eventsAfter(0, 500)).toEqual({ events: expected, next_after: null });
  const all: WorkerEvent[] = []; let after = 0; let next: number | null;
  do { const page = tickets.eventsAfter(after, 2); all.push(...page.events); next = page.next_after; after = next ?? after; } while (next !== null);
  expect(all).toEqual(expected); expect(tickets.eventsAfter(7, 2)).toEqual({ events: [], next_after: null });
});
it('rev 只在看得见的内容变了时变大：同一毫秒里变两次也严格递增', () => {
  vi.useFakeTimers(); const a = assignment('a'); const rev = () => present(tickets.view(a.ticket.id)).rev;
  const first = rev(); expect(rev()).toBe(first); expect(present(tickets.list()[0]).rev).toBe(first);
  // 合并进同一条记录的回复碎片：视图字面没变，过程多了一截。
  tickets.event(a.id, 'message_chunk', {}); const second = rev(); expect(second).toBeGreaterThan(first);
  tickets.event(a.id, 'message_chunk', {}); const third = rev(); expect(third).toBeGreaterThan(second);
  expect(rev()).toBe(third); expect(present(new Tickets(ledger).view(a.ticket.id)).rev).toBe(third);
});
it('REST 参数校验、cursor 和 Host 中间件', async () => {
  const a = assignment('a'); tickets.event(a.id, 'stop', {});
  for (const query of ['', '?after=-1', '?after=1.5', '?after=NaN', '?after=9007199254740992', '?after=0&limit=0', '?after=0&limit=501', '?after=0&limit=1.1', '?after=0&limit=', '?after=']) expect((await request(`/api/worker-events${query}`)).status, query).toBe(400);
  const response = await request('/api/worker-events?after=0'); expect(response.status).toBe(200);
  expect(await response.json()).toEqual(tickets.eventsAfter(0, 200));
  const tasks = await (await request('/api/tasks')).json() as TasksResponse; expect(tasks.worker_event_cursor).toBe(1); expect(tasks.tasks).toHaveLength(1);
  expect((await request('/api/worker-events?after=0', { Host: 'evil.example' })).status).toBe(403);
});
async function replayIds(path: string, headers: Record<string, string>, count: number): Promise<string[]> {
  const response = await request(path, headers); const reader = present(response.body).getReader(); let raw = '';
  const timeout = setTimeout(() => { void reader.cancel(); }, 2000);
  try {
    do { const chunk = await reader.read(); if (chunk.done) throw new Error('SSE 提前结束'); raw += new TextDecoder().decode(chunk.value); } while (!raw.includes(': connected') || [...raw.matchAll(/^id: (.+)$/gm)].length < count);
    return [...raw.matchAll(/^id: (.+)$/gm)].map((m) => present(m[1]));
  } finally { clearTimeout(timeout); await reader.cancel(); }
}
it('SSE query 能补发，Last-Event-ID 头优先，旧启动游标仍不补发', async () => {
  const first = hub.publish({ type: 'chat.delta', data: { turn_id: 't', offset: 0, text: 'a' } });
  const second = hub.publish({ type: 'chat.delta', data: { turn_id: 't', offset: 1, text: 'b' } });
  const third = hub.publish({ type: 'chat.done', data: { turn_id: 't', event_id: null, ok: true, text: 'ab' } });
  expect(await replayIds(`/api/stream?last_event_id=${first.id}`, {}, 2)).toEqual([second.id, third.id]);
  expect(await replayIds(`/api/stream?last_event_id=${first.id}`, { 'Last-Event-ID': second.id }, 1)).toEqual([third.id]);
  expect(await replayIds(`/api/stream?last_event_id=${first.id}`, { 'Last-Event-ID': 'old-boot:1' }, 0)).toEqual([]);
});
it('1100 条溢出 SSE 环形缓冲后，REST 旧游标仍取回所有关键事件', { timeout: 30_000 }, async () => {
  const a = assignment('a'); const first = hub.publish({ type: 'worker.event', data: tickets.event(a.id, 'tool_call', {}) });
  for (let i = 0; i < 1100; i++) event(a.id, 'tool_call', { i });
  expect(hub.replay(first.id)).toHaveLength(1000);
  expect(await replayIds(`/api/stream?last_event_id=${first.id}`, {}, 1000)).toHaveLength(1000);
  const all: WorkerEvent[] = []; let after = 1; let next: number | null;
  do { const page = await (await request(`/api/worker-events?after=${after}&limit=2`)).json() as WorkerEventsResponse; all.push(...page.events); next = page.next_after; after = next ?? after; } while (next !== null);
  expect(all.map((e) => e.id)).toEqual(Array.from({ length: 1100 }, (_, i) => i + 2));
});
it('core 同目录跨重启：SSE 不补旧启动游标，REST 补断线期间落盘事件', async () => {
  const a = assignment('a'); const cursor = hub.publish({ type: 'worker.event', data: tickets.event(a.id, 'tool_call', {}) }).id;
  await runner.close(); hub.close(); await router.close(); ledger.close();
  let core: Awaited<ReturnType<typeof createCore>> | undefined;
  try {
    core = await createCore({ dataDir: dir, env: {}, port: 0, output: () => {} }); await core.close(); core = undefined;
    ledger = new Ledger(dir); tickets = new Tickets(ledger); const missed = tickets.event(a.id, 'permission_denied', {}); ledger.close();
    core = await createCore({ dataDir: dir, env: {}, port: 0, output: () => {} }); const restarted = await boardClient(dir, core.port);
    const abort = new AbortController();
    try { const response = await restarted(`/api/stream?last_event_id=${cursor}`, { signal: abort.signal }); const reader = present(response.body).getReader(); const raw = new TextDecoder().decode((await reader.read()).value); expect(raw).toContain(': connected'); expect(raw).not.toContain('event:'); await reader.cancel(); } finally { abort.abort(); }
    const page = await (await restarted(`/api/worker-events?after=1`)).json() as WorkerEventsResponse;
    expect(page.events).toContainEqual(missed); expect(page.next_after).toBeNull();
  } finally { await core?.close(); }
});

it('第 57 条只落盘的事件，不发布、不占窗口，只有重试和核实会刷新任务状态；current_mode_update 仍为关键事件', () => {
  vi.useFakeTimers(); const a = assignment('ledger-only'); const next = LEDGER_ONLY_EVENT_KINDS.length + 1;
  for (const kind of LEDGER_ONLY_EVENT_KINDS) event(a.id, kind);
  expect(emitted.map(e => e.type)).toEqual(['task.updated', 'task.updated']); expect(vi.getTimerCount()).toBe(0);
  event(a.id, 'message_chunk'); expect(pushed().map((e) => e.id)).toEqual([next]);
  event(a.id, 'current_mode_update'); expect(pushed().map((e) => e.id)).toEqual([next, next + 1]);
  vi.advanceTimersByTime(1000); expect(pushed()).toHaveLength(2);
  expect(ledger.db.prepare('SELECT kind FROM worker_events ORDER BY id').all()).toEqual([...LEDGER_ONLY_EVENT_KINDS, 'message_chunk', 'current_mode_update'].map((kind) => ({ kind })));
  expect(tickets.workerEventCursor()).toBe(next + 1);
  expect(tickets.eventsAfter(0, 10).events.map((e) => e.id)).toEqual([next, next + 1]);
});
it('第 57 条夹杂只落盘事件时，过滤后的分页不丢关键事件或最新进展', () => {
  const a = assignment('mixed'); const expected: WorkerEvent[] = [];
  for (const kind of LEDGER_ONLY_EVENT_KINDS) {
    tickets.event(a.id, kind, {}); expected.push(tickets.event(a.id, 'tool_call', {}));
  }
  expected.push(tickets.event(a.id, 'message_chunk', {}));
  expected.push(tickets.event(a.id, 'current_mode_update', {}));
  tickets.event(a.id, 'usage_update', {});
  const all: WorkerEvent[] = []; let after = 0;
  for (;;) {
    const page = tickets.eventsAfter(after, 2); all.push(...page.events);
    if (page.next_after === null) break;
    expect(page.next_after).toBe(page.events.at(-1)?.id); after = page.next_after;
  }
  expect(all).toEqual(expected); const total = LEDGER_ONLY_EVENT_KINDS.length * 2 + 3; expect(tickets.workerEventCursor()).toBe(total);
  expect(ledger.db.prepare('SELECT COUNT(*) AS n FROM worker_events').get()).toEqual({ n: total });
});

describe('用到前几单的票', () => {
  it('这一单更新时，它用到的前几单（连带更上面的）也推 task.updated', () => {
    const a = tickets.dispatch('a', { title: 'A', goal: 'g', taskDir: join(dir, 'a'), worker: 'claude-code', threadId: 'thread', nodeId: 'mac' });
    const input = (t: { id: string; title: string }) => ({ ticket_id: t.id, title: t.title, dir: join(dir, t.id) });
    const b = tickets.dispatch('b', { title: 'B', goal: 'g', taskDir: join(dir, 'b'), inputs: [input(a)], worker: 'claude-code', threadId: 'thread', nodeId: 'mac' });
    const c = tickets.dispatch('c', { title: 'C', goal: 'g', taskDir: join(dir, 'c'), inputs: [input(b)], worker: 'claude-code', threadId: 'thread', nodeId: 'mac' });
    emitted.length = 0; runner.update(c.id);
    expect(emitted.flatMap((e) => e.type === 'task.updated' ? [e.data.id] : [])).toEqual([c.id, b.id, a.id]);
    emitted.length = 0; runner.update(a.id);
    expect(emitted.flatMap((e) => e.type === 'task.updated' ? [e.data.id] : [])).toEqual([a.id]);
  });
});

it('进度：取最后一份 plan 清单数完成项；没清单、没 plan 事件、已结束都没有 progress', () => {
  const { ticket, id: aid } = assignment('progress'); const f = { tickets, ticket }; const a = { id: aid };
  const plan = (statuses: string[]) => f.tickets.event(a.id, 'plan', { sessionUpdate: 'plan', entries: statuses.map((status, n) => ({ content: `步${n}`, priority: 'medium', status })) });
  expect(f.tickets.view(f.ticket.id)?.progress).toBeUndefined();
  plan(['pending', 'pending', 'pending']);
  expect(f.tickets.view(f.ticket.id)?.progress).toEqual({ done: 0, total: 3 });
  plan(['completed', 'completed', 'in_progress']);
  expect(f.tickets.view(f.ticket.id)?.progress).toEqual({ done: 2, total: 3 });
  plan([]);
  expect(f.tickets.view(f.ticket.id)?.progress).toBeUndefined();
  plan(['completed']);
  f.tickets.setState(f.ticket.id, 'ended', 'done');
  expect(f.tickets.view(f.ticket.id)?.progress).toBeUndefined();
});
