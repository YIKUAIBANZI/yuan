// 元提议建 bot：提、点创建、点不用，和同名的几处边角。
import { expect, it } from 'vitest';
import type { BotProposal, BotView, ConversationView, ProposalState } from '@yuan/shared';
import { boot, call, mainReqs, toolsOf } from './bots-assign-rig.ts';
import type { Rig } from './bots-assign-rig.ts';
import { waitFor } from './helpers.ts';

type Listed = { bots: BotView[]; proposals: ProposalState[] };
const list = async (r: Rig) => (await r.json('/api/bots')).body as Listed;
const convs = async (r: Rig) => ((await r.json('/api/conversations')).body as { conversations: ConversationView[] }).conversations;
const propose = (name: string, over: Record<string, unknown> = {}) =>
  call('propose_bot', { name, role: `${name}：管${name}这类活。`, skills: [], reason: '主人常找我做', ...over });
const approve = (r: Rig, id: string) => r.json(`/api/bots/proposals/${id}/approve`, 'POST', {});
const reject = (r: Rig, id: string) => r.json(`/api/bots/proposals/${id}/reject`, 'POST', {});
const rows = (r: Rig, name: string) => r.sql<{ status: string }>('SELECT status FROM bots WHERE name = ?', name);

/** 主人说一句，元在这一轮调 propose_bot；返回发出来的那条消息。 */
async function ask(r: Rig, name: string, over: Record<string, unknown> = {}) {
  const before = (await r.replies()).length;
  r.fake.plan.push(propose(name, over), { text: '提了一个' });
  await r.say(`你觉得要不要设个${name}`);
  await waitFor(async () => (await r.replies()).length === before + 1, 10000);
  return (await r.replies()).at(-1) as unknown as { bot_proposal?: BotProposal };
}

it('元提议：这条消息带卡，提议是 open，bot 列表里没有它，也没有它的对话', async () => {
  const r = await boot();
  const before = await convs(r);
  const reply = await ask(r, '旅行');
  const card = reply.bot_proposal;
  expect(card).toMatchObject({ name: '旅行', role: '旅行：管旅行这类活。', skills: [] });
  const { bots, proposals } = await list(r);
  expect(bots).toEqual([]);
  expect(proposals).toEqual([{ id: card?.id, name: '旅行', state: 'open' }]);
  expect(r.sql<{ status: string }>("SELECT status FROM bots WHERE id = ?", card?.id)).toEqual([{ status: 'proposed' }]);
  expect(r.sql('SELECT 1 FROM conversations WHERE bot_id = ?', card?.id)).toEqual([]);
  expect(await convs(r)).toHaveLength(before.length);
});

it('点创建：200，提议变 created 带 conv，bot 和它的对话都有了；再点一次结果一样', async () => {
  const r = await boot();
  const id = (await ask(r, '旅行')).bot_proposal?.id as string;
  const first = await approve(r, id);
  expect(first.status).toBe(200);
  const bot = first.body as BotView;
  expect(bot).toMatchObject({ id, name: '旅行', role: '旅行：管旅行这类活。' });
  const { bots, proposals } = await list(r);
  expect(bots.map((b) => b.id)).toEqual([id]);
  expect(proposals).toEqual([{ id, name: '旅行', state: 'created', conv: bot.conv }]);
  expect((await convs(r)).find((c) => c.id === bot.conv)).toMatchObject({ kind: 'bot', bot: { id, name: '旅行' } });
  const again = await approve(r, id);
  expect(again).toEqual({ status: 200, body: bot });
  expect(rows(r, '旅行')).toHaveLength(1);
});

it('点创建：不存在的 id 是 404；和在岗 bot 重名是 409，提议还开着', async () => {
  const r = await boot();
  expect((await approve(r, 'bot-不存在')).status).toBe(404);
  expect((await reject(r, 'bot-不存在')).status).toBe(404);
  const id = (await ask(r, '旅行')).bot_proposal?.id as string;
  // 提议还开着时，有个在岗 bot 改名成了同名：点创建要被拦。
  r.fake.plan.push({ text: '[]' });
  const other = (await r.json('/api/bots', 'POST', { name: '记账', role: '帮主人记账。' })).body as BotView;
  expect((await r.json(`/api/bots/${other.id}`, 'PATCH', { name: '旅行' })).status).toBe(200);
  expect((await approve(r, id)).status).toBe(409);
  expect((await list(r)).proposals).toEqual([{ id, name: '旅行', state: 'open' }]);
  expect(r.sql('SELECT 1 FROM conversations WHERE bot_id = ?', id)).toEqual([]);
});

