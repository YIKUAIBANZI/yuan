// 建好的 bot 起一轮真的模型轮先开口；只给名字的接着照访谈规矩问，问清楚了自己用 set_role 写下来。
import { expect, it } from 'vitest';
import type { BotView } from '@yuan/shared';
import { boot } from './conversations-rig.ts';
import type { Rig } from './conversations-rig.ts';
import { waitFor } from './helpers.ts';

const OPENER = '猜你要我管账，对吗？';
type Wire = { messages: { content: unknown }[]; tools?: { function: { name: string } }[] };
const wire = (body: string) => JSON.parse(body) as Wire;
const text = (body: string) => wire(body).messages.map((m) => typeof m.content === 'string' ? m.content : JSON.stringify(m.content)).join('\n');
const tools = (body: string) => (wire(body).tools ?? []).map((t) => t.function.name);
const last = (r: Rig) => r.fake.requests.at(-1)?.body ?? '';
const bots = async (r: Rig) => ((await r.json('/api/bots')).body as { bots: BotView[] }).bots;
const ask = async (r: Rig, conv: string | undefined, say: string, answer = '好') => {
  const before = (await r.replies(conv)).length;
  r.fake.plan.push({ text: answer });
  await r.say(say, conv);
  await waitFor(async () => (await r.replies(conv)).length === before + 1, 10000);
};

it('只给名字建：岗位和技能是空的，它起一轮模型先开口', async () => {
  const r = await boot();
  r.fake.openers = true;
  r.fake.plan.push({ text: OPENER });
  const res = await r.json('/api/bots', 'POST', { name: '记账' });
  expect(res.status).toBe(201);
  const bot = res.body as BotView;
  expect(bot).toMatchObject({ name: '记账', role: '', skills: [] });
  await waitFor(async () => (await r.replies(bot.conv)).length === 1, 10000);
  expect((await r.replies(bot.conv)).map((m) => m.text)).toEqual([OPENER]);
  expect(r.fake.requests).toHaveLength(1);
  expect(text(last(r))).toContain('只给了「记账」这个名字');
});

it('主人回话：提示里是访谈规矩、有 set_role；元自己的主线没有 set_role', async () => {
  const r = await boot();
  const bot = (await r.json('/api/bots', 'POST', { name: '记账' })).body as BotView;
  await ask(r, bot.conv, '帮我记账', '每月要出报表吗？');
  const sent = text(last(r));
  expect(sent).toContain('还没定岗位说明');
  expect(sent).toContain('一次只问一个问题');
  expect(sent).toContain('不等全问完');
  expect(sent).toContain('propose_routine');
  expect(sent).not.toContain('岗位说明：\n');
  expect(tools(last(r))).toContain('set_role');
  await ask(r, undefined, '随便聊聊');
  expect(tools(last(r))).not.toContain('set_role');
});

it('bot 调 set_role：岗位写上、挑上技能，下一轮提示是岗位说明不再是访谈', async () => {
  const r = await boot({ consolidate: true });
  r.fake.openers = true;
  r.fake.plan.push({ text: OPENER });
  const bot = (await r.json('/api/bots', 'POST', { name: '记账' })).body as BotView;
  await waitFor(async () => (await r.replies(bot.conv)).length === 1, 10000);
  const role = '帮主人记账，每月 1 号出报表。';
  // 第二步是 set_role 里挑技能的那次模型调用。
  r.fake.plan.push({ toolCalls: [{ name: 'set_role', arguments: { role }, id: 'c1' }] }, { text: JSON.stringify(['多步派工']) }, { text: '记下了，现在交第一件活吗？' });
  await r.say('每月 1 号出报表', bot.conv);
  await waitFor(async () => (await r.replies(bot.conv)).length === 2, 10000);
  expect((await bots(r))[0]).toMatchObject({ role, skills: ['多步派工'] });
  await ask(r, bot.conv, '记一笔 30');
  expect(text(last(r))).toContain(`岗位说明：\n${role}`);
  expect(text(last(r))).not.toContain('还没定岗位说明');
});

it('给了岗位说明建：它也先开口', async () => {
  const r = await boot();
  r.fake.openers = true;
  r.fake.plan.push({ text: '[]' }, { text: '我先接这个月的账。' });
  const bot = (await r.json('/api/bots', 'POST', { name: '记账', role: '帮主人记账。' })).body as BotView;
  await waitFor(async () => (await r.replies(bot.conv)).length === 1, 10000);
  expect((await r.replies(bot.conv)).map((m) => m.text)).toEqual(['我先接这个月的账。']);
});

it('元的 create_bot 不带 role：新 bot 在自己的对话里先开口', async () => {
  const r = await boot();
  r.fake.openers = true;
  // 元的回话和新 bot 的到岗并发请求模型，按系统提示分。
  const shift = r.fake.plan.shift.bind(r.fake.plan);
  r.fake.plan.shift = () => last(r).includes('你现在是「记账」') ? { text: OPENER } : shift();
  r.fake.plan.push({ toolCalls: [{ name: 'create_bot', arguments: { name: '记账' }, id: 'c1' }] }, { text: '建好了' });
  await r.say('帮我建一个记账的 bot');
  await waitFor(async () => (await r.replies()).length === 1, 10000);
  const [bot] = await bots(r);
  expect(bot).toMatchObject({ name: '记账', role: '' });
  await waitFor(async () => (await r.replies(bot?.conv)).length === 1, 10000);
  expect((await r.replies(bot?.conv)).map((m) => m.text)).toEqual([OPENER]);
});
