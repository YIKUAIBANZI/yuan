// 同一件事后来的几轮并进头一轮：还是一行，结果是最新的。
import { expect, it } from 'vitest';
import type { ActivitiesResponse, ActivityDetail } from '@yuan/shared';
import { assign, boot, call, job, make, replied, route, until } from './bots-assign-rig.ts';
import type { Rig } from './bots-assign-rig.ts';
import { present, waitFor } from './helpers.ts';

const list = async (r: Rig, conv = 'main') => ((await r.json(`/api/activities?conv=${conv}`)).body as ActivitiesResponse).items;
const detail = async (r: Rig, id: string) => (await r.json(`/api/activities/${id}`)).body as ActivityDetail;
const dispatch = (title: string) => call('dispatch_task', { worker: 'claude-code', completion: [], title, goal: `做${title}` });

it('交给 bot 后交回：元这边一件两轮，结果是交回后那句；bot 那边另记一件', async () => {
  const r = await boot(); const R = route(r);
  const bot = await make(r);
  R.main.push(assign(job), { text: '交给记账了' }, { text: '对完了，差三十元' });
  R.bot('记账').push({ text: '差 30 元' });
  await r.say('把十一月的账对一遍');
  await replied(r, '对完了，差三十元'); await r.idle('main');
  const items = await list(r);
  expect(items).toMatchObject([{ title: '派出去：对账', result: '对完了，差三十元', state: 'done', source: 'chat' }]);
  const d = await detail(r, present(items[0]).id);
  expect(d.rounds).toHaveLength(2);
  expect(d.tasks).toMatchObject([{ title: '对账', word: expect.any(String) as string }]);
  expect(await list(r, bot.conv)).toMatchObject([{ source: 'assign', result: '差 30 元' }]);
});

it('派工人后来汇报：还是那一件', async () => {
  const r = await boot({ workers: true }); const R = route(r);
  R.main.push(dispatch('查差额'), { text: '派出去了' }, { text: '工人查完了' });
  await r.say('找人查一下差额');
  await until(r, (t) => t.status !== 'running' && t.ticket_status !== 'open', '查差额');
  // 汇报那一轮开了、收了尾。
  await waitFor(() => r.sql("SELECT 1 FROM inbound WHERE source='report' AND processed=1 AND turn_id IS NOT NULL").length > 0, 20_000);
  await r.idle('main');
  const items = await list(r);
  expect(items).toMatchObject([{ title: '派出去：查差额', result: '工人查完了' }]);
  const d = await detail(r, present(items[0]).id);
  expect(d.rounds.map((x) => x.source)).toHaveLength(2);
  expect(d.tasks.map((t) => t.title)).toEqual(['查差额']);
}, 60_000);

it('定时那一轮派的工人，汇报也并回定时那一件', async () => {
  const r = await boot({ workers: true }); const R = route(r);
  R.main.push(call('schedule', { action: 'create', name: '年度新闻', cron: '0 3 1 1 *', prompt: '查新闻' }), { text: '建好了' });
  await r.say('每年给我查一次新闻'); await replied(r, '建好了'); await r.idle('main');
  const { schedules } = (await r.json('/api/schedules')).body as { schedules: { id: string; name: string }[] };
  R.main.push(dispatch('查新闻'), { text: '派出去了' }, { text: '新闻查好了' });
  await r.json(`/api/schedules/${present(schedules.find((s) => s.name === '年度新闻')).id}/run`, 'POST', {});
  await waitFor(() => r.sql("SELECT 1 FROM inbound WHERE source='report' AND processed=1 AND turn_id IS NOT NULL").length > 0, 20_000);
  await r.idle('main');
  const timed = (await list(r)).filter((i) => i.source !== 'chat');
  expect(timed).toMatchObject([{ source: 'schedule', title: '年度新闻' }]);
  const d = await detail(r, present(timed[0]).id);
  expect(d.rounds).toHaveLength(2);
  expect(d.tasks.map((t) => t.title)).toEqual(['查新闻']);
}, 60_000);

it('bot 干活那轮派的工人，汇报并回它那一件', async () => {
  const r = await boot({ workers: true }); const R = route(r);
  const bot = await make(r);
  R.main.push(assign(job), { text: '交了' }, { text: '记账说查完了' });
  R.bot('记账').push(dispatch('查差额'), { text: '派工人去查了' }, { text: '工人查完了：三块' });
  await r.say('让记账对账');
  await until(r, (t) => t.status === 'completed'); await replied(r, '记账说查完了'); await r.idle('main');
  const items = await list(r, bot.conv);
  expect(items).toHaveLength(1);
  expect(items[0]).toMatchObject({ source: 'assign', state: 'done' });
  expect((await detail(r, present(items[0]).id)).rounds).toHaveLength(2);
  expect(await list(r)).toHaveLength(1);
}, 60_000);
