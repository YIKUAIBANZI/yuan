import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, test } from 'vitest';
import { createCore } from '../../src/start.ts';
import { Ledger } from '../../src/ledger/db.ts';
import { startFakeLLM } from '../fakes/fake-llm.ts';
import { boardClient, present, testConfig, waitFor } from '../helpers.ts';
import type { TaskView } from '@yuan/shared';
import { memoryFixture } from '../memory-fixture.ts';
import { everyOne, explore, product } from './kit.ts';
import { Tickets } from '../../src/ledger/tickets.ts';
import { TaskPanel } from '../../src/ledger/task-panel.ts';
import { requestSteer } from '../../src/ledger/steers.ts';
import { requestPause } from '../../src/ledger/pause.ts';
import { listInbox } from '../../src/ledger/inbox.ts';
import { panelCatalog } from '../../src/http/task-panel.ts';
import { judgeStep, planViews, stagePlans } from '../../src/agent/plans.ts';

// 看板的分组和投影在另一个包里，按路径动态取，免得把浏览器类型带进 core 的类型检查。
const UI = '../../../web/src/ui-state.ts';
type Row = { id: string };
type Ui = {
  groupTasks(tasks: readonly TaskView[], inbox: unknown[]): { pending: Row[] };
  projectTaskLists(g: unknown, plans: unknown[], events: () => never[]): { standaloneRunning: Row[]; ended: ({ kind: 'task'; task: Row } | { kind: 'plan' })[] };
};

function rig() {
  const f = memoryFixture(); const tickets = new Tickets(f.ledger);
  const running = (name: string) => {
    const t = tickets.dispatch(name, { title: name, goal: name, repo: null, worker: 'fake', threadId: 'thr-main', nodeId: 'test' });
    tickets.setState(t.id, 'running', null); const a = present(tickets.latest(t.id)).id;
    tickets.transition(a, 'starting'); tickets.transition(a, 'running');
    return t.id;
  };
  const finish = (id: string) => { const a = present(tickets.latest(id)); tickets.transition(a.id, 'completed'); tickets.setState(id, 'ended', 'done'); };
  const panel = new TaskPanel(f.ledger, () => panelCatalog(f.ledger, 'Asia/Shanghai'));
  return { ...f, tickets, running, finish, panel };
}
type Rig = ReturnType<typeof rig>;

const hiddenButWorking = (r: Rig) => r.ledger.db.prepare("SELECT t.id FROM task_panel_items i JOIN tickets t ON t.id=i.item_id WHERE i.item_kind='task' AND i.dismissed_at IS NOT NULL AND t.status<>'ended' AND t.bot_id IS NULL").all();

function panelOps(r: Rig, id: string, reopen: boolean) {
  let n = 0; const later = Date.now() + 1e9; const ref = { kind: 'task' as const, id };
  const rev = () => r.panel.snapshot().rev;
  return {
    做完: () => { if (r.tickets.get(id)?.status === 'ended') throw new Error('已结束'); const a = present(r.tickets.latest(id)); if (a.status !== 'running') throw new Error('没在跑'); r.finish(id); },
    移除: () => { r.panel.drop(ref, rev()); },
    到期: () => { if (!r.panel.commitDue(later).length) throw new Error('没有到期的'); },
    撤销: () => { r.panel.undo(present(r.panel.snapshot().drops[0]).op); },
    恢复: () => { r.panel.patch(ref, rev(), { dismissed_at: null }); },
    ...(reopen && { 接着做: () => { requestSteer(r.ledger, { ticketId: id, text: '接着做', source: 'router', op: `again-${n++}`, reopen: true }); } }),
  };
}
const stateKey = (r: Rig, id: string) => () => JSON.stringify([r.tickets.get(id)?.status, r.tickets.get(id)?.outcome, r.tickets.latest(id)?.status,
  r.panel.snapshot().items.map((i) => !!i.dismissed_at), r.panel.snapshot().drops.length]);

it('没有重开任务时，移除掉的任务名下没有工人在干活', () => {
  const r = rig(); const id = r.running('甲');
  const found = explore(r.ledger.db, { depth: 6, ops: panelOps(r, id, false), key: stateKey(r, id), invariant: () => expect(hiddenButWorking(r)).toEqual([]) });
  expect(found).toEqual({ states: 8, steps: expect.any(Number) as number });
});

it('做完、移除、到期、接着做这四步走完，任务回到列表', () => {
  const r = rig(); const id = r.running('甲'); const ops = panelOps(r, id, true);
  for (const step of ['做完', '移除', '到期', '接着做'] as const) ops[step]?.();
  expect(r.tickets.get(id)?.status).toBe('open');
  expect(hiddenButWorking(r)).toEqual([]);
  expect(r.panel.snapshot().items).toEqual([expect.objectContaining({ id, dismissed_at: null })]);
});

test('从列表移除的任务名下不会有工人在干活', () => {
  const r = rig(); const id = r.running('甲');
  explore(r.ledger.db, { depth: 6, ops: panelOps(r, id, true), key: stateKey(r, id), invariant: () => expect(hiddenButWorking(r)).toEqual([]) });
});

