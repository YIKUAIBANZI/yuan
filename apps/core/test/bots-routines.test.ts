// 定时提议：专岗提一条，主人点添加、先跑一次、不用。看卡走到哪、日程建没建、什么话发到了渠道。
import { expect, it } from 'vitest';
import type { BotView, BotsResponse, RoutineProposal, ScheduleView } from '@yuan/shared';
import { assign, boot, botReqs, call, job, mainReqs, make, route, sends, text, toolsOf, viaTelegram, type Rig } from './bots-assign-rig.ts';
import type { FakeStep } from './fakes/fake-llm.ts';
import { boardClient, waitFor } from './helpers.ts';

const card = { name: '每日对账', cron: '0 21 * * *', prompt: '把今天的账对一遍，交一份差额清单，写在回话里。' };
const propose = (over: Partial<typeof card> = {}) => call('propose_routine', { ...card, ...over });
const create = (over: Record<string, unknown> = {}) => call('schedule', { action: 'create', ...card, ...over });

async function rig() {
  const r = await boot();
  const bot = await make(r);
  return { r, bot };
}
const replyCard = async (r: Rig, conv?: string) => (await r.replies(conv)).at(-1) as unknown as { text: string; routine_proposal?: RoutineProposal };
/** 主人在 conv 说一句，模型照 steps 走，等回话出来。 */
async function ask(r: Rig, conv: string | undefined, say: string, ...steps: FakeStep[]) {
  const before = (await r.replies(conv)).length;
  r.fake.plan.push(...steps);
  await r.say(say, conv);
  await waitFor(async () => (await r.replies(conv)).length === before + 1, 15000);
  return replyCard(r, conv);
}
const states = async (r: Rig) => ((await r.json('/api/bots')).body as BotsResponse).routines;
const schedules = async (r: Rig, conv: string) => ((await r.json('/api/schedules')).body as { schedules: ScheduleView[] }).schedules.filter((s) => s.conv === conv);
const act = (r: Rig, id: string, name: 'add' | 'reject' | 'try') => r.json(`/api/bots/routines/${id}/${name}`, 'POST', {});
/** 「先跑一次」回 202、没有正文，rig 的 json 读不了。 */
const tryIt = async (r: Rig, id: string) => (await boardClient(r.dir, r.core.port))(`/api/bots/routines/${id}/try`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
const seen = (r: Rig) => text(r.fake.requests.at(-1)?.body ?? '');

it('专岗提一条：这句回话下面带卡，卡是没定，还没有日程', async () => {
  const { r, bot } = await rig();
  const reply = await ask(r, bot.conv, '对一下账', propose(), { text: '以后每天对' });
  expect(reply.routine_proposal).toMatchObject(card);
  expect(await states(r)).toEqual([{ id: reply.routine_proposal?.id, state: 'open' }]);
  expect(await schedules(r, bot.conv)).toEqual([]);
});

it('点添加：日程建在它的对话里，名字、时间、那段话照卡上；再点一次回同一条，不多建', async () => {
  const { r, bot } = await rig();
  const id = (await ask(r, bot.conv, '对一下账', propose(), { text: '好' })).routine_proposal?.id as string;
  const first = await act(r, id, 'add');
  expect(first.status).toBe(200);
  const made = (first.body as { schedule_id: string }).schedule_id;
  expect(await schedules(r, bot.conv)).toMatchObject([{ id: made, ...card, kind: 'cron', conv: bot.conv }]);
  expect((await schedules(r, bot.conv))[0]?.next_at).toBeTruthy();
  expect(await states(r)).toEqual([{ id, state: 'added', schedule_id: made }]);
  expect(await act(r, id, 'add')).toEqual(first);
  expect(await schedules(r, bot.conv)).toHaveLength(1);
  expect((await act(r, id, 'reject')).status).toBe(409);
});

it('先跑一次：在它对话里照那段话跑一轮，回话下面接着带卡；只能一次、不建日程、不发渠道；添加以后到点照发', async () => {
  const { r, bot } = await rig();
  await viaTelegram(r);
  const proposal = (await ask(r, bot.conv, '对一下账', propose(), { text: '好' })).routine_proposal as RoutineProposal;
  r.fake.plan.push({ text: '差额 0' });
  expect((await tryIt(r, proposal.id)).status).toBe(202);
  await waitFor(async () => (await r.replies(bot.conv)).length === 2, 15000);
  expect(seen(r)).toContain(card.prompt);
  expect(await replyCard(r, bot.conv)).toMatchObject({ text: '差额 0', routine_proposal: proposal });
  expect(await states(r)).toEqual([{ id: proposal.id, state: 'open', tried: true }]);
  expect((await act(r, proposal.id, 'try')).status).toBe(409);
  expect(await schedules(r, bot.conv)).toEqual([]);
  expect(sends(r)).toEqual([]);
  expect(await r.messages()).toEqual([]);
  const id = ((await act(r, proposal.id, 'add')).body as { schedule_id: string }).schedule_id;
  r.fake.plan.push({ text: '差额 1' });
  await r.json(`/api/schedules/${id}/run`, 'POST', {});
  await waitFor(() => sends(r).length > 0, 15000);
  expect(sends(r)).toMatchObject([{ via: 'telegram', text: '记账：差额 1' }]);
  // 卡已经定了，到点那句下面不再带。
  expect((await replyCard(r, bot.conv)).routine_proposal).toBeUndefined();
});

it('点不用：不建日程；同名的再提被挡回去，岗位规矩里列着它别再提', async () => {
  const { r, bot } = await rig();
  const id = (await ask(r, bot.conv, '对一下账', propose(), { text: '好' })).routine_proposal?.id as string;
  expect((await act(r, id, 'reject')).status).toBe(204);
  expect((await act(r, id, 'reject')).status).toBe(204);
  expect((await act(r, id, 'add')).status).toBe(409);
  expect((await act(r, id, 'try')).status).toBe(409);
  const reply = await ask(r, bot.conv, '再对一下', propose(), { text: '好' });
  expect(reply.routine_proposal).toBeUndefined();
  expect(seen(r)).toContain('主人说过不用「每日对账」');
  expect(seen(r)).toContain('主人说过不用的（别再提）：每日对账');
  expect(await states(r)).toEqual([{ id, state: 'declined' }]);
  expect(await schedules(r, bot.conv)).toEqual([]);
});

it('又提一条：旧的让位，没定的只有新的这条', async () => {
  const { r, bot } = await rig();
  const old = (await ask(r, bot.conv, '对一下账', propose(), { text: '好' })).routine_proposal?.id as string;
  const next = (await ask(r, bot.conv, '每周也要', propose({ name: '每周对账', cron: '0 9 * * 1' }), { text: '换一条' })).routine_proposal?.id as string;
  expect(seen(r)).toContain('提了、主人还没点的：每日对账');
  expect(await states(r)).toEqual([{ id: old, state: 'replaced' }, { id: next, state: 'open' }]);
  expect((await act(r, old, 'add')).status).toBe(409);
  expect(await schedules(r, bot.conv)).toEqual([]);
});

it.each([['在专岗对话里说，它自己建', false], ['在主线说，元替它建', true]])('主人不点卡、嘴上说加上（%s）：同名日程建好，卡变成加了', async (_how, main) => {
  const { r, bot } = await rig();
  const id = (await ask(r, bot.conv, '对一下账', propose(), { text: '好' })).routine_proposal?.id as string;
  await ask(r, main ? undefined : bot.conv, '加上吧', create(main ? { bot: '记账' } : {}), { text: '加了' });
  const [made] = await schedules(r, bot.conv);
  expect(made).toMatchObject({ name: card.name });
  expect(await states(r)).toEqual([{ id, state: 'added', schedule_id: made?.id }]);
  expect(await act(r, id, 'add')).toEqual({ status: 200, body: { schedule_id: made?.id } });
  expect(await schedules(r, bot.conv)).toHaveLength(1);
});

it('cron 写坏了：工具回一句话，手上那条没定的不动、不多一条', async () => {
  const { r, bot } = await rig();
  const id = (await ask(r, bot.conv, '对一下账', propose(), { text: '好' })).routine_proposal?.id as string;
  const reply = await ask(r, bot.conv, '再提', propose({ name: '甲', cron: '99 21 * * *' }), propose({ name: '乙', cron: '0 0 21 * * *' }), propose({ name: '丙', cron: '@daily' }), { text: '没提成' });
  expect(seen(r).split('cron 写得不对').length - 1).toBe(3);
  expect(reply.routine_proposal).toBeUndefined();
  expect(await states(r)).toEqual([{ id, state: 'open' }]);
});

it('已经有同名日程：提不成；卡提了以后才冒出同名日程，点添加回 409', async () => {
  const { r, bot } = await rig();
  const id = (await ask(r, bot.conv, '对一下账', propose(), { text: '好' })).routine_proposal?.id as string;
  // 元在主线建了个同名的（不归这个专岗）：卡还开着。
  await ask(r, undefined, '每天提醒我对账', create(), { text: '建了' });
  expect(await states(r)).toEqual([{ id, state: 'open' }]);
  expect(await act(r, id, 'add')).toEqual({ status: 409, body: { error: '已经有叫「每日对账」的日程了' } });
  const reply = await ask(r, bot.conv, '再提', propose(), { text: '有了' });
  expect(seen(r)).toContain('已经有叫「每日对账」的日程了');
  expect(reply.routine_proposal).toBeUndefined();
  expect(await states(r)).toEqual([{ id, state: 'open' }]);
});

it('只有专岗能提：元的主线没有这个工具，元交给它的活那一轮也没有', async () => {
  const { r, bot } = await rig(); const R = route(r);
  R.bot('记账').push({ text: '在' });
  await r.say('在吗', bot.conv);
  await waitFor(async () => (await r.replies(bot.conv)).length === 1, 15000);
  expect(toolsOf(botReqs(r)[0]?.body ?? '')).toContain('propose_routine');
  R.main.push(assign(job), { text: '交给记账了' }, { text: '记账对完了' });
  R.bot('记账').push({ text: '对完了' });
  await r.say('让记账对一下账');
  await waitFor(() => botReqs(r).length === 2 && mainReqs(r).length >= 2, 15000);
  expect(toolsOf(botReqs(r)[1]?.body ?? '')).toContain('ask_yuan');
  expect(toolsOf(botReqs(r)[1]?.body ?? '')).not.toContain('propose_routine');
  expect(r.fake.requests.filter((q) => toolsOf(q.body).includes('assign_bot')).map((q) => toolsOf(q.body).includes('propose_routine'))).not.toContain(true);
});

it('专岗下面的旁聊里也能提，添加后日程归这个专岗', async () => {
  const { r, bot } = await rig();
  const side = await r.open({ kind: 'side', parent: bot.conv });
  const reply = await ask(r, side.id, '这活以后常有', propose(), { text: '好' });
  const id = reply.routine_proposal?.id as string;
  expect((await act(r, id, 'add')).status).toBe(200);
  expect(await schedules(r, bot.conv)).toMatchObject([{ name: card.name }]);
});

it('专岗归档以后：添加、先跑一次都回 409，什么都不建', async () => {
  const { r, bot } = await rig();
  const id = (await ask(r, bot.conv, '对一下账', propose(), { text: '好' })).routine_proposal?.id as string;
  expect((await r.json(`/api/bots/${(bot as BotView).id}/retire`, 'POST', {})).status).toBe(204);
  expect(await act(r, id, 'add')).toMatchObject({ status: 409 });
  expect(await act(r, id, 'try')).toMatchObject({ status: 409 });
  expect(await schedules(r, bot.conv)).toEqual([]);
  expect(await states(r)).toEqual([{ id, state: 'open' }]);
});
