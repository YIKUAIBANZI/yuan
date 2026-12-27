import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { readArchive } from '../src/memory/archive.ts';
import { git } from '../src/workers/worktree.ts';
import { createGate } from './fakes/fake-llm.ts';
import { waitFor } from './helpers.ts';
import { boot } from './conversations-rig.ts';

const sideOf = (r: Awaited<ReturnType<typeof boot>>, parent = 'main') => r.open({ kind: 'side', parent });

it('主线和旁聊同时说话互不等：主线卡着，旁聊照样答完；两边历史互不进', async () => {
  const r = await boot();
  const gate = createGate();
  r.fake.plan.push({ text: '主线的长答复', gate, pauseAfterChars: 2 }, { text: '旁聊的答复' });
  await r.say('主线问题：今晚吃什么');
  await waitFor(() => r.fake.requests.length === 1);
  const side = await sideOf(r);
  await r.say('旁聊问题：蓝色还是绿色', side.id);
  await waitFor(async () => (await r.replies(side.id)).length === 1, 10000);
  expect((await r.replies()).length).toBe(0);
  gate.release();
  await waitFor(async () => (await r.replies()).length === 1, 10000);

  expect((await r.messages()).map((m) => m.text)).toEqual(['主线问题：今晚吃什么', '主线的长答复']);
  expect((await r.messages(side.id)).map((m) => m.text)).toEqual(['旁聊问题：蓝色还是绿色', '旁聊的答复']);
  const [main, sideReq] = r.fake.requests.map((q) => q.body);
  expect(main).not.toContain('蓝色还是绿色'); expect(main).not.toContain('旁聊的答复');
  expect(sideReq).not.toContain('主线的长答复');
}, 30000);

it('旁聊带走开聊前主线说过的话（当数据），开聊后主线说的不进旁聊', async () => {
  const r = await boot();
  r.fake.plan.push({ text: '主线先答：红烧肉' });
  await r.say('先说一句：想吃红烧肉');
  await waitFor(async () => (await r.replies()).length === 1, 10000);
  const side = await sideOf(r);
  r.fake.plan.push({ text: '主线后答：改吃面' });
  await r.say('开聊之后主线又说：改吃面');
  await waitFor(async () => (await r.replies()).length === 2, 10000);
  r.fake.plan.push({ text: '旁聊答' });
  await r.say('旁聊开口', side.id);
  await waitFor(async () => (await r.replies(side.id)).length === 1, 10000);

  const req = JSON.parse(r.fake.requests.at(-1)?.body ?? '{}') as { messages: { content?: unknown }[] };
  const all = JSON.stringify(req);
  expect(all).toMatch(/<yuan_data kind=\\"seed\\">[^"]*红烧肉/);
  expect(all).not.toContain('改吃面');
}, 30000);

it('收起旁聊：主线多一条带 side 的回复，不开新一轮，不往外部渠道发', async () => {
  const r = await boot();
  const side = await sideOf(r);
  r.fake.plan.push({ text: '旁聊答复一' });
  await r.say('旁聊里聊个想法', side.id);
  await waitFor(async () => (await r.replies(side.id)).length === 1, 10000);
  await r.idle(side.id);
  const turnsBefore = r.sql('SELECT COUNT(*) AS n FROM turns')[0];
  expect((await r.json(`/api/conversations/${side.id}/archive`, 'POST', {})).status).toBe(204);

  const back = await r.replies();
  expect(back).toHaveLength(1);
  expect(back[0]?.side).toEqual({ conv: side.id, title: '旁聊里聊个想法' });
  await new Promise((resolve) => setTimeout(resolve, 300));
  expect(r.sql('SELECT COUNT(*) AS n FROM turns')[0]).toEqual(turnsBefore);
  expect(r.sql("SELECT id FROM effects WHERE kind='channel_send'")).toEqual([]);
  const conv = r.sql<{ conv: string | null }>("SELECT conv FROM inbound WHERE source='side'");
  expect(conv.length).toBe(1);
  expect(readArchive(r.dir, 'mac').filter((e) => e.type === 'assistant_message' && e.side !== undefined)).toHaveLength(1);
}, 30000);

it('结论：配了整理模型用模型那句，没配退回元最后一句的开头', async () => {
  const withModel = await boot({ consolidate: true });
  const a = await sideOf(withModel);
  withModel.fake.plan.push({ text: '旁聊里元的最后一句' });
  await withModel.say('旁聊说点事', a.id);
  await waitFor(async () => (await withModel.replies(a.id)).length === 1, 10000);
  await withModel.idle(a.id);
  withModel.fake.plan.push({ text: '定了：下周三再议。' });
  expect((await withModel.json(`/api/conversations/${a.id}/archive`, 'POST', {})).status).toBe(204);
  expect((await withModel.replies())[0]?.text).toBe('定了：下周三再议。');
  expect(withModel.fake.requests.at(-1)?.body).toContain('旁聊里元的最后一句');

  // 结论模型叫不通（连着三次 500）：退回元最后一句。
  const plain = await boot();
  const b = await sideOf(plain);
  plain.fake.plan.push({ text: '旁聊里元的最后一句' });
  await plain.say('旁聊说点事', b.id);
  await waitFor(async () => (await plain.replies(b.id)).length === 1, 10000);
  await plain.idle(b.id);
  plain.fake.plan.push({ status: 500 }, { status: 500 }, { status: 500 }, { status: 500 });
  expect((await plain.json(`/api/conversations/${b.id}/archive`, 'POST', {})).status).toBe(204);
  expect((await plain.replies())[0]?.text).toBe('旁聊里元的最后一句');
}, 40000);

it('旁聊里派活：单子记在旁聊上，工人的汇报回旁聊，主线没有', async () => {
  const r = await boot({ workers: true });
  const repo = join(r.dir, 'repo'); mkdirSync(repo);
  git(repo, ['init']); git(repo, ['-c', 'user.name=Fake', '-c', 'user.email=fake@example.invalid', 'commit', '--allow-empty', '-m', 'base']);
  const side = await sideOf(r);
  r.fake.plan.push(
    { text: '我来记下。', toolCalls: [{ name: 'dispatch_task', arguments: { completion: [], title: '旁聊里的活', goal: '在临时仓库加一个单测', repo } }] },
    { text: '任务已记下。' },
    { text: '旁聊里的活做完了，已结束。' });
  await r.say('在临时仓库加一个单测', side.id);
  await waitFor(async () => (await r.replies(side.id)).length >= 2, 30000);
  expect(r.sql<{ conv: string | null; status: string }>('SELECT conv, status FROM tickets')).toEqual([{ conv: side.id, status: 'ended' }]);
  // 汇报由元自己说，不是「N 个任务」的模板句。
  expect((await r.replies(side.id)).at(-1)?.text).toBe('旁聊里的活做完了，已结束。');
  expect(await r.messages()).toEqual([]);
  const sources = r.sql<{ source: string; conv: string | null }>('SELECT source, conv FROM inbound ORDER BY rowid');
  expect(sources.every((s) => s.conv === side.id)).toBe(true);
  expect(sources.map((s) => s.source)).toEqual(['chat', 'worker', 'report']);
}, 60000);