/** 看板画成带菜单的任务行，服务端置顶时认不认。 */
async function unknownRows(r: Rig): Promise<string[]> {
  const ui = await import(/* @vite-ignore */ UI) as Ui;
  return rowsOf(ui, r);
}
function rowsOf(ui: Ui, r: Rig): string[] {
  const inbox = listInbox(r.ledger); const grouped = ui.groupTasks(r.tickets.list(), inbox); const lists = ui.projectTaskLists(grouped, planViews(r.ledger), () => []);
  const rows = [...grouped.pending, ...lists.standaloneRunning, ...lists.ended.flatMap((e) => e.kind === 'task' ? [e.task] : [])].map((t) => t.id);
  const known = new Set(panelCatalog(r.ledger, 'Asia/Shanghai').map((e) => e.id));
  return rows.filter((id) => !known.has(id));
}
function addPlan(r: Rig, ids: string[], status = 'active') {
  r.ledger.db.prepare("INSERT INTO plans(id,title,thread_id,turn_id,src_event_ids,status,rev,created_at,updated_at) VALUES('p','清单','thr-main','turn','[]',?,1,'2026-12-13','2026-12-13')").run(status);
  ids.forEach((id, n) => r.ledger.db.prepare("INSERT INTO plan_steps(id,plan_id,key,position,title,expect,spec,after,status,ticket_id,updated_at) VALUES(?,'p',?,?,'步','要','{}','[]','running',?,'2026-12-13')").run(`s${n}`, `k${n}`, n, id));
}

it('清单状态与任务状态的全部组合里，看板单列的任务和服务端认的是同一批', async () => {
  const ui = await import(/* @vite-ignore */ UI) as Ui;
  const r = rig(); const id = r.running('甲'); addPlan(r, [id]);
  const shapes = {
    在跑: () => {}, 暂停中: () => { requestPause(r.tickets, 'pause', id); }, 受阻: () => { r.tickets.transition(present(r.tickets.latest(id)).id, 'completed'); r.tickets.setState(id, 'waiting_user', null); },
    做完: () => r.finish(id), 失败: () => r.tickets.setState(id, 'ended', 'failed'),
  };
  const bad: string[] = [];
  const n = everyOne(product(['active', 'done', 'stopped'] as const, Object.keys(shapes) as (keyof typeof shapes)[]), ([plan, shape]) => {
    r.ledger.db.exec('SAVEPOINT one');
    r.ledger.db.prepare('UPDATE plans SET status=?').run(plan); shapes[shape]();
    const rows = rowsOf(ui, r);
    const listed = panelCatalog(r.ledger, 'Asia/Shanghai').filter((e) => e.kind === 'task').length;
    // 画出来的都认得出；清单进行中、挂在清单里的那张两边都不单列。
    const inPlan = plan !== 'active' && (shape === '在跑' || shape === '暂停中') || shape === '受阻';
    if (rows.length || listed !== (inPlan ? 1 : 0)) bad.push(`${plan}/${shape}/${listed}`);
    r.ledger.db.exec('ROLLBACK TO one'); r.ledger.db.exec('RELEASE one');
  });
  expect(n).toBe(15);
  expect(bad).toEqual([]);
});

test('看板画出菜单的每一行服务端都能置顶和移除', async () => {
  const r = rig(); const first = r.running('甲'); const second = r.running('乙'); addPlan(r, [first, second]);
  r.finish(first); stagePlans(r.ledger, {} as never);
  judgeStep(r.ledger, 'judge', { planId: 'p', key: 'k0', verdict: 'stop', note: '停下' }, {} as never);
  expect(await unknownRows(r)).toEqual([]);
});

it('没真接上的不放回列表：会话被忘掉后叫它接着做，仍是收起的', () => {
  const r = rig(); const id = r.running('甲'); const ops = panelOps(r, id, true);
  r.ledger.db.prepare('UPDATE assignments SET started_at=? WHERE ticket_id=?').run('2026-01-01', id);
  for (const step of ['做完', '移除', '到期', '接着做'] as const) ops[step]?.();
  expect(r.tickets.get(id)?.status).toBe('ended');
  expect(r.panel.snapshot().items[0]?.dismissed_at).not.toBeNull();
});

it('收起和放回都会推给看板：撤销窗口到点、收起的任务又开工', async () => {
  const d = mkdtempSync(join(tmpdir(), 'yuan-panel-')); const fake = await startFakeLLM(); testConfig(d, fake.baseUrl);
  const core = await createCore({ dataDir: d, env: { YUAN_TEST_KEY: 'fake' }, port: 0, output: () => {} });
  const l = new Ledger(d);
  try {
    const client = await boardClient(d, core.port);
    const id = new Tickets(l).dispatch('o', { title: 't', goal: 'g', repo: null, worker: 'w', threadId: 'thr-main', nodeId: 'mac' }).id;
    l.db.exec("UPDATE effects SET status='done'; UPDATE assignments SET status='completed'; UPDATE tickets SET status='ended',outcome='done'");
    const reader = present((await client('/api/stream')).body).getReader(); let text = '';
    void (async () => { for (;;) { const chunk = await reader.read(); if (chunk.done) return; text += new TextDecoder().decode(chunk.value); } })().catch(() => {});
    l.db.prepare("INSERT INTO task_panel_drop_ops VALUES('op','task',?,0,0,'pending','2026-01-01')").run(id);
    await waitFor(() => text.includes('task-panel.updated'), 5000);
    expect(text).not.toContain('"dismissed_at":null');
    text = '';
    requestSteer(l, { ticketId: id, text: '接着做', source: 'router', op: 'again', reopen: true });
    await waitFor(() => text.includes('task-panel.updated'), 5000);
    expect(text).toContain('"dismissed_at":null');
    await reader.cancel();
  } finally { l.close(); await core.close(); await fake.close(); rmSync(d, { recursive: true, force: true }); }
});
