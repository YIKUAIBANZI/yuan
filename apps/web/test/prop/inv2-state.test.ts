import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import type { TaskView, WorkerEvent } from '@yuan/shared';
import { Ledger } from '../../../core/src/ledger/db.ts';
import { Tickets } from '../../../core/src/ledger/tickets.ts';
import { chatReducer, initialState, type Action, type ChatMessage, type ChatState, type Snapshot } from '../../src/chat-state.ts';
import { mergeEvents, type EventStore } from '../../src/event-state.ts';
import { addOlder, mergeSnapshot, mergeTask } from '../../src/task-state.ts';
import { forAll } from '../../../core/test/prop/kit.ts';

const must = <T>(v: T | undefined | null): T => { if (v === undefined || v === null) throw new Error('测试前提缺失'); return v; };
const delta = (s: ChatState, offset: number, text: string, before?: string) => chatReducer(s, { type: 'delta', delta: { turn_id: 't', offset, text, ...(before && { before }) } });

it('任意重叠和缺口的分片拼出的永远是原文的前缀', async () => {
  const full = 'abcdefghijklmnopqrstuvwxyz'; let gaps = 0; let overlaps = 0;
  await forAll((d) => d.list(() => { const from = d.pick([0, d.int(0, 24)]); return [from, d.int(from + 1, 26)] as const; }, 1, 14), (slices) => {
    let state = delta(initialState, 0, full.slice(0, 1));
    for (const [from, to] of slices) {
      const was = state.stream as NonNullable<ChatState['stream']>;
      state = delta(state, from, full.slice(from, to));
      const now = state.stream as NonNullable<ChatState['stream']>;
      expect(now.chunks.join('')).toBe(full.slice(0, now.length));
      if (from > was.length) { gaps++; expect(now).toBe(was); }
      if (from > 0 && from < was.length && to > was.length) { overlaps++; expect(now.length).toBe(to); }
    }
  }, { runs: 800 });
  expect(gaps).toBeGreaterThan(100); expect(overlaps).toBeGreaterThan(100);
});

it('按服务端切片顺序送达并任意回放时，分段起点从零开始不回头', async () => {
  let cuts = 0; let rewinds = 0;
  await forAll((d) => {
    const chunks = d.list(() => ({ text: d.pick(['a', 'bc', 'def']), cut: d.int(0, 3) === 0 }), 2, 8);
    return { chunks, moves: d.list(() => d.int(0, 7), 1, 14) };
  }, ({ chunks, moves }) => {
    let offset = 0; let n = 0;
    const sent = chunks.map((c) => { const item = { offset, text: c.text, before: c.cut && offset > 0 ? `m${n++}` : undefined }; offset += c.text.length; return item; });
    const full = chunks.map((c) => c.text).join('');
    let state = delta(initialState, 0, must(sent[0]).text); let at = 1;
    for (const move of moves) {
      // 小于 6 照顺序往下送（偶尔跳过一片造缺口），否则从某处重放。
      if (move >= 6) { at = (move * 5) % sent.length; rewinds++; } else if (move === 5) at++;
      const c = sent[at++]; if (!c) continue;
      state = delta(state, c.offset, c.text, c.before);
      const s = must(state.stream);
      expect(s.chunks.join('')).toBe(full.slice(0, s.length));
      expect(s.parts[0]?.from).toBe(0);
      const froms = s.parts.map((p) => p.from);
      expect(froms).toEqual([...froms].sort((a, b) => a - b));
      cuts += s.parts.length - 1;
    }
  }, { runs: 800 });
  expect(cuts).toBeGreaterThan(100); expect(rewinds).toBeGreaterThan(100);
});

const snap = (messages: ChatMessage[]): Snapshot => ({ messages, notes: {}, pending: [], status: 'idle' }) as unknown as Snapshot;
const mine: ChatMessage = { event_id: 'E', actor: 'banz', text: '话', client_id: 'L', device_seq: 2 };
const older: ChatMessage = { event_id: 'O', actor: 'yuan', text: '早', device_seq: 1 };

/** 先后受因果约束：发出过才有回执、失败和带着它的快照。 */
it('本地那条和落盘那条在任何先后下不同时出现，转正后沿用本地的键', () => {
  const has = [older, mine];
  const acts: Record<string, Action> = {
    发: { type: 'sendStart', localId: 'L', text: '话' }, 回执: { type: 'sendOk', localId: 'L', eventId: 'E' }, 没确认: { type: 'sendFail', localId: 'L', state: 'unconfirmed' },
    清: { type: 'reset' },
    快照含: { type: 'snapshot', snapshot: snap(has) }, 快照不含: { type: 'snapshot', snapshot: snap([older]) }, 重连含: { type: 'snapshot', snapshot: snap(has), afterReconnect: true },
    尾含: { type: 'tail', snapshot: snap([mine]), after: 1 }, 最新含: { type: 'latest', snapshot: snap(has) }, 跳走: { type: 'window', snapshot: { ...snap([older]), newer: true } },
    往后翻含: { type: 'page', dir: 'newer', edge: 1, snapshot: snap([mine]) },
  };
  const seen = new Set<string>(); let landedWithBoth = 0; let steps = 0;
  let frontier: { state: ChatState; sent: boolean }[] = [{ state: initialState, sent: false }];
  for (let depth = 0; depth < 20 && frontier.length; depth++) {
    const next: typeof frontier = [];
    for (const { state, sent } of frontier) for (const [name, action] of Object.entries(acts)) {
      if (!sent && name !== '发' && !['清', '快照不含', '跳走'].includes(name)) continue;
      // 已经落盘不会再发同一个号（看板只给还挂着的那条重发）。
      if (name === '发' && sent && !state.outbox.some((o) => o.localId === 'L' && o.state !== 'recorded')) continue;
      const out = chatReducer(state, action); steps++;
      const local = out.outbox.some((o) => o.localId === 'L');
      const real = out.messages.some((m) => m.event_id === 'E');
      expect(local && real, name).toBe(false);
      if (real) landedWithBoth++;
      // 本地那条让位时，和让位之后没换对话时，键都还是本地号。
      const left = state.outbox.some((o) => o.localId === 'L') && !local;
      const kept = state.keyByEvent.E === 'L' && name !== '清';
      if (left || kept) expect(out.keyByEvent.E, name).toBe('L');
      const item = { state: out, sent: sent || name === '发' };
      const key = JSON.stringify(item);
      if (!seen.has(key)) { seen.add(key); next.push(item); }
    }
    frontier = next;
  }
  expect(landedWithBoth).toBeGreaterThan(50);
  // 走到没有新状态为止，不是被层数截断的。
  expect(frontier).toEqual([]); expect(seen.size).toBe(59); expect(steps).toBe(610);
});

