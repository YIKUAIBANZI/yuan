// 「哪里不对」、👎、标过几件，以及开着活动页时靠什么知道要重读。
import { expect, it } from 'vitest';
import type { ActivitiesResponse, ActivityDetail, ActivityItem } from '@yuan/shared';
import { assign, boot, call, createGate, job, make, replied, route, until } from './bots-assign-rig.ts';
import type { Rig } from './bots-assign-rig.ts';
import { boardClient, present, waitFor } from './helpers.ts';

const page = async (r: Rig) => (await r.json('/api/activities')).body as ActivitiesResponse;
const note = (r: Rig, id: string, value: unknown) => r.json(`/api/activities/${id}/note`, 'PUT', { note: value });
const work = async (r: Rig, say: string) => {
  r.fake.plan.push(call('bash', { command: 'echo ok' }), { text: `${say}好了` });
  await r.say(say); await replied(r, `${say}好了`); await r.idle('main');
  return present((await page(r)).items[0]).id;
};
const review = async (r: Rig) => {
  r.fake.plan.push(call('read_activity', { which: 'marked' }), { text: `看完了 ${r.fake.requests.length}` });
  const before = (await r.replies()).length;
  await r.say('复盘一下'); await waitFor(async () => (await r.replies()).length > before, 15_000); await r.idle('main');
};

it('批注：写、改、空串删，一轮只留一条', async () => {
  const r = await boot();
  const id = await work(r, '整理发票');
  expect((await note(r, id, '漏了两张')).body).toMatchObject({ id, note: '漏了两张' });
  expect((await note(r, id, '漏了三张')).body).toMatchObject({ note: '漏了三张' });
  expect(r.sql("SELECT detail FROM feedback WHERE signal='correct'")).toEqual([{ detail: '漏了三张' }]);
  expect(((await r.json(`/api/activities/${id}`)).body as ActivityDetail).note).toBe('漏了三张');
  expect((await note(r, id, '')).body).toMatchObject({ note: null });
  expect(r.sql("SELECT 1 FROM feedback WHERE signal='correct'")).toEqual([]);
  expect((await page(r)).marked).toBe(0);
});

it('超 500 字 400，500 字可以；不认识的 404', async () => {
  const r = await boot();
  const id = await work(r, '整理发票');
  expect((await note(r, id, '字'.repeat(501))).status).toBe(400);
  expect((await note(r, id, 7)).status).toBe(400);
  expect((await note(r, id, '字'.repeat(500))).status).toBe(200);
  expect((await note(r, 'turn-none', '不对')).status).toBe(404);
  expect((await r.json('/api/activities/turn-none')).status).toBe(404);
});

it('标过几件：写话和 👎 都算，复盘看过归零，之后新标的再计', async () => {
  const r = await boot();
  const a = await work(r, '第一件'); const b = await work(r, '第二件');
  await note(r, a, '不对');
  const rateId = ((await r.json(`/api/activities/${b}`)).body as ActivityDetail).rate_id;
  expect((await r.json('/api/feedback', 'POST', { target_kind: 'reply', target_id: rateId, signal: 'reject' })).status).toBeLessThan(300);
  expect((await page(r)).marked).toBe(2);
  expect((await page(r)).items.find((i) => i.id === b)).toMatchObject({ rating: 'reject' });
  await review(r);
  expect((await page(r)).marked).toBe(0);
  await note(r, a, '还是不对');
  expect((await page(r)).marked).toBe(1);
});

it('后面又来一轮汇报，先前的 👎 和批注还在', async () => {
  const r = await boot(); const R = route(r); const gate = createGate();
  await make(r);
  R.main.push(assign(job), { text: '交给记账了' }, { text: '记账对完了' });
  R.bot('记账').push({ text: '对完了', pauseAfterChars: 1, gate });
  await r.say('让记账对账'); await replied(r, '交给记账了'); await r.idle('main');
  const id = present((await page(r)).items[0]).id;
  const first = ((await r.json(`/api/activities/${id}`)).body as ActivityDetail).rate_id;
  await r.json('/api/feedback', 'POST', { target_kind: 'reply', target_id: first, signal: 'reject' });
  await note(r, id, '不该交给它');
  gate.release();
  await until(r, (t) => t.status === 'completed'); await replied(r, '记账对完了'); await r.idle('main');
  const after = (await r.json(`/api/activities/${id}`)).body as ActivityDetail;
  expect(after.rounds).toHaveLength(2);
  expect(after).toMatchObject({ rating: 'reject', note: '不该交给它', rate_id: first });
  expect((await page(r)).items[0]).toMatchObject({ id, rating: 'reject', note: '不该交给它' });
});

/** 订阅事件流，只收 activities.changed 的 conv。 */
async function listen(r: Rig) {
  const ctl = new AbortController(); const client = await boardClient(r.dir, r.core.port);
  const reader = present((await client('/api/stream', { signal: ctl.signal })).body).getReader();
  const convs: string[] = []; const decoder = new TextDecoder(); let buf = '';
  void (async () => {
    try {
      for (;;) {
        const chunk = await reader.read(); if (chunk.done) break;
        buf += decoder.decode(chunk.value, { stream: true });
        const frames = buf.split('\n\n'); buf = frames.pop() ?? '';
        for (const f of frames) if (/^event: activities\.changed$/m.test(f)) convs.push((JSON.parse(present(/^data: (.*)$/m.exec(f)?.[1])) as { conv: string }).conv);
      }
    } catch { /* 结束时 abort。 */ }
  })();
  return { convs, stop: () => ctl.abort() };
}
const pushed = (sse: { convs: string[] }, from: number, conv: string) => waitFor(() => sse.convs.slice(from).includes(conv), 5000);

it('开轮、收尾、写批注、按 👎 都推 activities.changed，conv 是归属那条（旁聊报父对话）', async () => {
  const r = await boot(); const R = route(r);
  const bot = await make(r);
  const side = await r.open({ kind: 'side', parent: bot.conv });
  const sse = await listen(r);
  const gate = createGate();
  R.bot('记账').push(call('bash', { command: 'echo ok' }), { text: '好了', gate });
  await r.say('看一下', side.id);
  await pushed(sse, 0, bot.conv);
  let from = sse.convs.length; gate.release();
  await replied(r, '好了', side.id); await r.idle(side.id);
  await pushed(sse, from, bot.conv);
  const id = present(((await r.json(`/api/activities?conv=${bot.conv}`)).body as ActivitiesResponse).items[0]).id;
  from = sse.convs.length;
  const item = (await note(r, id, '不对')).body as ActivityItem;
  expect(item.note).toBe('不对');
  await pushed(sse, from, bot.conv);
  const rateId = ((await r.json(`/api/activities/${id}`)).body as ActivityDetail).rate_id;
  from = sse.convs.length;
  await r.json('/api/feedback', 'POST', { target_kind: 'reply', target_id: rateId, signal: 'reject' });
  await pushed(sse, from, bot.conv);
  expect(new Set(sse.convs)).toEqual(new Set([bot.conv]));
  sse.stop();
});
