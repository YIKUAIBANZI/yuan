// 回头看起的那一轮和它的开关：真 core + 假模型。看主人看得见的：谁开口、能不能动手、发不发渠道、晨报带不带、开关谁能改。
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { expect, it } from 'vitest';
import type { BotView, PulseView } from '@yuan/shared';
import { boot, botReqs, call, isBot, mainReqs, make, route, sends, text, viaTelegram, type Rig } from './bots-assign-rig.ts';
import type { FakeStep } from './fakes/fake-llm.ts';
import { boardClient, waitFor } from './helpers.ts';

const BLOCKED = '回头看这一轮主人还没说话';
const NAME = '记账';
const pick = JSON.stringify({ pick: { about: 'A1', kind: 'unfinished', title: '对账', point: '差额清单还没交' } });

/** 主人昨天让它做过一件事（动了手），现在可以回头看了。 */
async function rig() {
  const r = await boot();
  const bot = await make(r, NAME);
  await ask(r, bot.conv, '把账对一下', call('write_file', { path: join(r.dir, 'workspace', '账.txt'), content: 'x' }), { text: '对了一半' });
  return { r, bot };
}
async function ask(r: Rig, conv: string | undefined, say: string, ...steps: FakeStep[]) {
  const before = (await r.replies(conv)).length;
  r.fake.plan.push(...steps);
  await r.say(say, conv);
  await waitFor(async () => (await r.replies(conv)).length > before, 15000);
  if (conv) await r.idle(conv);
}
const view = async (r: Rig, id: string) => ((await r.json('/api/bots')).body as { bots: BotView[] }).bots.find((b) => b.id === id) as BotView;
/** 点「现在看一眼」，等起的那一轮收尾。 */
async function look(r: Rig, bot: BotView, ...steps: FakeStep[]) {
  r.fake.plan.push({ text: pick }, ...steps);
  const res = await r.json(`/api/bots/${bot.id}/pulse/run`, 'POST', {});
  expect(res.status).toBe(200);
  await waitFor(async () => !!(await view(r, bot.id)).pulse.runs[0]?.outcome, 15000);
  return res.body as BotView;
}
const said = async (r: Rig, conv?: string) => (await r.replies(conv)).map((m) => m.text);
const last = (r: Rig) => text(botReqs(r, NAME).at(-1)?.body ?? '');

it('现在看一眼：不管开关和钟点，在它对话里开口；不进主线、不发渠道，元那一拍的数不动；不认识的 404', async () => {
  const { r, bot } = await rig();
  await viaTelegram(r);
  await r.json(`/api/bots/${bot.id}`, 'PATCH', { pulse: false });
  const before = (await r.json('/api/pulse')).body as PulseView;
  const res = await look(r, bot, { text: '清单还没交，要现在出吗' });
  expect(res.pulse.runs).toMatchObject([{ kind: 'follow', title: '对账' }]);
  expect(await said(r, bot.conv)).toEqual(['对了一半', '清单还没交，要现在出吗']);
  expect(await r.messages()).toEqual([]);
  expect(sends(r)).toEqual([]);
  expect((await r.json('/api/pulse')).body).toMatchObject({ today: before.today, last_at: before.last_at });
  expect((await r.json('/api/bots/bot-nope/pulse/run', 'POST', {})).status).toBe(404);
});

it('那一轮只能看和说：动手被拦下并给出理由；主人回话那一轮照常能动手', async () => {
  const { r, bot } = await rig();
  const touched = join(r.dir, 'workspace', 'touched'); const file = join(r.dir, 'workspace', '偷写.txt');
  await look(r, bot, call('bash', { command: `touch ${touched}` }), call('write_file', { path: file, content: 'x' }), call('set_bot_pulse', { on: false }), { text: '清单还没交' });
  expect(last(r).split(BLOCKED).length - 1).toBe(2);
  expect(last(r)).toContain('只有主人发话的这一轮能开关专岗的主动');
  expect([existsSync(touched), existsSync(file), (await view(r, bot.id)).pulse.enabled]).toEqual([false, false, true]);
  await ask(r, bot.conv, '出吧', call('write_file', { path: file, content: 'x' }), { text: '出好了' });
  expect(existsSync(file)).toBe(true);
});

