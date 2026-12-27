// 元应主人的话开旁聊：主线、bot 的对话里开，旁聊里不给，参数不对不开，开了读回来带 opened。
import { expect, it } from 'vitest';
import type { ConversationView } from '@yuan/shared';
import { boot, isBot, make, text, toolsOf, type Rig } from './bots-assign-rig.ts';
import { waitFor } from './helpers.ts';

type Reply = { text: string; opened?: { conv: string; title: string } };
const open = (title: string, about: string, id = 'c1') => ({ name: 'open_side', arguments: { title, about }, id });
// 调工具的那一步要写 text: ''，不然假模型会多吐一句「本地回复」。
const step = (...calls: ReturnType<typeof open>[]) => ({ text: '', toolCalls: calls });
const sides = (r: Rig) => r.sql<{ id: string; parent: string; title: string; seed: string | null }>("SELECT id,parent_id AS parent,title,seed FROM conversations WHERE kind='side' ORDER BY rowid");
const ask = async (r: Rig, say: string, conv?: string) => {
  const before = (await r.replies(conv)).length;
  await r.say(say, conv);
  await waitFor(async () => (await r.replies(conv)).length === before + 1, 10000);
  return (await r.replies(conv)).at(-1) as unknown as Reply;
};
// 找带工具表的那条请求：建 bot 挑技能之类的请求没有 tools。
const lastWithTools = (r: Rig, pick: (body: string) => boolean = () => true) => r.fake.requests.filter((q) => toolsOf(q.body).length > 0 && pick(q.body)).at(-1)?.body ?? '';

it('主线里开：多一条挂在主线的旁聊，名字是元起的，种子有主人前面的原话和要说的事，回话带 opened，没有来话没起轮', async () => {
  const r = await boot();
  r.fake.plan.push({ text: '先记着' });
  await ask(r, '我最近在纠结换房子');
  r.fake.plan.push(step(open('换房子', '想聊要不要搬去杭州')), { text: '开了一条' });
  const reply = await ask(r, '另开一条聊换房子吧');
  const [side] = sides(r);
  expect(sides(r)).toHaveLength(1);
  expect(side).toMatchObject({ parent: 'main', title: '换房子' });
  expect(side?.seed).toContain('主人要在这里说的那件事：\n想聊要不要搬去杭州');
  expect(side?.seed).toContain('我最近在纠结换房子');
  expect(reply.opened).toEqual({ conv: side?.id, title: '换房子' });
  expect(r.sql('SELECT 1 FROM inbound WHERE conv=?', side?.id)).toEqual([]);
  expect(r.sql('SELECT 1 FROM turns WHERE conv=?', side?.id)).toEqual([]);
});

it('开出来的旁聊：/api/conversations 里有、名字对，主线读回来的那条话带 opened', async () => {
  const r = await boot();
  r.fake.plan.push(step(open('旅行', '聊五一去哪')), { text: '好了' });
  await ask(r, '开一条聊旅行');
  const side = sides(r)[0];
  const list = ((await r.json('/api/conversations')).body as { conversations: ConversationView[] }).conversations;
  expect(list.find((c) => c.id === side?.id)).toMatchObject({ kind: 'side', parent: 'main', title: '旅行' });
  const msg = (await r.replies()).at(-1) as unknown as Reply;
  expect(msg.opened).toEqual({ conv: side?.id, title: '旅行' });
});

it('主人之后在这条旁聊里说话：元那一轮的提示里看得到 about', async () => {
  const r = await boot();
  r.fake.plan.push(step(open('旅行', '聊五一去哪、预算三千')), { text: '好了' });
  await ask(r, '开一条聊旅行');
  const side = sides(r)[0]?.id ?? '';
  r.fake.plan.push({ text: '来吧' });
  await ask(r, '我们开始', side);
  expect(text(r.fake.requests.at(-1)?.body ?? '')).toContain('聊五一去哪、预算三千');
});

it('一轮里调两次：两条旁聊都开了，回话的 opened 是后一条', async () => {
  const r = await boot();
  r.fake.plan.push(step(open('甲', '聊甲', 'c1'), open('乙', '聊乙', 'c2')), { text: '开了两条' });
  const reply = await ask(r, '开两条，一条甲一条乙');
  const rows = sides(r);
  expect(rows.map((s) => s.title)).toEqual(['甲', '乙']);
  expect(reply.opened).toEqual({ conv: rows[1]?.id, title: '乙' });
});

it('参数不对（缺 about、title 超 20 字）：工具回错，没开出旁聊', async () => {
  const r = await boot();
  r.fake.plan.push({ text: '', toolCalls: [{ name: 'open_side', arguments: { title: '只有名字' }, id: 'c1' }] }, { text: '没开成' });
  const first = await ask(r, '开一条');
  expect(text(r.fake.requests.at(-1)?.body ?? '')).toContain('about: missing');
  r.fake.plan.push(step(open('这个名字实在是太长了长到超过了二十个字的上限啊', '聊点事')), { text: '还是没开成' });
  const second = await ask(r, '再开一条');
  expect(text(r.fake.requests.at(-1)?.body ?? '')).toContain('要 title 和 about');
  expect(sides(r)).toEqual([]);
  expect(first.opened).toBeUndefined();
  expect(second.opened).toBeUndefined();
});

it('bot 自己的对话里开：旁聊挂在 bot 的对话下面，回话带 opened', async () => {
  const r = await boot();
  const bot = await make(r);
  r.fake.plan.push(step(open('对账细节', '聊十一月差的那笔')), { text: '开了' });
  const reply = await ask(r, '另开一条聊对账细节', bot.conv);
  const [side] = sides(r);
  expect(sides(r)).toHaveLength(1);
  expect(side).toMatchObject({ parent: bot.conv, title: '对账细节' });
  expect(side?.seed).toContain('聊十一月差的那笔');
  expect(reply.opened).toEqual({ conv: side?.id, title: '对账细节' });
  expect(await r.replies()).toEqual([]);
});

it('旁聊里没有 open_side：主线下的、bot 下的都没有；主线和 bot 自己的对话有', async () => {
  const r = await boot();
  const bot = await make(r);
  r.fake.plan.push({ text: '主线答' });
  await ask(r, '随便聊聊');
  expect(toolsOf(lastWithTools(r))).toContain('open_side');
  r.fake.plan.push({ text: '好' });
  await ask(r, '记一笔', bot.conv);
  expect(toolsOf(lastWithTools(r, isBot('记账')))).toContain('open_side');

  const mainSide = await r.open({ kind: 'side', parent: 'main' });
  r.fake.plan.push({ text: '旁聊答' });
  await ask(r, '旁聊里说话', mainSide.id);
  const mainSideTools = toolsOf(lastWithTools(r));
  expect(mainSideTools.length).toBeGreaterThan(0);
  expect(mainSideTools).not.toContain('open_side');

  const botSide = await r.open({ kind: 'side', parent: bot.conv });
  r.fake.plan.push({ text: 'bot 旁聊答' });
  await ask(r, 'bot 旁聊里说话', botSide.id);
  const botSideTools = toolsOf(lastWithTools(r, isBot('记账')));
  expect(botSideTools.length).toBeGreaterThan(0);
  expect(botSideTools).not.toContain('open_side');
});