it('点不用：204，提议变 declined 没有 conv；下一轮元的提示里有「主人说过不用的」和这个名字', async () => {
  const r = await boot();
  const id = (await ask(r, '旅行')).bot_proposal?.id as string;
  expect((await reject(r, id)).status).toBe(204);
  const { bots, proposals } = await list(r);
  expect(bots).toEqual([]);
  expect(proposals).toEqual([{ id, name: '旅行', state: 'declined' }]);
  r.fake.plan.push({ text: '好' });
  const n = mainReqs(r).length;
  await r.say('随便聊聊');
  await waitFor(() => mainReqs(r).length > n, 10000);
  const sent = mainReqs(r).at(-1) ?? '';
  expect(sent).toContain('主人说过不用的');
  expect(sent).toContain('- 旅行：');
  expect(sent).not.toContain('已经提议、主人还没定的');
});

it('已「不用」的再点创建照常建；已建好的再点不用是 409', async () => {
  const r = await boot();
  const id = (await ask(r, '旅行')).bot_proposal?.id as string;
  await reject(r, id);
  expect((await reject(r, id)).status).toBe(204);
  const res = await approve(r, id);
  expect(res.status).toBe(200);
  expect((await list(r)).proposals).toMatchObject([{ id, state: 'created' }]);
  expect((await reject(r, id)).status).toBe(409);
  expect((await list(r)).bots.map((b) => b.id)).toEqual([id]);
});

it('建过又归档的提议再点创建是 409', async () => {
  const r = await boot();
  const id = (await ask(r, '旅行')).bot_proposal?.id as string;
  const bot = (await approve(r, id)).body as BotView;
  expect((await r.json(`/api/bots/${id}/retire`, 'POST', {})).status).toBe(204);
  expect((await approve(r, id)).status).toBe(409);
  expect((await list(r)).bots).toEqual([]);
  // 归档后卡上不再给入口。
  expect((await list(r)).proposals).toEqual([{ id, name: '旅行', state: 'created' }]);
  expect(bot.conv).toMatch(/^cnv-/);
});

it('同名的提议没定时再提：工具回错误，表里还是一行', async () => {
  const r = await boot();
  await ask(r, '旅行');
  const before = r.fake.requests.length;
  r.fake.plan.push(propose('旅行'), { text: '没提成' });
  await r.say('再提一个旅行的');
  await waitFor(() => r.fake.requests.length >= before + 2, 10000);
  const result = mainReqs(r).at(-1) ?? '';
  expect(result).toContain('已经提过了');
  expect(rows(r, '旅行')).toEqual([{ status: 'proposed' }]);
  expect((await list(r)).proposals).toHaveLength(1);
});

it('有没定的提议时元调 create_bot 同名：提议转正，同名只有一行，提议变 created', async () => {
  const r = await boot();
  const id = (await ask(r, '旅行')).bot_proposal?.id as string;
  const before = (await r.replies()).length;
  r.fake.plan.push(call('create_bot', { name: '旅行', role: '订行程、查机票。', skills: [] }), { text: '建好了' });
  await r.say('就建旅行那个吧');
  await waitFor(async () => (await r.replies()).length === before + 1, 10000);
  expect(rows(r, '旅行')).toEqual([{ status: 'live' }]);
  const { bots, proposals } = await list(r);
  expect(bots).toMatchObject([{ id, name: '旅行', role: '订行程、查机票。' }]);
  expect(proposals).toEqual([{ id, name: '旅行', state: 'created', conv: bots[0]?.conv }]);
});

it('bot 自己的对话里没有 propose_bot，主线有', async () => {
  const r = await boot();
  r.fake.plan.push({ text: '[]' });
  const bot = (await r.json('/api/bots', 'POST', { name: '记账', role: '帮主人记账。' })).body as BotView;
  r.fake.plan.push({ text: '记上了' });
  await r.say('记一笔', bot.conv);
  await waitFor(async () => (await r.replies(bot.conv)).length === 1, 10000);
  expect(toolsOf(r.fake.requests.at(-1)?.body ?? '')).not.toContain('propose_bot');
  r.fake.plan.push({ text: '好' });
  await r.say('随便聊聊');
  await waitFor(async () => (await r.replies()).length === 1, 10000);
  expect(toolsOf(r.fake.requests.at(-1)?.body ?? '')).toContain('propose_bot');
});