const view = (id: string, rev: number, ended: boolean) => ({ id, rev, ticket_status: ended ? 'ended' : 'running' }) as unknown as TaskView;

it('任务视图任意合并次序下每张票只有一份且版本是见过的最大值', async () => {
  let stale = 0;
  await forAll((d) => d.list(() => {
    const kind = d.pick(['one', 'snapshot', 'older'] as const);
    const rows = d.list(() => ({ id: d.pick(['a', 'b', 'c']), rev: d.int(1, 9), ended: d.bool() }), 1, kind === 'one' ? 1 : 3);
    return { kind, rows: [...new Map(rows.map((r) => [r.id, r])).values()] };
  }, 1, 10), (ops) => {
    let held: TaskView[] = []; const max = new Map<string, number>();
    for (const op of ops) {
      const views = op.rows.map((r) => view(r.id, r.rev, r.ended));
      // core 的快照里没结束的一张不落：不在里面、号又更旧的已经结束在后面几页，不该还留着装在办。
      if (op.kind === 'snapshot') for (const t of held) if (t.ticket_status !== 'ended' && !op.rows.some((r) => r.id === t.id) && t.rev < Math.max(...op.rows.map((r) => r.rev))) max.delete(t.id);
      for (const v of views) { if ((max.get(v.id) ?? 0) > v.rev) stale++; max.set(v.id, Math.max(max.get(v.id) ?? 0, v.rev)); }
      held = op.kind === 'one' ? mergeTask(held, must(views[0])) : op.kind === 'snapshot' ? mergeSnapshot(held, views) : addOlder(held, views);
      expect(held.map((t) => t.id).sort()).toEqual([...max.keys()].sort());
      for (const t of held) expect(t.rev).toBe(max.get(t.id));
    }
  }, { runs: 800 });
  expect(stale).toBeGreaterThan(200);
});

it('账本里票的内容不变则版本号不变，改过去又改回来号一路增大', () => {
  const ledger = new Ledger(mkdtempSync(join(tmpdir(), 'yuan-prop-rev-')));
  const tickets = new Tickets(ledger);
  const id = tickets.dispatch('op', { title: '甲', goal: '事', repo: null, worker: 'fake', threadId: 'thr-main', nodeId: 'test' }).id;
  const rev = () => must(tickets.view(id)).rev;
  const retitle = (t: string) => ledger.db.prepare('UPDATE tickets SET title=? WHERE id=?').run(t, id);
  const first = rev(); expect(rev()).toBe(first);
  retitle('乙'); const second = rev(); retitle('甲'); const third = rev();
  expect(second).toBeGreaterThan(first); expect(third).toBeGreaterThan(second); expect(rev()).toBe(third);
  ledger.close();
});

const event = (id: number): WorkerEvent => ({ id, assignment_id: id % 7 === 0 ? 'b' : 'a', kind: 'tool_call', payload: '{}', at: 'x' });

it('工人事件任意分批和重复送入，结果只取决于见过哪些，每个派工留最大的两百条', async () => {
  let trimmed = 0;
  await forAll((d) => d.list(() => { const from = d.int(1, 500); return { from, size: d.int(1, 90), step: d.pick([1, -1]) }; }, 1, 12), (batches) => {
    let store: EventStore = {}; const all = new Map<number, WorkerEvent>();
    for (const b of batches) {
      const list = Array.from({ length: b.size }, (_, n) => event(b.from + n));
      if (b.step < 0) list.reverse();
      for (const e of list) if (!all.has(e.id)) all.set(e.id, e);
      store = mergeEvents(store, list);
      expect(mergeEvents(store, list)).toBe(store);
    }
    for (const who of ['a', 'b']) {
      const want = [...all.values()].filter((e) => e.assignment_id === who).map((e) => e.id).sort((x, y) => x - y);
      if (want.length > 200) trimmed++;
      expect((store[who] ?? []).map((e) => e.id)).toEqual(want.slice(-200));
    }
    expect(mergeEvents(store, [...all.values()])).toBe(store);
  }, { runs: 150 });
  expect(trimmed).toBeGreaterThan(20);
});
