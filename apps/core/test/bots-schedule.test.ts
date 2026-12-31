import Database from 'better-sqlite3';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import type { BotView, ScheduleView } from '@yuan/shared';
import { boot } from './conversations-rig.ts';
import type { Rig } from './conversations-rig.ts';
import { waitFor } from './helpers.ts';

type Wire = { messages: { role: string; content: unknown }[] };
const text = (body: string) => (JSON.parse(body) as Wire).messages.map((m) => typeof m.content === 'string' ? m.content : JSON.stringify(m.content)).join('\n');
const last = (r: Rig) => text(r.fake.requests.at(-1)?.body ?? '');
const call = (args: Record<string, unknown>) => ({ toolCalls: [{ name: 'schedule', arguments: args, id: `c-${Math.random()}` }] });
// 建 bot 不给技能会吃掉剧本里一条（挑技能那次调用），先垫一条空的。
const make = async (r: Rig, name: string) => { r.fake.plan.push({ text: '[]' }); return (await r.json('/api/bots', 'POST', { name, role: `${name}的岗位。` })).body as BotView; };
const ask = async (r: Rig, conv: string | undefined, say: string, steps: object[]) => {
  const before = (await r.replies(conv)).length;
  r.fake.plan.push(...steps);
  await r.say(say, conv);
  await waitFor(async () => (await r.replies(conv)).length === before + 1, 15000);
};
const list = async (r: Rig) => ((await r.json('/api/schedules')).body as { schedules: ScheduleView[] }).schedules;
const byName = async (r: Rig, name: string) => (await list(r)).find((s) => s.name === name);
const sends = (r: Rig) => r.sql<{ payload: string }>("SELECT payload FROM effects WHERE kind='channel_send' ORDER BY rowid").map((e) => JSON.parse(e.payload) as { via: string; text: string; proactive?: boolean });
const runs = (r: Rig, id: string) => r.sql<{ status: string; turn_id: string | null }>('SELECT status, turn_id FROM schedule_runs WHERE schedule_id=? ORDER BY rowid', id);
const settled = (r: Rig, id: string, n: number) => waitFor(() => { const x = runs(r, id); return x.length === n && x.every((y) => y.status !== 'running'); }, 15000);
const run = async (r: Rig, id: string, n: number) => { await r.json(`/api/schedules/${id}/run`, 'POST', {}); await settled(r, id, n); };
const due = (r: Rig, id: string) => { const db = new Database(join(r.dir, 'ledger.db')); try { db.prepare('UPDATE schedules SET next_at=? WHERE id=?').run(new Date(Date.now() - 2000).toISOString(), id); } finally { db.close(); } };
const viaTelegram = async (r: Rig) => expect((await r.json('/api/settings/notify/channels', 'PUT', { order: ['telegram'] })).status).toBe(200);
/** 建一个记账 bot 和它名下的一条定时。 */
const setup = async (r: Rig) => {
  const bot = await make(r, '记账');
  await ask(r, bot.conv, '每天九点出账', [call({ action: 'create', name: '记账晚报', cron: '0 21 * * *', prompt: '出今天的账' }), { text: '建好了' }]);
  const sched = await byName(r, '记账晚报');
  if (!sched) throw new Error('定时没建成');
  return { bot, sched };
};

it('在 bot 的对话里主人说一句，bot 调 schedule create：建到它这条对话名下', async () => {
  const r = await boot();
  const { bot, sched } = await setup(r);
  expect(sched.conv).toBe(bot.conv);
  expect(last(r)).toContain('建好了：记账晚报');
});

it('主线里元建定时带 bot：建到那个 bot 名下；没这个专岗不建；不带 bot 的归主线', async () => {
  const r = await boot();
  const bot = await make(r, '写作');
  await ask(r, undefined, '让写作每天早上写点东西', [call({ action: 'create', name: '写作早报', cron: '0 8 * * *', prompt: '写一段', bot: '写作' }), { text: '好' }]);
  expect(last(r)).toContain('建好了：写作早报，归「写作」');
  expect((await byName(r, '写作早报'))?.conv).toBe(bot.conv);
  const ops = await make(r, 'Ops');
  await ask(r, undefined, '让 ops 每天巡检', [call({ action: 'create', name: '巡检', cron: '0 9 * * *', prompt: '看一眼', bot: 'ops' }), { text: '好' }]);
  expect((await byName(r, '巡检'))?.conv).toBe(ops.conv);
  await ask(r, undefined, '让画画也来', [call({ action: 'create', name: '画画早报', cron: '0 8 * * *', prompt: 'x', bot: '画画' }), { text: '好' }]);
  expect(last(r)).toContain('没有叫 画画 的专岗。');
  expect(await byName(r, '画画早报')).toBeUndefined();
  await ask(r, undefined, '每天提醒喝水', [call({ action: 'create', name: '喝水', cron: '0 10 * * *', prompt: '提醒喝水' }), { text: '好' }]);
  expect((await byName(r, '喝水'))?.conv).toBeNull();
});

