// 票没做成或被取消以后，主人又开口、它那一轮又动了手：看后面那几轮，交了东西才是做完。
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import type { ActivitiesResponse } from '@yuan/shared';
import { writeActivity } from '../src/activities/write.ts';
import { Ledger } from '../src/ledger/db.ts';
import { assign, boot, call, createGate, job, make, replied, route, task, until } from './bots-assign-rig.ts';
import type { Rig } from './bots-assign-rig.ts';
import type { FakeStep } from './fakes/fake-llm.ts';
import { present, waitFor } from './helpers.ts';

vi.setConfig({ testTimeout: 60_000 });
const bash = () => call('bash', { command: 'echo ok' });
const list = async (r: Rig, conv = 'main') => ((await r.json(`/api/activities?conv=${conv}`)).body as ActivitiesResponse).items;
const bad = () => Array.from({ length: 4 }, () => ({ status: 400 }));
const settled = (r: Rig) => waitFor(() => r.sql("SELECT 1 FROM turns WHERE status='running'").length === 0, 15_000);
/** 主人开口的和元派活的那几轮，不算建 bot 时的到岗。 */
const turnIds = (r: Rig) => r.sql<{ id: string }>("SELECT id FROM turns WHERE source!='opener' ORDER BY rowid").map((t) => t.id);

/** 两轮各让写标题的模型写一次，后一轮说自己是前一件的后续。 */
async function merge(r: Rig, first: string, then: string) {
  const ledger = new Ledger(r.dir);
  const write = (id: string, same: number | null) => writeActivity(ledger, id, '好', async () => JSON.stringify({ same, title: '对账', result: '一句' }));
  try {
    expect(await write(first, null)).toBe(true);
    expect(await write(then, 1)).toBe(true);
  } finally { ledger.close(); }
}
function deliver(r: Rig): FakeStep {
  mkdirSync(join(r.dir, 'workspace'), { recursive: true });
  const path = join(r.dir, 'workspace', '清单.txt'); writeFileSync(path, '一行');
  return call('send_file', { path });
}
/** 元派给记账的票没做成，记账交回、元回了话。 */
async function failedJob() {
  const r = await boot(); const R = route(r);
  const bot = await make(r);
  R.main.push(assign(job), { text: '交了' }, { text: '记账那边没做成' });
  R.bot('记账').push(...bad());
  await r.say('让记账对账');
  await until(r, (t) => t.ticket_status === 'ended'); await replied(r, '记账那边没做成'); await r.idle('main');
  expect(await task(r)).toMatchObject({ outcome: 'failed' });
  return { r, R, bot };
}
/** 主人接着说一句，元按 steps 走，并进前一件。 */
async function followUp(r: Rig, R: ReturnType<typeof route>, say: string, steps: FakeStep[]) {
  const [first] = turnIds(r);
  R.main.push(...steps, { text: `${say}好了` });
  await r.say(say); await replied(r, `${say}好了`); await settled(r);
  await merge(r, present(first), present(turnIds(r).at(-1)));
  const items = await list(r);
  expect(items).toHaveLength(1);
  return present(items[0]);
}

it('票没做成，主人接着说、它交了文件：做完了', async () => {
  const { r, R } = await failedJob();
  expect((await list(r))[0]).toMatchObject({ state: 'failed' });
  expect(await followUp(r, R, '那你自己对', [deliver(r)])).toMatchObject({ state: 'done' });
});

it('票没做成，主人接着说、它只动手没交东西：做过了，不算做完', async () => {
  const { r, R } = await failedJob();
  expect(await followUp(r, R, '那你自己对', [bash()])).toMatchObject({ state: 'replied' });
});

it('票没做成，主人只是接着问一句、它没动手：还是没做成', async () => {
  const { r, R } = await failedJob();
  expect(await followUp(r, R, '为什么没成', [])).toMatchObject({ state: 'failed' });
});

