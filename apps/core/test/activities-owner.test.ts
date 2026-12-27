// 归谁：bot 的对话和它的旁聊归这个 bot，元的主线和旁聊归元，两边不串。
import { expect, it } from 'vitest';
import type { ActivitiesResponse, ActivityDetail } from '@yuan/shared';
import { boot, call, make, replied, route } from './bots-assign-rig.ts';
import { present } from './helpers.ts';

it('主线、元的旁聊、bot、bot 的旁聊各归各的', async () => {
  const r = await boot(); const R = route(r);
  const bot = await make(r);
  const mainSide = await r.open({ kind: 'side', parent: 'main' });
  const botSide = await r.open({ kind: 'side', parent: bot.conv });
  const work = async (queue: typeof R.main, say: string, conv?: string) => {
    queue.push(call('bash', { command: 'echo ok' }), { text: `${say}好了` });
    await r.say(say, conv); await replied(r, `${say}好了`, conv); await r.idle(conv ?? 'main');
  };
  await work(R.main, '主线的事');
  await work(R.main, '元旁聊的事', mainSide.id);
  await work(R.bot('记账'), '记账的事', bot.conv);
  await work(R.bot('记账'), '记账旁聊的事', botSide.id);

  // 没模型时标题都是步骤汇总，按结果句认哪件是哪件。
  const results = async (conv?: string) => ((await r.json(`/api/activities${conv ? `?conv=${conv}` : ''}`)).body as ActivitiesResponse).items.map((i) => i.result);
  expect(await results()).toEqual(['元旁聊的事好了', '主线的事好了']);
  expect(await results(bot.conv)).toEqual(['记账旁聊的事好了', '记账的事好了']);
  // 旁聊没有自己的活动页。
  expect((await r.json(`/api/activities?conv=${botSide.id}`)).status).toBe(404);
  expect((await r.json('/api/activities?conv=cnv-none')).status).toBe(404);

  const side = present(((await r.json(`/api/activities?conv=${bot.conv}`)).body as ActivitiesResponse).items[0]);
  const detail = (await r.json(`/api/activities/${side.id}`)).body as ActivityDetail;
  expect(detail.rounds[0]).toMatchObject({ source: 'chat', said: '记账旁聊的事', jump: { conv: botSide.id } });
});
