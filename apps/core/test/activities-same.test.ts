// 主人接着说的一句并进前面那一件：写标题的模型回 same，编号对着材料里的「前几件」。
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import type { ActivitiesResponse, ActivityDetail } from '@yuan/shared';
import { writeActivity } from '../src/activities/write.ts';
import { activityDetail, listActivities } from '../src/activities/view.ts';
import { insertConv } from '../src/conversations/store.ts';
import { Ledger } from '../src/ledger/db.ts';
import { yuanFixture } from './agent-helpers.ts';
import { boot, call, replied, route, until } from './bots-assign-rig.ts';
import { present, waitFor } from './helpers.ts';

vi.setConfig({ testTimeout: 60_000 });
const bash = { text: '', toolCalls: [{ name: 'bash', arguments: { command: 'echo ok' } }] };
const json = (title: string | null, result: string | null, same: number | null = null) => JSON.stringify({ same, title, result });

/** 每轮给定模型怎么写；prompts 是它看到的材料。worked=false 是只答一句。 */
function scripted() {
  const prompts: string[] = [];
  let line: () => string = () => json(null, null);
  const f = yuanFixture({ activityModel: async (_system, prompt) => { prompts.push(prompt); return line(); } });
  const turn = async (say: string, written: string | (() => string), { worked = true, reply = `${say}好了` } = {}) => {
    line = typeof written === 'string' ? () => written : written;
    f.fake.plan.push(...(worked ? [bash] : []), { text: reply }); f.say(say); await f.yuan.settled();
    return present(f.turns().at(-1)).id;
  };
  const list = () => listActivities(f.ledger, 'main').items;
  const shown = () => list().map((i) => [i.title, i.result]);
  /** 把某一轮挪到几天以前。 */
  const age = (id: string, days: number) => {
    const at = new Date(Date.now() - days * 24 * 3_600_000).toISOString();
    f.ledger.db.prepare('UPDATE turns SET started_at=?,ended_at=? WHERE id=?').run(at, at, id);
  };
  /** 最后一次材料里「前几件」那一块。 */
  const before = () => { const p = present(prompts.at(-1)); return p.includes('前几件：') ? p.slice(p.indexOf('前几件：'), p.indexOf('谁叫起来的：')) : ''; };
  return { ...f, prompts, turn, list, shown, age, before };
}

it('两句说同一件事：一行，标题结果是合起来那版，两轮都在，时间是后一轮的', async () => {
  const f = scripted();
  const a = await f.turn('查周五的机票', json('查了周五机票', '最低 1800'));
  const b = await f.turn('改成周六', json('查了周末机票', '周六最低 1900', 1));
  expect(f.before()).toContain('1. 查了周五机票');
  expect(f.shown()).toEqual([['查了周末机票', '周六最低 1900']]);
  const d = present(activityDetail(f.ledger, a));
  expect(d.rounds.map((r) => [r.turn_id, r.said])).toEqual([[a, '查周五的机票'], [b, '改成周六']]);
  expect(f.list()[0]).toMatchObject({ id: a, at: present(d.rounds[1]).ended_at });
  // 从后一轮点进来也是同一件。
  expect(activityDetail(f.ledger, b)?.id).toBe(a);
});

it('前几件新的在前、从 1 编号，same 指哪件并哪件', async () => {
  const f = scripted();
  const a = await f.turn('查机票', json('查了机票', '一'));
  await f.turn('写周报', json('写了周报', '二'));
  await f.turn('机票改周六', json('查了周六机票', '三', 2));
  expect(f.before()).toMatch(/1\. 写了周报[\s\S]*2\. 查了机票/);
  expect(f.shown()).toEqual([['查了周六机票', '三'], ['写了周报', '二']]);
  expect(activityDetail(f.ledger, a)?.rounds).toHaveLength(2);
});

it('最多给 5 件', async () => {
  const f = scripted();
  for (let i = 1; i <= 6; i++) await f.turn(`第${i}句`, json(`做了第${i}件`, '好'));
  await f.turn('接着', json('接着做了', '好'));
  for (let i = 2; i <= 6; i++) expect(f.before()).toContain(`做了第${i}件`);
  expect(f.before()).not.toContain('做了第1件');
});

it.each([['null', null], ['超出范围', 9], ['0', 0]])('same 是 %s：不并', async (_name, same) => {
  const f = scripted();
  await f.turn('查机票', json('查了机票', '一'));
  await f.turn('写周报', json('写了周报', '二', same));
  expect(f.shown()).toEqual([['写了周报', '二'], ['查了机票', '一']]);
});

