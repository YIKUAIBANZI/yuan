import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, expect, it, vi } from 'vitest';
import type { ChannelView, ConversationView, InboxItem, PanelItem, TaskView } from '@yuan/shared';
import { panelCatalog } from '../../../core/src/http/task-panel.ts';
import { Ledger } from '../../../core/src/ledger/db.ts';
import { Tickets } from '../../../core/src/ledger/tickets.ts';
import { conclusionOf } from '../../src/conclusion.ts';
import { settle, type Told } from '../../src/notices.ts';
import { awaitingDone, groupOf, groupTasks } from '../../src/ui-state.ts';
import { needsYou, refOf, waitingOf, type WaitingEntry } from '../../src/waiting.ts';
import { everyOne, forAll, product } from '../../../core/test/prop/kit.ts';

const inbox = vi.hoisted(() => ({ items: [] as unknown[] }));
vi.mock('../../../core/src/ledger/inbox.ts', async (original) => ({ ...await original<object>(), listInbox: () => inbox.items }));

const must = <T>(v: T | undefined | null): T => { if (v === undefined || v === null) throw new Error('测试前提缺失'); return v; };
const ledger = new Ledger(mkdtempSync(join(tmpdir(), 'yuan-prop-lists-')));
const list = vi.spyOn(Tickets.prototype, 'list');
afterAll(() => { list.mockRestore(); ledger.close(); });

/** 服务端面板目录把这一张票摆在哪（分组和是否算收尾都在 scope 里）。 */
function server(task: TaskView, items: InboxItem[]): string {
  list.mockReturnValue([task]); inbox.items = items;
  return panelCatalog(ledger, 'Asia/Shanghai').find((e) => e.id === task.id)?.scope ?? '';
}
const task = (more: object) => ({ id: 't', rev: 1, events: [], delegations: [], status: 'running', ticket_status: 'running', outcome: null, accepted_at: null, branch_discarded_at: null, ...more }) as unknown as TaskView;
const card = (kind: 'approval' | 'recovery') => ({ id: kind, kind: kind === 'approval' ? 'approval' : 'alert', status: 'open', ref_id: null, [kind]: { ticket_id: 't' } }) as unknown as InboxItem;

it('任意票状态和卡片组合下，看板和服务端分到同一组', () => {
  const seen = { running: 0, waiting: 0, ended: 0 };
  const n = everyOne(product(
    ['open', 'running', 'waiting_user', 'ended'] as const,
    ['queued', 'starting', 'running', 'stop_requested', 'stopped', 'completed', 'failed', 'unknown'] as const,
    [undefined, 'question', 'blocked', 'delegating', 'paused'] as const,
    [false, true], [[], ['approval'], ['recovery'], ['approval', 'recovery']] as const,
  ), ([ticket_status, status, waiting_on, bot, cards]) => {
    const t = task({ ticket_status, status, ...(waiting_on && { waiting_on }), ...(bot && { bot: { id: 'b' } }) });
    const items = cards.map(card);
    const scope = server(t, items);
    const want = scope.startsWith('ended') ? 'ended' : scope as 'running' | 'waiting';
    seen[want]++;
    expect(groupOf(t, groupTasks([t], items).itemsOf('t')) === 'pending' ? 'waiting' : groupOf(t, groupTasks([t], items).itemsOf('t'))).toBe(want);
  });
  expect(n).toBe(4 * 8 * 5 * 2 * 4);
  expect(everyOne(Object.values(seen), (v) => { expect(v).toBeGreaterThan(20); })).toBe(3);
});

it('等主人收下的判断在看板两处和服务端是同一个', () => {
  let yes = 0;
  const n = everyOne(product(['done', 'end', 'failed', 'cancelled', null] as const, [null, '2026-12-29T00:00:00.000Z'], [null, '2026-12-29T00:00:00.000Z'], [undefined, 'u'], [false, true], [undefined, false, true], ['completed', 'stopped', 'failed'] as const),
    ([outcome, accepted_at, branch_discarded_at, used_by, bot, held, status]) => {
      const t = task({ ticket_status: 'ended', status, outcome, accepted_at, branch_discarded_at, ...(used_by && { used_by }), ...(bot && { bot: { id: 'b' } }), ...(held !== undefined && { plan: { id: 'p', held } }) });
      const scope = server(t, []);
      const mine = awaitingDone(t);
      if (mine) yes++;
      expect(conclusionOf(t, []).kind === 'awaiting').toBe(mine || (held === true && awaitingDone({ ...t, plan: undefined } as TaskView)));
      // 服务端没把这个判断导出来；状态是 completed 时它等于「这一行还没收尾」。
      if (status === 'completed') expect(scope.endsWith(':open') && ['done', 'end'].includes(outcome ?? '') && !bot).toBe(mine);
    });
  expect(n).toBe(5 * 2 * 2 * 2 * 2 * 3 * 3);
  expect(yes).toBeGreaterThan(5);
});

const at = (n: number) => new Date(Date.UTC(2026, 11, 29, 0, 0, n)).toISOString();

