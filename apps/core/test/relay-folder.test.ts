// 接力清单一件事一个文件夹：稿子在哪、并行时各写哪一格、接着做和重做回哪儿。
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { expect, it } from 'vitest';
import type { PlanView, TasksResponse } from '@yuan/shared';
import { boot, botReqs, call, createGate, make, replied, route, text, type Rig } from './bots-assign-rig.ts';
import { waitFor } from './helpers.ts';

const step = (key: string, title: string, bot: string, more: object = {}) => ({ key, title, expect: '一份稿子', bot, checks: ['做到了'], ...more });
// 清单要恰好一个终点：并行两步后面收一个口。
const join2 = step('c', '丙', '核价', { after: ['a', 'b'] });
const hand = (...paths: string[]) => call('hand_back', { summary: '好了', checks: [{ n: 1, met: 'yes', how: '看过' }], outputs: paths.map((path) => ({ path, what: '稿子' })) });
const write = (path: string) => call('write_file', { path, content: path });
const plan = (steps: object[]) => call('plan', { title: '录屏', steps });
// 清单号、票号要到那一刻才有：发给模型时再从账本里取。
const judge = (r: Rig, key: string, verdict = 'pass') => call('judge_step', {
  get plan_id() { return r.sql<{ id: string }>('SELECT id FROM plans')[0]?.id; }, key, verdict, ...(verdict === 'redo' && { note: '再改一版' }),
});
const answer = (r: Rig, title: string) => call('answer_bot', {
  get ticket() { return r.sql<{ id: string }>('SELECT id FROM tickets WHERE title=?', title)[0]?.id; }, answer: '用中文',
});

async function crew(scene = 'silent') {
  const r = await boot({ workers: true, scene }); const R = route(r);
  for (const name of ['调研', '写作', '核价']) await make(r, name);
  mkdirSync(join(r.dir, 'workspace'), { recursive: true });
  const base = join(realpathSync(r.dir), 'workspace', 'tasks', '录屏');
  return { r, R, base };
}
const mandates = (r: Rig, title: string) => r.sql<{ mandate: string }>('SELECT mandate FROM tickets WHERE title=? ORDER BY rowid', title)
  .map((t) => JSON.parse(t.mandate) as { task_dir?: string; project_dir?: string });
const ended = (r: Rig, title: string) => waitFor(() => r.sql("SELECT 1 FROM tickets WHERE title=? AND status='ended'", title).length > 0, 20000);
const asked = (r: Rig, name: string) => botReqs(r, name).map((q) => text(q.body));
const planView = async (r: Rig): Promise<PlanView | undefined> => ((await r.json('/api/tasks')).body as TasksResponse).plans[0];

it('清单的稿子都在 tasks/清单名：下一步接着在原件上改；同名的另一份清单另开一个目录', async () => {
  const { r, R, base } = await crew(); const draft = join(base, '稿.md');
  R.bot('调研').push(write(draft), hand(draft), { text: '甲好' });
  R.bot('写作').push(hand(draft), { text: '乙好' });
  R.main.push(plan([step('a', '甲', '调研'), step('b', '乙', '写作', { after: ['a'] })]), { text: '安排好了' }, judge(r, 'b'), { text: '第一份好了' });
  await r.say('做一份'); await replied(r, '第一份好了');
  expect(asked(r, '调研')[0]).toContain(`文件都写到 ${base}，`);
  expect(asked(r, '写作')[0]).toContain(`文件都写到 ${base}，`);
  expect(asked(r, '写作')[0]).toContain('就在原件上改');

  R.bot('核价').push({ text: '好' });
  R.main.push(plan([step('a', '丙', '核价')]), { text: '又安排了' });
  await r.say('再做一份'); await waitFor(() => botReqs(r, '核价').length > 0, 20000);
  expect(asked(r, '核价')[0]).toContain(`文件都写到 ${base}-2，`);
}, 60000);

it('两步并行：后派的进自己那一格；交别人那一格的文件被退，交上游格子和目录外的能过', async () => {
  const { r, R, base } = await crew(); const cell = join(base, '写作');
  const [mine, theirs, outside] = [join(cell, '乙.md'), join(base, '甲.md'), join(realpathSync(r.dir), 'workspace', '外面.md')];
  writeFileSync(outside, 'x');
  const hold = createGate();
  R.bot('调研').push({ ...write(theirs), text: '先', pauseAfterChars: 1, gate: hold }, hand(theirs), { text: '甲好' });
  R.bot('写作').push(write(join(base, '串.md')), write(mine), hand(join(base, '串.md')), hand(mine, outside), { text: '乙好' });
  R.bot('核价').push(hand(mine, theirs), { text: '丙好' });
  R.main.push(plan([step('a', '甲', '调研'), step('b', '乙', '写作'), join2]), { text: '安排好了' });
  await r.say('做'); await ended(r, '乙');

  expect(asked(r, '写作')[0]).toContain(`文件都写到 ${cell}，`);
  expect(asked(r, '写作')[0]).toContain('格子外面只读');
  expect(asked(r, '写作').at(-1)).toContain(`在「甲」那一格里，归调研，你只能读：写到 ${cell} 再交`);
  hold.release(); await ended(r, '丙');
  const outputs = (await planView(r))?.steps.map((s) => s.hand?.outputs.map((o) => o.path));
  expect(outputs).toEqual([[theirs], [mine, outside], [mine, theirs]]);
}, 60000);

