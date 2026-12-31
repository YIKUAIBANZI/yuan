// 走到哪了只看账本：有东西作证才是做完，模型怎么说都不算。
import { expect, it, vi } from 'vitest';
import type { ActivitiesResponse } from '@yuan/shared';
import { listActivities } from '../src/activities/view.ts';
import { yuanFixture } from './agent-helpers.ts';
import { assign, boot, call, createGate, job, make, replied, route, task, until } from './bots-assign-rig.ts';
import type { Rig } from './bots-assign-rig.ts';
import { present, waitFor } from './helpers.ts';
import { SLOW } from './slow.ts';

vi.setConfig({ testTimeout: 30_000 * SLOW });
const bash = { text: '', toolCalls: [{ name: 'bash', arguments: { command: 'echo ok' } }] };
const main = async (r: Rig) => ((await r.json('/api/activities')).body as ActivitiesResponse).items[0];

it('没东西作证是「做过了」（replied），模型在结果里写「做完了」也一样', async () => {
  const f = yuanFixture({ activityModel: async () => '{"title":"清磁盘","result":"做完了，已清干净"}' });
  f.fake.plan.push(bash, { text: '做完了。' }); f.say('清一下磁盘'); await f.yuan.settled();
  await waitFor(() => listActivities(f.ledger, 'main').items[0]?.title === '清磁盘');
  expect(listActivities(f.ledger, 'main').items[0]).toMatchObject({ state: 'replied', result: '做完了，已清干净' });
});

it('问了主人一句、在等回话是「等你」', async () => {
  const f = yuanFixture();
  f.fake.plan.push(bash, { text: '', toolCalls: [{ name: 'wait_owner', arguments: { about: '云南行程', missing: '几号走' } }] }, { text: '几号走？' });
  f.say('帮我排云南行程'); await f.yuan.settled();
  expect(listActivities(f.ledger, 'main').items[0]).toMatchObject({ state: 'wait' });
});

it('那轮还在跑是「在做」', async () => {
  const f = yuanFixture(); const gate = createGate();
  f.fake.plan.push(bash, { text: '好了', gate }); f.say('跑一下');
  await waitFor(() => listActivities(f.ledger, 'main').items.length === 1);
  // 命令几毫秒就跑完：看的那一刻可能还在跑，也可能刚跑完、元还没说话。
  expect(listActivities(f.ledger, 'main').items[0]).toMatchObject({ state: 'running', title: expect.stringMatching(/^(?:正在运行命令|运行了 1 条命令)$/) });
  gate.release(); await f.yuan.settled();
});

it('派出去的票还在跑是「在做」，做完是「做完了」', async () => {
  const r = await boot(); const R = route(r); const gate = createGate();
  await make(r);
  R.main.push(assign(job), { text: '交了' }, { text: '对完了' });
  R.bot('记账').push({ text: '对完了', pauseAfterChars: 1, gate });
  await r.say('让记账对账'); await replied(r, '交了'); await r.idle('main');
  expect(await main(r)).toMatchObject({ state: 'running' });
  gate.release();
  await until(r, (t) => t.status === 'completed'); await replied(r, '对完了'); await r.idle('main');
  expect(await main(r)).toMatchObject({ state: 'done' });
});

it('票没做成是「没做成」，哪怕元那轮照常回了话', async () => {
  const r = await boot(); const R = route(r);
  await make(r);
  R.main.push(assign(job), { text: '交了' }, { text: '记账那边没做成' });
  R.bot('记账').push(...Array.from({ length: 4 }, () => ({ status: 400 })));
  await r.say('让记账对账');
  await until(r, (t) => t.ticket_status === 'ended'); await replied(r, '记账那边没做成'); await r.idle('main');
  expect(await task(r)).toMatchObject({ outcome: 'failed' });
  expect(await main(r)).toMatchObject({ state: 'failed' });
});

it('票被主人叫停是「停了」', async () => {
  const r = await boot(); const R = route(r); const gate = createGate();
  await make(r);
  R.main.push(assign(job), { text: '交了' });
  R.bot('记账').push({ text: '对完了', pauseAfterChars: 1, gate });
  await r.say('让记账对账'); await replied(r, '交了'); await r.idle('main');
  const id = present(await task(r)).id;
  R.main.push(call('cancel_task', { ticket_id: id }), { text: '停掉了' });
  await r.say('对账先别做了'); await replied(r, '停掉了'); gate.release(); await r.idle('main');
  const items = ((await r.json('/api/activities')).body as ActivitiesResponse).items;
  // 新的在前：叫停那句自己是一件，末尾那件才是派活的。
  expect(items.at(-1)).toMatchObject({ state: 'stopped' });
});
