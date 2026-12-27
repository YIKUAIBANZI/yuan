// 主人一句话换 bot 的模型，整轮走：元那几轮和 bot 那几轮各调一次，元交来的活那一轮被拦。真 core + 假模型。
import { expect, it } from 'vitest';
import type { BotView } from '@yuan/shared';
import { assign, boot, botReqs, call, isMain, job, make, route, toolsOf, until } from './bots-assign-rig.ts';
import { waitFor } from './helpers.ts';

const brainOf = async (r: Awaited<ReturnType<typeof boot>>, id: string) => ((await r.json('/api/bots')).body as { bots: BotView[] }).bots.find((b) => b.id === id)?.brain;
const picked = { brain: 'deepseek', model: null, effort: null };

it('主人在元的对话里说话，元调 set_bot_model：那个 bot 的模型变了，元这一轮的工具表里有它', async () => {
  const r = await boot(); const R = route(r);
  const bot = await make(r, '研究员');
  R.main.push(call('set_bot_model', { bot: '研究员', brain: 'deepseek' }), { text: '换好了' });
  await r.say('让研究员用 deepseek');
  await waitFor(async () => !!(await brainOf(r, bot.id)), 15000);
  expect(await brainOf(r, bot.id)).toEqual(picked);
  expect(r.fake.requests.filter((q) => isMain(q.body)).every((q) => toolsOf(q.body).includes('set_bot_model'))).toBe(true);
});

it('主人在 bot 的对话里说话，bot 调 set_bot_model：换的是它自己', async () => {
  const r = await boot(); const R = route(r);
  const bot = await make(r, '研究员');
  const other = await make(r, '记账');
  R.bot('研究员').push(call('set_bot_model', { brain: 'deepseek' }), { text: '换好了' });
  await r.say('你换成 deepseek', bot.conv);
  await waitFor(async () => !!(await brainOf(r, bot.id)), 15000);
  expect(await brainOf(r, bot.id)).toEqual(picked);
  expect(await brainOf(r, other.id)).toBeNull();
  expect(botReqs(r, '研究员').every((q) => toolsOf(q.body).includes('set_bot_model'))).toBe(true);
});

it('bot 做元交来的活那一轮换不了模型', async () => {
  const r = await boot(); const R = route(r);
  const bot = await make(r);
  R.main.push(assign(job), { text: '交了' });
  R.bot('记账').push(call('set_bot_model', { brain: 'deepseek' }), { text: '对完了' });
  await r.say('让记账对账');
  await until(r, (t) => t.status === 'completed');
  expect(botReqs(r).some((q) => toolsOf(q.body).includes('set_bot_model'))).toBe(false);
  expect(await brainOf(r, bot.id)).toBeNull();
});