it('等你清单和已收起的不重不漏，空不空由清单决定，新来的卡把任务带回清单', async () => {
  let hid = 0; let back = 0; let empty = 0;
  await forAll((d) => {
    const items = (ids: number) => d.list(() => ({ kind: d.pick(['approval', 'question', 'alert', 'wait'] as const), at: d.int(0, 9) }), 0, ids);
    return { loose: items(2), tasks: d.list(() => items(2), 0, 3), convs: d.int(0, 2), channel: d.bool(), skills: d.int(0, 1),
      removed: d.list(() => ({ kind: d.pick(['task', 'conversation'] as const), n: d.int(0, 2), at: d.int(0, 9) }), 0, 4) };
  }, (w) => {
    let k = 0;
    const inboxItem = (c: { kind: string; at: number }) => ({ id: `i${k++}`, kind: c.kind, wait: c.kind !== 'alert', created_at: at(c.at), status: 'open' }) as unknown as InboxItem;
    const byTask = new Map(w.tasks.map((list, n) => [`${n}`, list.map(inboxItem)]));
    const grouped = { loose: w.loose.map(inboxItem), pending: [...byTask.keys()].map((id) => ({ id }) as TaskView), itemsOf: (id: string) => byTask.get(id) ?? [] };
    const input = { grouped, taskConvs: Array.from({ length: w.convs }, (_, n) => ({ id: `${n}` }) as ConversationView), skills: w.skills,
      channels: w.channel ? [{ id: 'c', label: '飞书', state: 'disconnected' } as unknown as ChannelView] : [] };
    const panel = w.removed.map((r) => ({ kind: r.kind, id: `${r.n}`, pinned: false, dismissed_at: at(r.at) }) as PanelItem);
    const got = waitingOf(input, panel);
    const all = waitingOf(input, []).list;
    expect(all).toHaveLength(grouped.loose.length + grouped.pending.length + w.convs + input.channels.length + w.skills);
    const key = (e: WaitingEntry) => JSON.stringify(e);
    expect([...got.list, ...got.hidden].map(key).sort()).toEqual(all.map(key).sort());
    expect(needsYou(got.list) === null).toBe(got.list.length === 0);
    if (got.list.length === 0) empty++;
    for (const gone of got.hidden) {
      hid++;
      const ref = must(refOf(gone));
      if (ref.kind !== 'task') continue;
      back++;
      must(byTask.get(ref.id)).push(inboxItem({ kind: 'approval', at: 20 }));
      expect(waitingOf(input, panel).list.some((e) => e.kind === 'task' && e.task.id === ref.id)).toBe(true);
      must(byTask.get(ref.id)).pop();
    }
  }, { runs: 1200 });
  expect(hid).toBeGreaterThan(200); expect(back).toBeGreaterThan(100); expect(empty).toBeGreaterThan(5);
});

const HOUR = 3_600_000;

it('同一件事看得见期间只通知一次，头一回只记不说，做完只在见过它在跑之后说一次', async () => {
  let opens = 0; let overs = 0; let long = 0;
  await forAll((d) => {
    // 每个编号各走各的阶段：不在、在等、在跑、做完。在跑和做完不会同时成立。
    const steps = d.list(() => ({ hours: d.pick([1, 23, 25, 24 * 10, 24 * 20]), phase: [d.int(0, 1), d.int(0, 1)] as const, work: [d.pick(['none', 'live', 'over'] as const), d.pick(['none', 'live', 'over'] as const)] as const }), 1, 14);
    return steps;
  }, (steps) => {
    let told: Told | null = null; let now = 0;
    const said = new Map<string, number>(); const lastSeen = new Map<string, number>(); const running = new Set<string>();
    for (const [i, s] of steps.entries()) {
      now += s.hours * HOUR;
      const notice = (key: string) => ({ key, title: '', body: '', open: { kind: 'task' as const, id: key } });
      const found = { open: s.phase.flatMap((p, n) => p ? [notice(`ask:${n}`)] : []), over: s.work.flatMap((w, n) => w === 'over' ? [notice(`task:${n}`)] : []), live: s.work.flatMap((w, n) => w === 'live' ? [`task:${n}`] : []) };
      const got: ReturnType<typeof settle> = settle(told, found, now);
      told = got.told;
      const due = got.due.map((x) => x.key);
      if (i === 0) expect(due).toEqual([]);
      for (const { key } of found.open) {
        const gap = now - (lastSeen.get(key) ?? -Infinity);
        if (due.includes(key)) { opens++; expect(gap).toBeGreaterThan(28 * 24 * HOUR); said.set(key, now); }
        else if (i > 0 && !lastSeen.has(key)) throw new Error(`新来的没说 ${key}`);
        lastSeen.set(key, now);
      }
      if ((now - (said.get('ask:0') ?? now)) > 30 * 24 * HOUR) long++;
      for (const n of [0, 1]) {
        const key = `task:${n}`;
        if (s.work[n] === 'live') running.add(key);
        // 超过三十天没再见到的会忘掉。
        if (due.includes(key)) { overs++; expect(running.has(key)).toBe(true); running.delete(key); }
        else if (s.work[n] === 'over') { if (running.has(key) && s.hours <= 24 * 20 && steps[i - 1]?.work[n] === 'live') throw new Error(`刚做完没说 ${key}`); running.delete(key); }
      }
    }
  }, { runs: 1500 });
  expect(opens).toBeGreaterThan(200); expect(overs).toBeGreaterThan(200); expect(long).toBeGreaterThan(20);
});
