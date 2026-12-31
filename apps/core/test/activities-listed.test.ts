// 活动日志列哪些：主人聊天叫起的要动过手、交了东西、派了活，或者没成；别的来路都列。
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import type { ActivitiesResponse } from '@yuan/shared';
import { listActivities } from '../src/activities/view.ts';
import { yuanFixture } from './agent-helpers.ts';
import { assign, boot, job, make, route, until } from './bots-assign-rig.ts';
import { createGate } from './fakes/fake-llm.ts';
import { present, waitFor } from './helpers.ts';
import { SLOW } from './slow.ts';

vi.setConfig({ testTimeout: 30_000 * SLOW });
const bash = { text: '', toolCalls: [{ name: 'bash', arguments: { command: 'echo ok' } }] };
const listOf = (f: ReturnType<typeof yuanFixture>) => listActivities(f.ledger, 'main').items;
const fail = Array.from({ length: 4 }, () => ({ status: 400 }));

it('只聊天、只翻了记忆的不列；动过手的、交了文件的列', async () => {
  const f = yuanFixture();
  f.fake.plan.push({ text: '在的' }); f.say('在吗'); await f.yuan.settled();
  f.fake.plan.push({ text: '', toolCalls: [{ name: 'recall', arguments: { query: '作息' } }] }, { text: '你七点起' }); f.say('我几点起'); await f.yuan.settled();
  expect(listOf(f)).toEqual([]);
  f.fake.plan.push(bash, { text: '看过了' }); f.say('看一下磁盘'); await f.yuan.settled();
  const out = mkdtempSync(join(tmpdir(), 'yuan-act-')); f.config.hands.read.push(out);
  const file = join(out, '清单.txt'); writeFileSync(file, '一行');
  f.fake.plan.push({ text: '', toolCalls: [{ name: 'send_file', arguments: { path: file } }] }, { text: '发你了' }); f.say('把清单发我'); await f.yuan.settled();
  expect(listOf(f).map((i) => [i.title, i.state, i.source])).toEqual([['交了 清单.txt', 'done', 'chat'], ['运行了 1 条命令', 'replied', 'chat']]);
});

it('定时那一趟没出声也列', async () => {
  const f = yuanFixture();
  f.fake.plan.push({ text: 'NO_REPLY' }); f.tick('看一眼', '没事就不说'); await f.yuan.settled();
  expect(listOf(f)).toMatchObject([{ source: 'schedule', state: 'silent', title: '看一眼', result: null }]);
});

it('只聊天的那轮没答成也列', async () => {
  const f = yuanFixture();
  f.fake.plan.push(...fail); f.say('这句答不上'); await f.yuan.settled();
  expect(listOf(f)).toMatchObject([{ state: 'failed', title: '没答上来' }]);
});

it('只聊天的那轮被停也列；还在跑时先不列', async () => {
  const f = yuanFixture();
  const gate = createGate(); f.fake.plan.push({ text: '不会说完', gate });
  f.say('这句会被停'); await waitFor(() => f.turns().at(-1)?.status === 'running');
  // 还在跑、也还没别的理由列它。
  expect(listOf(f)).toEqual([]);
  await f.yuan.stop('web'); gate.release(); await f.yuan.settled();
  expect(listOf(f)[0]).toMatchObject({ state: 'stopped', title: '还没动手就停了' });
});

it('派了活的那轮列：交给专岗没用别的工具也算', async () => {
  const r = await boot(); const R = route(r);
  await make(r);
  R.main.push(assign(job), { text: '交了' }, { text: '对完了' });
  R.bot('记账').push({ text: '对完了' });
  await r.say('让记账对账');
  await until(r, (t) => t.status === 'completed'); await r.idle('main');
  const { items } = (await r.json('/api/activities')).body as ActivitiesResponse;
  expect(items.map((i) => i.title)).toEqual(['派出去：对账']);
});

it('到岗：说成了不列，没答成才列', async () => {
  const r = await boot(); const R = route(r);
  r.fake.openers = true;
  R.bot('顺利').push({ text: '我到岗了' });
  const good = await make(r, '顺利');
  await waitFor(async () => (await r.replies(good.conv)).length === 1, 15000); await r.idle(good.conv);
  R.bot('卡住').push(...fail);
  const bad = await make(r, '卡住');
  const list = async (conv: string) => ((await r.json(`/api/activities?conv=${conv}`)).body as ActivitiesResponse).items;
  await waitFor(async () => (await list(bad.conv)).length === 1, 15000);
  expect(await list(bad.conv)).toMatchObject([{ source: 'opener', state: 'failed' }]);
  expect(await list(good.conv)).toEqual([]);
});

it('直连对话不记：没有它的活动页，元那边也看不到', async () => {
  const r = await boot({ scene: 'stream:3:30:1' });
  const direct = await r.open({ kind: 'agent', agent: 'kimi', cwd: r.work });
  await r.say('读一下目录', direct.id);
  await waitFor(async () => (await r.replies(direct.id)).length === 1, 15000); await r.idle(direct.id);
  expect((await r.json(`/api/activities?conv=${direct.id}`)).status).toBe(404);
  expect(((await r.json('/api/activities')).body as ActivitiesResponse).items).toEqual([]);
  const turn = present(r.sql<{ id: string }>('SELECT id FROM turns')[0]).id;
  expect((await r.json(`/api/activities/${turn}`)).status).toBe(404);
});

it('没动手只回了话：模型说是件活才列，算「做过了」；说是闲聊（null）不列', async () => {
  let asked = 0;
  const f = yuanFixture({ activityModel: async (_system, prompt) => {
    asked++;
    return prompt.includes('起三个标题') ? '{"title":"起三个视频标题","result":"给了三个"}' : '{"title":null,"result":null}';
  } });
  f.fake.plan.push({ text: '不客气' }); f.say('谢啦'); await f.yuan.settled();
  f.fake.plan.push({ text: '一、二、三' }); f.say('给这期视频起三个标题'); await f.yuan.settled();
  await waitFor(() => asked === 2 && listOf(f).length > 0);
  expect(listOf(f)).toMatchObject([{ title: '起三个视频标题', result: '给了三个', state: 'replied', source: 'chat' }]);
  expect(listOf(f)).toHaveLength(1);
  // 模型写完才进得了列表，开着的活动页要靠这一下知道。
  expect(f.events.filter((e) => e.type === 'activities.changed').length).toBeGreaterThan(0);
});