it('票没做成，只有汇报那轮、主人没再开口：还是没做成', async () => {
  const { r } = await failedJob();
  // 派活那轮、专岗交回那轮。
  expect(r.sql("SELECT source FROM turns WHERE source IN ('chat','data','report')")).toHaveLength(2);
  const items = await list(r);
  expect(items).toHaveLength(1);
  expect(items[0]).toMatchObject({ state: 'failed' });
});

it('票做到一半主人叫停，它只调了 cancel_task：还是停了', async () => {
  const r = await boot(); const R = route(r); const gate = createGate();
  await make(r);
  R.main.push(assign(job), { text: '交了' });
  R.bot('记账').push({ text: '对完了', pauseAfterChars: 1, gate });
  await r.say('让记账对账'); await replied(r, '交了'); await r.idle('main');
  const item = await followUp(r, R, '对账先别做了', [call('cancel_task', { ticket_id: present(await task(r)).id })]);
  gate.release(); await r.idle('main');
  expect(item).toMatchObject({ state: 'stopped' });
  expect((await list(r))[0]).toMatchObject({ state: 'stopped' });
});

it('bot 手上那张元交来的票没做成，主人跟它接着说、它又动了手：还是没做成', async () => {
  const { r, R, bot } = await failedJob();
  const [own] = await list(r, bot.conv);
  expect(own).toMatchObject({ source: 'assign', state: 'failed' });
  const before = turnIds(r);
  // 没做成那轮没用完的 400 清掉。
  R.bot('记账').length = 0;
  R.bot('记账').push(bash(), { text: '看过了' });
  await r.say('你再看看', bot.conv); await replied(r, '看过了', bot.conv); await settled(r);
  await merge(r, present(own).id, present(turnIds(r).find((id) => !before.includes(id))));
  const items = await list(r, bot.conv);
  expect(items).toHaveLength(1);
  expect(items[0]).toMatchObject({ id: present(own).id, state: 'failed' });
});

/** 另有一张早就验收过的票：主人又说收下，元调 accept_task 只会得到「已经验收过了」。 */
function acceptedElsewhere(r: Rig): FakeStep {
  const ledger = new Ledger(r.dir);
  try {
    ledger.db.prepare("INSERT INTO tickets (id,title,goal,status,outcome,mandate,created_at,updated_at,accepted_at) VALUES ('old','旧账','目标','ended','done','{}','x','x','x')").run();
  } finally { ledger.close(); }
  return call('accept_task', { ticket_id: 'old', asked: '收下吧' });
}
const acceptSteps = (r: Rig) => r.sql("SELECT verb,status FROM agent_steps WHERE tool='accept_task'");

it('票没做成，主人接着说、它只做了重复验收：还是没做成', async () => {
  const { r, R } = await failedJob();
  const item = await followUp(r, R, '收下吧', [acceptedElsewhere(r)]);
  expect(acceptSteps(r)).toEqual([{ verb: '已验收过', status: 'done' }]);
  expect(item).toMatchObject({ state: 'failed' });
});

it('票被叫停，主人接着说、它只做了重复验收：还是停了', async () => {
  const r = await boot(); const R = route(r); const gate = createGate();
  await make(r);
  R.main.push(assign(job), { text: '交了' });
  R.bot('记账').push({ text: '对完了', pauseAfterChars: 1, gate });
  await r.say('让记账对账'); await replied(r, '交了'); await r.idle('main');
  const [first] = turnIds(r);
  R.main.push(call('cancel_task', { ticket_id: present(await task(r)).id }), { text: '停掉了' });
  await r.say('对账先别做了'); await replied(r, '停掉了'); gate.release(); await r.idle('main');
  R.main.push(acceptedElsewhere(r), { text: '那个早收过了' });
  await r.say('收下吧'); await replied(r, '那个早收过了'); await settled(r);
  await merge(r, present(first), present(turnIds(r).at(-1)));
  expect(acceptSteps(r)).toEqual([{ verb: '已验收过', status: 'done' }]);
  expect((await list(r)).find((i) => i.id === first)).toMatchObject({ state: 'stopped' });
});