it('到点：bot 的对话多一轮回话，主线没有；运行记 sent 带 turn_id；提示里有定时场景话', async () => {
  const r = await boot();
  const { bot, sched } = await setup(r);
  const mainBefore = (await r.messages()).length;
  r.fake.plan.push({ text: '今天花了 30' });
  await run(r, sched.id, 1);
  expect((await r.replies(bot.conv)).at(-1)?.text).toBe('今天花了 30');
  expect((await r.messages()).length).toBe(mainBefore);
  expect(runs(r, sched.id)[0]).toMatchObject({ status: 'sent' });
  expect(runs(r, sched.id)[0]?.turn_id).toBeTruthy();
  expect(last(r)).toContain('定时到点了');
});

it('渠道是 telegram：发出的话署「记账：」、算主动；对话里那句不带前缀。渠道是 web 不发', async () => {
  const r = await boot();
  const { bot, sched } = await setup(r);
  r.fake.plan.push({ text: '今天花了 30' });
  await run(r, sched.id, 1);
  expect(sends(r)).toEqual([]);
  await viaTelegram(r);
  r.fake.plan.push({ text: '今天花了 50' });
  await run(r, sched.id, 2);
  expect(sends(r)).toMatchObject([{ via: 'telegram', text: '记账：今天花了 50', proactive: true }]);
  expect((await r.replies(bot.conv)).at(-1)?.text).toBe('今天花了 50');
});

it('bot 回 NO_REPLY：对话里没有新话、不发渠道，运行记 silent', async () => {
  const r = await boot();
  const { bot, sched } = await setup(r);
  await viaTelegram(r);
  const before = (await r.replies(bot.conv)).length;
  r.fake.plan.push({ text: 'NO_REPLY' });
  await run(r, sched.id, 1);
  expect(runs(r, sched.id)[0]).toMatchObject({ status: 'silent' });
  expect((await r.replies(bot.conv)).length).toBe(before);
  expect(sends(r)).toEqual([]);
});

it('模型失败：运行记 failed，渠道是 telegram 时失败那句也署「记账：」', async () => {
  const r = await boot();
  const { sched } = await setup(r);
  await viaTelegram(r);
  for (let i = 0; i < 8; i++) r.fake.plan.push({ status: 500 });
  await run(r, sched.id, 1);
  r.fake.plan.length = 0;
  expect(runs(r, sched.id)[0]).toMatchObject({ status: 'failed' });
  const out = sends(r);
  expect(out).toHaveLength(1);
  expect(out[0]).toMatchObject({ via: 'telegram' });
  expect(out[0]?.text.startsWith('记账：')).toBe(true);
});

it('主人在 bot 的对话里聊天的回话不发渠道，渠道是 telegram 也不发', async () => {
  const r = await boot();
  const { bot } = await setup(r);
  await viaTelegram(r);
  await ask(r, bot.conv, '记一笔', [{ text: '记上了' }]);
  expect(sends(r)).toEqual([]);
});

it('bot 退役后不列它的定时、到点不触发；恢复后又列出来、又能触发', async () => {
  const r = await boot();
  const { bot, sched } = await setup(r);
  expect((await r.json(`/api/bots/${bot.id}/retire`, 'POST', {})).status).toBe(204);
  expect(await byName(r, '记账晚报')).toBeUndefined();
  due(r, sched.id);
  // 定时器每秒一拍，「不触发」只能等几拍再看。
  await new Promise((res) => setTimeout(res, 2500));
  expect(runs(r, sched.id)).toEqual([]);
  r.fake.plan.push({ text: '补上今天的账' });
  expect((await r.json(`/api/archive/bot/${bot.id}/restore`, 'POST', {})).status).toBe(200);
  expect((await byName(r, '记账晚报'))?.conv).toBe(bot.conv);
  due(r, sched.id);
  await settled(r, sched.id, 1);
  expect(runs(r, sched.id)[0]).toMatchObject({ status: 'sent' });
  expect((await r.replies(bot.conv)).at(-1)?.text).toBe('补上今天的账');
});

it('bot 的 list 只有自己的、删不了别人的；元的 list 给 bot 的标 [名字]，元能删 bot 的', async () => {
  const r = await boot();
  const { bot } = await setup(r);
  await make(r, '写作');
  await ask(r, undefined, '写作早报', [call({ action: 'create', name: '写作早报', cron: '0 8 * * *', prompt: '写一段', bot: '写作' }), { text: '好' }]);
  await ask(r, undefined, '喝水', [call({ action: 'create', name: '喝水', cron: '0 10 * * *', prompt: '提醒喝水' }), { text: '好' }]);
  await ask(r, bot.conv, '看看日程', [call({ action: 'list' }), { text: '好' }]);
  const mine = last(r).split('看看日程').at(-1) ?? '';
  expect(mine).toContain('记账晚报');
  expect(mine).not.toContain('写作早报');
  expect(mine).not.toContain('喝水');
  for (const other of ['写作早报', '喝水']) {
    await ask(r, bot.conv, `删${other}`, [call({ action: 'delete', name: other }), { text: '好' }]);
    expect(last(r)).toContain(`没有叫 ${other} 的日程。`);
    expect(await byName(r, other)).toBeDefined();
  }
  await ask(r, undefined, '列一下', [call({ action: 'list' }), { text: '好' }]);
  const all = last(r).split('列一下').at(-1) ?? '';
  expect(all).toContain('[记账] 记账晚报');
  expect(all).toContain('[写作] 写作早报');
  await ask(r, undefined, '删写作早报', [call({ action: 'delete', name: '写作早报' }), { text: '好' }]);
  expect(await byName(r, '写作早报')).toBeUndefined();
});