it('并行那一格里派的没仓库工人落进同一格；最近项目里写的是清单名', async () => {
  const { r, R, base } = await crew();
  R.bot('调研').push({ text: '先', pauseAfterChars: 1, gate: createGate() });
  R.bot('写作').push(call('dispatch_task', { worker: 'claude-code', completion: [], title: '查资料', goal: '查资料' }), { text: '派了' });
  R.main.push(plan([step('a', '甲', '调研'), step('b', '乙', '写作'), join2]), { text: '安排好了' }, { text: '好' });
  await r.say('做'); await waitFor(() => mandates(r, '查资料').length === 1, 20000);
  expect(mandates(r, '查资料')[0]).toMatchObject({ task_dir: join(base, '写作'), project_dir: join(base, '写作') });

  await r.say('进度呢'); await replied(r, '好');
  expect(text(r.fake.requests.filter((q) => q.body.includes('"assign_bot"')).at(-1)?.body ?? '{}')).toContain('填这里的名字）：录屏');
}, 60000);

it('重做和答完问题接着做，都回自己那一格，哪怕清单目录已经空出来了', async () => {
  const { r, R, base } = await crew(); const cell = join(base, '写作');
  const hold = createGate();
  R.bot('调研').push(hand(), { text: '甲好' });
  R.bot('写作').push({ ...call('ask_yuan', { question: '用什么语言' }), text: '问', pauseAfterChars: 1, gate: hold }, { text: '等回话' },
    call('hand_back', { summary: '差一点', checks: [{ n: 1, met: 'no', how: '没做' }] }), { text: '没做到' }, hand(), { text: '改好了' });
  R.main.push(plan([step('a', '甲', '调研'), step('b', '乙', '写作'), join2]), { text: '安排好了' }, answer(r, '乙'), { text: '答了' }, judge(r, 'b', 'redo'), { text: 'NO_REPLY' });
  await r.say('做'); await ended(r, '甲'); hold.release();
  await waitFor(() => mandates(r, '乙').length === 2, 20000);

  const resumed = asked(r, '写作').find((b) => b.includes('回答了你做「乙」'));
  expect(resumed?.split('回答了你做「乙」').at(-1)).toContain(`文件都写到 ${cell}，`);
  expect(mandates(r, '乙').map((m) => m.task_dir)).toEqual([cell, cell]);
}, 60000);

it('改版前派出的票没记目录：接着做时照旧写在 tasks/票号', async () => {
  const { r, R } = await crew(); const hold = createGate();
  R.bot('调研').push({ ...call('ask_yuan', { question: '用什么语言' }), text: '问', pauseAfterChars: 1, gate: hold }, { text: '等回话' }, hand(), { text: '好了' });
  R.main.push(plan([step('a', '甲', '调研')]), { text: '安排好了' }, answer(r, '甲'), { text: '答了' });
  await r.say('做'); await waitFor(() => botReqs(r, '调研').length === 1, 20000);
  const db = new Database(join(r.dir, 'ledger.db'));
  db.prepare("UPDATE tickets SET mandate=json_remove(mandate,'$.task_dir','$.project_dir') WHERE title='甲'").run();
  const id = db.prepare("SELECT id FROM tickets WHERE title='甲'").pluck().get() as string;
  db.close();
  hold.release(); await ended(r, '甲');
  expect(asked(r, '调研').at(-1)).toContain(`文件都写到 ${join(realpathSync(r.dir), 'workspace', 'tasks', id)}，`);
}, 60000);

it('专岗步和工人步混排在同一个目录；工人交的产物不带上专岗之前写的文件', async () => {
  const { r, R, base } = await crew('plain-doc'); const first = join(base, '甲.md');
  R.bot('调研').push(write(first), hand(first), { text: '甲好' });
  R.bot('写作').push({ text: '丙好' });
  R.main.push(plan([step('a', '甲', '调研'), { key: 'w', title: '工人步', expect: '一份调研', worker: 'claude-code', after: ['a'] }, step('c', '丙', '写作', { after: ['w'] })]),
    { text: '安排好了' }, judge(r, 'w'), { text: '过了' });
  await r.say('做'); await waitFor(() => botReqs(r, '写作').length > 0, 30000);
  expect(mandates(r, '工人步')[0]).toMatchObject({ task_dir: base, project_dir: base });
  expect(asked(r, '写作')[0]).toContain(`文件都写到 ${base}，`);
  const report = r.sql<{ body: string }>("SELECT body FROM inbound WHERE source='worker'")[0]?.body ?? '{}';
  expect((JSON.parse(report) as { artifacts: { path: string }[] }).artifacts.map((a) => a.path)).toEqual([join(base, '插话机制调研.md')]);
}, 60000);
