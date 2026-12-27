import { expect, it } from 'vitest';
import type { ArchiveResponse, BotView, ConversationView } from '@yuan/shared';
import { boot } from './conversations-rig.ts';
import type { Rig } from './conversations-rig.ts';

const listed = async (r: Rig) => ((await r.json('/api/conversations')).body as { conversations: ConversationView[] }).conversations;
const make = async (r: Rig, name: string, role = `${name}的岗位说明。`) => (await r.json('/api/bots', 'POST', { name, role })).body as BotView;
const bots = async (r: Rig) => ((await r.json('/api/bots')).body as { bots: BotView[] }).bots;
const archive = async (r: Rig) => (await r.json('/api/archive')).body as ArchiveResponse;

it('建 bot 返回 201 和它那条对话，左栏上区最后多一行，bot 列表里有它', async () => {
  const r = await boot();
  const before = await listed(r);
  const res = await r.json('/api/bots', 'POST', { name: '记账', role: '帮主人记账。' });
  expect(res.status).toBe(201);
  const bot = res.body as BotView;
  expect(bot).toMatchObject({ name: '记账', role: '帮主人记账。', skills: [], worker: null });
  expect(bot.conv).toMatch(/^cnv-/);
  const rows = await listed(r);
  expect(rows).toHaveLength(before.length + 1);
  const row = rows.find((c) => c.id === bot.conv);
  expect(row).toMatchObject({ kind: 'bot', title: '记账', pinned: true, bot: { id: bot.id, name: '记账' } });
  const pinned = rows.filter((c) => c.pinned);
  expect(pinned.at(-1)?.id).toBe(bot.conv);
  expect((await bots(r)).map((b) => b.id)).toEqual([bot.id]);
});

it('名字为空是 400，重名是 409', async () => {
  const r = await boot();
  expect((await r.json('/api/bots', 'POST', { name: '', role: '岗位' })).status).toBe(400);
  await make(r, '记账');
  expect((await r.json('/api/bots', 'POST', { name: '记账', role: '另一份' })).status).toBe(409);
  expect(await bots(r)).toHaveLength(1);
});

it('手动建时挑技能：只留技能库里有的名字', async () => {
  const r = await boot({ consolidate: true });
  r.fake.plan.push({ text: JSON.stringify(['多步派工', '不存在的技能']) });
  const bot = await make(r, '拆活', '把大活拆成几步派下去。');
  expect(bot.skills).toEqual(['多步派工']);
});

it('挑技能的回答不是技能名数组时，技能为空，bot 照样建成', async () => {
  const r = await boot({ consolidate: true });
  r.fake.plan.push({ text: '不用挑，都行' });
  const res = await r.json('/api/bots', 'POST', { name: '拆活', role: '把大活拆成几步派下去。' });
  expect(res.status).toBe(201);
  expect((res.body as BotView).skills).toEqual([]);
});

it('改 bot：名字、岗位说明、技能、默认工人；技能库里没有的名字丢掉', async () => {
  const r = await boot({ workers: true });
  const bot = await make(r, '记账');
  const res = await r.json(`/api/bots/${bot.id}`, 'PATCH', { name: '会计', role: '管账。', skills: ['多步派工', '没有这个'], worker: 'claude-code' });
  expect(res.status).toBe(200);
  expect(res.body).toMatchObject({ id: bot.id, name: '会计', role: '管账。', skills: ['多步派工'], worker: 'claude-code' });
  expect((await listed(r)).find((c) => c.id === bot.conv)?.title).toBe('会计');
  const cleared = await r.json(`/api/bots/${bot.id}`, 'PATCH', { worker: null });
  expect((cleared.body as BotView).worker).toBeNull();
});

it('改 bot：不认识的工人是 400，改成别人的名字是 409', async () => {
  const r = await boot();
  const bot = await make(r, '记账');
  await make(r, '写作');
  expect((await r.json(`/api/bots/${bot.id}`, 'PATCH', { worker: 'nope' })).status).toBe(400);
  expect((await r.json(`/api/bots/${bot.id}`, 'PATCH', { name: '写作' })).status).toBe(409);
  expect((await bots(r)).find((b) => b.id === bot.id)).toMatchObject({ name: '记账', worker: null });
});

it('在 bot 的对话上改标题就是改 bot 的名字，重名 409；不能取消置顶；位置能挪', async () => {
  const r = await boot();
  const a = await make(r, '记账');
  const b = await make(r, '写作');
  expect((await r.json(`/api/conversations/${b.conv}`, 'PATCH', { title: '记账' })).status).toBe(409);
  expect((await r.json(`/api/conversations/${b.conv}`, 'PATCH', { title: '写手' })).status).toBe(200);
  expect((await bots(r)).find((x) => x.id === b.id)?.name).toBe('写手');
  expect((await r.json(`/api/conversations/${a.conv}`, 'PATCH', { pinned: false })).status).toBe(400);
  expect((await listed(r)).find((c) => c.id === a.conv)?.pinned).toBe(true);
  expect((await r.json(`/api/conversations/${a.conv}`, 'PATCH', { position: 0 })).status).toBe(200);
});

it('退役：bot 和它的旁聊一起从列表和左栏消失，归档页多一组 bot', async () => {
  const r = await boot();
  const bot = await make(r, '记账');
  const side = await r.open({ kind: 'side', parent: bot.conv });
  expect((await r.json(`/api/bots/${bot.id}/retire`, 'POST', {})).status).toBe(204);
  expect(await bots(r)).toEqual([]);
  const ids = (await listed(r)).map((c) => c.id);
  expect(ids).not.toContain(bot.conv);
  expect(ids).not.toContain(side.id);
  const group = (await archive(r)).groups.find((g) => g.kind === 'bot');
  expect(group?.items).toMatchObject([{ id: bot.id, title: '记账', agent: '记账' }]);
  expect((await archive(r)).groups.find((g) => g.kind === 'side')).toBeUndefined();
});

it('归档 bot 的对话等于退役', async () => {
  const r = await boot();
  const bot = await make(r, '记账');
  expect((await r.json(`/api/conversations/${bot.conv}/archive`, 'POST', {})).status).toBe(204);
  expect(await bots(r)).toEqual([]);
  expect((await archive(r)).groups.find((g) => g.kind === 'bot')?.items.map((i) => i.id)).toEqual([bot.id]);
});

it('恢复：bot、它的对话和旁聊都回来；名字被占了是 409，腾出来再恢复', async () => {
  const r = await boot();
  const bot = await make(r, '记账');
  const side = await r.open({ kind: 'side', parent: bot.conv });
  await r.json(`/api/bots/${bot.id}/retire`, 'POST', {});
  const clash = await make(r, '记账', '另一个');
  expect((await r.json(`/api/archive/bot/${bot.id}/restore`, 'POST', {})).status).toBe(409);
  expect((await archive(r)).groups.find((g) => g.kind === 'bot')?.items).toHaveLength(1);
  await r.json(`/api/bots/${clash.id}/retire`, 'POST', {});
  expect((await r.json(`/api/archive/bot/${bot.id}/restore`, 'POST', {})).status).toBe(200);
  expect((await bots(r)).map((b) => b.id)).toEqual([bot.id]);
  const rows = await listed(r);
  expect(rows.find((c) => c.id === bot.conv)).toMatchObject({ kind: 'bot', pinned: true, bot: { name: '记账' } });
  expect(rows.map((c) => c.id)).toContain(side.id);
  expect((await archive(r)).groups.find((g) => g.kind === 'bot')?.items.map((i) => i.id)).toEqual([clash.id]);
});