it('别的对话里的事不在材料里，也并不过去', async () => {
  const f = scripted();
  const a = await f.turn('查机票', json('查了机票', '一'));
  // 同在元名下的一条旁聊。
  const side = insertConv(f.ledger.db, { kind: 'side', parent: 'main', at: new Date().toISOString() });
  f.ledger.db.prepare('UPDATE turns SET conv=? WHERE id=?').run(side.id, a);
  await f.turn('改成周六', json('查了周六机票', '二', 1));
  expect(f.before()).toBe('');
  expect(f.shown()).toEqual([['查了周六机票', '二'], ['查了机票', '一']]);
});

it('隔了三天以上的不在材料里，三天内的还在', async () => {
  const f = scripted();
  f.age(await f.turn('老事', json('办了老事', '一')), 4);
  f.age(await f.turn('前天的事', json('办了前天的事', '二')), 2);
  await f.turn('接着', json('接着做了', '三', 2));
  expect(f.before()).toContain('办了前天的事');
  expect(f.before()).not.toContain('办了老事');
  expect(f.shown().map(([t]) => t)).toEqual(['接着做了', '办了前天的事', '办了老事']);
});

it('模型在写时前一件被忘掉了：不并、不写', async () => {
  const f = scripted();
  const a = await f.turn('查机票', json('查了机票', '一'));
  const b = await f.turn('改成周六', () => {
    f.ledger.db.prepare('UPDATE activities SET title=NULL,result=NULL WHERE turn_id=?').run(a);
    return json('查了周六机票', '最低 1900', 1);
  });
  expect(f.shown()).toEqual([['运行了 1 条命令', '改成周六好了'], ['运行了 1 条命令', null]]);
  expect(activityDetail(f.ledger, b)?.id).toBe(b);
  expect(JSON.stringify(f.ledger.db.prepare('SELECT title,result FROM activities').all())).not.toContain('查了');
});

it('只是答一句（title null）：不并也不列，前一件不变', async () => {
  const f = scripted();
  const a = await f.turn('查机票', json('查了机票', '一'));
  const was = f.list();
  await f.turn('这价格算贵吗', json(null, null, 1), { worked: false });
  expect(f.list()).toEqual(was);
  expect(activityDetail(f.ledger, a)?.rounds).toHaveLength(1);
});

it('有标题没结果：标题照写，结果留原来的', async () => {
  const f = scripted();
  await f.turn('查机票', json('查了机票', null));
  expect(f.shown()).toEqual([['查了机票', '查机票好了']]);
});

it('并进去时没给结果：标题换新的，结果用这一轮回话的头一句', async () => {
  const f = scripted();
  await f.turn('查机票', json('查了机票', '最低 1800'));
  await f.turn('再看看周六', json('查了两天机票', null, 1));
  expect(f.shown()).toEqual([['查了两天机票', '再看看周六好了']]);
});

it('并过之后工人的汇报也进同一行', async () => {
  const file = join(mkdtempSync(join(tmpdir(), 'yuan-same-')), 'go');
  const r = await boot({ workers: true, scene: `hold:${file}:查差额` }); const R = route(r);
  R.main.push(call('bash', { command: 'echo ok' }), { text: '看过了' });
  await r.say('看看账单'); await replied(r, '看过了'); await r.idle('main');
  R.main.push(call('dispatch_task', { worker: 'claude-code', completion: [], title: '查差额', goal: '做查差额' }), { text: '派出去了' }, { text: '工人查完了' });
  await r.say('差额也查一下'); await replied(r, '派出去了');
  // 工人还扣着没交，元不算闲，只等这一轮收尾。
  await waitFor(() => r.sql("SELECT 1 FROM turns WHERE status='running'").length === 0, 15_000);
  const [first, second] = r.sql<{ id: string }>('SELECT id FROM turns ORDER BY rowid').map((t) => t.id);
  const ledger = new Ledger(r.dir);
  try {
    expect(await writeActivity(ledger, present(first), '看过了', async () => json('看了账单', '有差额'))).toBe(true);
    expect(await writeActivity(ledger, present(second), '派出去了', async () => json('派人查账单差额', '还在查', 1))).toBe(true);
  } finally { ledger.close(); }
  writeFileSync(file, '');
  await until(r, (t) => t.status === 'completed', '查差额');
  await replied(r, '工人查完了'); await r.idle('main');
  const list = async () => ((await r.json('/api/activities')).body as ActivitiesResponse).items;
  await waitFor(async () => (await list())[0]?.result === '工人查完了', 15_000);
  const items = await list();
  expect(items).toMatchObject([{ id: first, title: '派人查账单差额' }]);
  const d = (await r.json(`/api/activities/${present(first)}`)).body as ActivityDetail;
  expect(d.rounds).toHaveLength(3);
  expect(d.tasks.map((t) => t.title)).toEqual(['查差额']);
});
