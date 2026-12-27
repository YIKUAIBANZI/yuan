// read_activity：元看得到自己和每个 bot 的，bot 只看得到自己的。
import { expect, it } from 'vitest';
import type { ActivitiesResponse } from '@yuan/shared';
import { assign, boot, botReqs, call, job, mainReqs, make, replied, route, toolsOf, until } from './bots-assign-rig.ts';
import type { Rig } from './bots-assign-rig.ts';
import { present } from './helpers.ts';

type Wire = { messages: { role: string; content: unknown }[] };
const toolTexts = (body: string) => (JSON.parse(body) as Wire).messages.filter((m) => m.role === 'tool').map((m) => JSON.stringify(m.content));
const first = async (r: Rig, conv: string) => present(((await r.json(`/api/activities?conv=${conv}`)).body as ActivitiesResponse).items[0]).id;

const setup = async () => {
  const r = await boot(); const R = route(r);
  const bot = await make(r);
  R.main.push(call('bash', { command: 'echo yuan-only-step' }), { text: '主线好了' });
  await r.say('元自己的秘密差事'); await replied(r, '主线好了'); await r.idle('main');
  R.bot('记账').push(call('bash', { command: 'echo bot-step' }), { text: '记账好了' });
  await r.say('记账自己的差事', bot.conv); await replied(r, '记账好了', bot.conv); await r.idle(bot.conv);
  return { r, R, bot, mainId: await first(r, 'main'), botId: await first(r, bot.conv) };
};

it('bot 看不到元的：按 which 列、给元那件的号、点名要元的，都拿不到', async () => {
  const { r, R, bot, mainId, botId } = await setup();
  R.bot('记账').push(call('read_activity', { which: 'all' }), call('read_activity', { which: 'all', id: mainId }),
    call('read_activity', { which: 'all', bot: '元' }), call('read_activity', { which: 'all', id: botId }), { text: '看完了' });
  await r.say('复盘一下', bot.conv); await replied(r, '看完了', bot.conv);
  const [all, byId, byName, own] = toolTexts(present(botReqs(r).at(-1)).body).slice(-4);
  expect(all).toContain('记账好了');
  expect(byId).toContain('没有这件事');
  for (const t of [all, byId, byName]) { expect(t).not.toContain('秘密差事'); expect(t).not.toContain('主线好了'); expect(t).not.toContain('yuan-only-step'); }
  expect(own).toContain('bot-step');
});

it('元看得到 bot 的列表和某一件的步骤', async () => {
  const { r, R, botId } = await setup();
  R.main.push(call('read_activity', { which: 'all', bot: '记账' }), call('read_activity', { which: 'all', id: botId }), { text: '看完了' });
  await r.say('看看记账做了什么'); await replied(r, '看完了');
  const seen = present(mainReqs(r).at(-1));
  expect(seen).toContain('记账自己的差事');
  expect(seen).toContain('bot-step');
});

it('bot 做交来的活那一轮没有这个工具', async () => {
  const r = await boot(); const R = route(r);
  await make(r);
  R.main.push(assign(job), { text: '交了' }, { text: '对完了' });
  R.bot('记账').push({ text: '对完了' });
  await r.say('让记账对账');
  await until(r, (t) => t.status === 'completed');
  expect(toolsOf(present(botReqs(r)[0]).body)).not.toContain('read_activity');
});