it('核实完没什么可说，回 NO_REPLY：对话里不多一个字', async () => {
  const { r, bot } = await rig();
  await look(r, bot, { text: 'NO_REPLY' });
  expect((await view(r, bot.id)).pulse.runs).toMatchObject([{ outcome: 'silent' }]);
  expect(await said(r, bot.conv)).toEqual(['对了一半']);
});

it('那一轮模型挂了：过后主人来说话，它只答这句，不把旧的回头看翻出来', async () => {
  const { r, bot } = await rig();
  await look(r, bot, { status: 401 });
  expect((await view(r, bot.id)).pulse.runs).toMatchObject([{ outcome: 'failed' }]);
  await r.json('/api/brain/chain', 'PUT', { chain: ['deepseek'] });
  await ask(r, bot.conv, '在吗', { text: '在' });
  await r.idle(bot.conv);
  expect(await said(r, bot.conv)).toEqual(['对了一半', '在']);
});

it('晨报带一句回头看说了、主人还没回的；主人回过就不带', async () => {
  const { r, bot } = await rig();
  await look(r, bot, { text: '清单还没交，要现在出吗' });
  const listed = async () => {
    const before = mainReqs(r).length;
    r.fake.plan.push({ text: '早' });
    await r.json('/api/schedules/sch-morning/run', 'POST', {});
    await waitFor(() => mainReqs(r).length > before, 15000);
    await waitFor(() => r.sql("SELECT 1 FROM schedule_runs WHERE status='running'").length === 0, 15000);
    return /<yuan_data kind="follows">\n([^\n]*)\n/.exec(mainReqs(r).at(-1) ?? '')?.[1] ?? null;
  };
  expect(await listed()).toBe('记账：对账');
  // 来话时刻只记到秒：隔过一秒，才算在回头看之后回的。
  await delay(1100);
  await ask(r, bot.conv, '先放着', { text: '好' });
  expect(await listed()).toBeNull();
});

it('看板上关了再开：资料里跟着变，推 bots.changed', async () => {
  const { r, bot } = await rig();
  expect(bot.pulse.enabled).toBe(true);
  const ctl = new AbortController();
  const client = await boardClient(r.dir, r.core.port);
  const reader = (await client('/api/stream', { signal: ctl.signal })).body?.getReader();
  let seen = '';
  const pump = (async () => { for (;;) { const c = await reader?.read(); if (!c || c.done) return; seen += new TextDecoder().decode(c.value); } })().catch(() => {});
  for (const on of [false, true]) {
    seen = '';
    await r.json(`/api/bots/${bot.id}`, 'PATCH', { pulse: on });
    expect((await view(r, bot.id)).pulse.enabled).toBe(on);
    await waitFor(() => seen.includes('bots.changed'), 15000);
  }
  ctl.abort(); await pump;
});

it('set_bot_pulse：元按名字关，专岗自己开回来；它定时到点的那一轮改不了', async () => {
  const { r, bot } = await rig();
  const { main, bot: script } = route(r);
  main.push(call('set_bot_pulse', { bot: NAME, on: false }), { text: '关了' });
  await r.say('让记账别主动找我');
  await waitFor(async () => (await said(r)).includes('关了'), 15000);
  expect((await view(r, bot.id)).pulse.enabled).toBe(false);
  script(NAME).push(call('set_bot_pulse', { on: true }), { text: '开了' }, call('schedule', { action: 'create', name: '每日对账', cron: '0 21 * * *', prompt: '对账' }), { text: '定好了' });
  await r.say('可以主动找我了', bot.conv);
  await waitFor(async () => (await said(r, bot.conv)).includes('开了'), 15000);
  expect((await view(r, bot.id)).pulse.enabled).toBe(true);
  await r.idle(bot.conv);
  await r.say('每天九点对账', bot.conv);
  await waitFor(async () => (await said(r, bot.conv)).includes('定好了'), 15000);
  await r.idle(bot.conv);
  const id = r.sql<{ id: string }>('SELECT id FROM schedules WHERE conv=?', bot.conv)[0]?.id as string;
  script(NAME).push(call('set_bot_pulse', { on: false }), { text: '对完了' });
  await r.json(`/api/schedules/${id}/run`, 'POST', {});
  await waitFor(async () => (await said(r, bot.conv)).includes('对完了'), 15000);
  expect((await view(r, bot.id)).pulse.enabled).toBe(true);
  expect(text(r.fake.requests.filter((q) => isBot(NAME)(q.body)).at(-1)?.body ?? '')).toContain('只有主人发话的这一轮能开关专岗的主动');
});
