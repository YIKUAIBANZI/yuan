// 元交给专岗的活：排队、没做成的几种收法、主人插话、core 重启。
import { expect, it } from 'vitest';
import { boot, botReqs, call, assign, createGate, job, mainReqs, make, replied, route, status, task, tasks, text, until } from './bots-assign-rig.ts';
import { waitFor } from './helpers.ts';
import { Ledger } from '../src/ledger/db.ts';
import type { Rig } from './bots-assign-rig.ts';

const told = (r: Rig, title: string, why: string) => waitFor(() => mainReqs(r).some((b) => b.includes(`「记账」没做成「${title}」`) && b.includes(why)), 15000);
const sawJob = (r: Rig, title: string) => waitFor(() => botReqs(r).some((q) => text(q.body).includes(`标题：${title}`)), 15000);

it('主人正跟 bot 聊时交来的活不用等，两轮的请求不混', async () => {
  const r = await boot(); const R = route(r);
  const bot = await make(r);
  const gate = createGate();
  R.bot('记账').push({ text: '在聊', pauseAfterChars: 1, gate }, { text: '对完了' });
  await r.say('先聊两句', bot.conv);
  await waitFor(() => botReqs(r).length === 1, 15000);
  R.main.push(assign(job), { text: '交了' });
  await r.say('让记账对账');
  await replied(r, '交了');
  await until(r, (t) => t.status === 'completed');
  expect(text(botReqs(r)[0]?.body ?? '')).not.toContain('标题：对账');
  expect(text(botReqs(r)[1]?.body ?? '')).toContain('标题：对账');
  gate.release();
  await replied(r, '在聊', bot.conv);
});

it('同一个专岗同时做两件，第三件排队', async () => {
  const r = await boot(); const R = route(r);
  await make(r);
  const g1 = createGate(); const g2 = createGate();
  R.main.push({ text: '', toolCalls: [{ name: 'assign_bot', arguments: job, id: 'a1' }, { name: 'assign_bot', arguments: { ...job, title: '记一笔' }, id: 'a2' }, { name: 'assign_bot', arguments: { ...job, title: '查发票' }, id: 'a3' }] }, { text: '三件都交了' });
  R.bot('记账').push({ text: '对完了', pauseAfterChars: 1, gate: g1 }, { text: '记好了', pauseAfterChars: 1, gate: g2 }, { text: '查完了' });
  await r.say('让记账对账、记一笔、查发票');
  await replied(r, '三件都交了');
  await until(r, (t) => t.status === 'running', '记一笔');
  expect((await task(r))?.status).toBe('running');
  expect((await task(r, '查发票'))?.status).toBe('queued');
  g1.release();
  await until(r, (t) => t.status === 'completed', '查发票');
  g2.release();
  await until(r, (t) => t.status === 'completed', '记一笔');
  expect(text(botReqs(r)[1]?.body ?? '')).toContain('标题：记一笔');
  expect(text(botReqs(r)[0]?.body ?? '')).not.toContain('标题：记一笔');
  expect((await task(r))?.status).toBe('completed');
});

it('没做成：模型一直失败，票 failed，元被告知原因', async () => {
  const r = await boot(); const R = route(r);
  await make(r);
  R.main.push(assign(job), { text: '交了' });
  for (let i = 0; i < 8; i++) R.bot('记账').push({ status: 500 });
  await r.say('让记账对账');
  await until(r, (t) => t.status === 'failed');
  expect(await task(r)).toMatchObject({ ticket_status: 'ended', outcome: 'failed' });
  expect(typeof (await task(r))?.ended_at).toBe('string');
  await told(r, '对账', '原因');
});

it('没做成：bot 回 NO_REPLY，票 failed', async () => {
  const r = await boot(); const R = route(r);
  await make(r);
  R.main.push(assign(job), { text: '交了' });
  R.bot('记账').push({ text: 'NO_REPLY' });
  await r.say('让记账对账');
  await until(r, (t) => t.status === 'failed');
  expect(typeof (await task(r))?.ended_at).toBe('string');
  await told(r, '对账', '它没交回任何话');
});

it('没做成：主人在 bot 的对话里点停，票 failed', async () => {
  const r = await boot(); const R = route(r);
  const bot = await make(r);
  R.main.push(assign(job), { text: '交了' });
  R.bot('记账').push({ hang: true });
  await r.say('让记账对账');
  await sawJob(r, '对账');
  expect((await r.json('/api/agent/stop', 'POST', { conv: bot.conv })).body).toMatchObject({ result: 'stopped' });
  await until(r, (t) => t.status === 'failed');
  expect(typeof (await task(r))?.ended_at).toBe('string');
  await told(r, '对账', '主人停了这一轮');
});

it('没做成：专岗被归档，票 failed', async () => {
  const r = await boot(); const R = route(r);
  const bot = await make(r);
  R.main.push(assign(job), { text: '交了' });
  R.bot('记账').push({ hang: true });
  await r.say('让记账对账');
  await sawJob(r, '对账');
  expect((await r.json(`/api/bots/${bot.id}/retire`, 'POST', {})).status).toBe(204);
  await until(r, (t) => t.status === 'failed');
  expect(typeof (await task(r))?.ended_at).toBe('string');
  await told(r, '对账', '它被归档了');
});

it('元 cancel_task：票 stopped/cancelled，bot 那一轮停下', async () => {
  const r = await boot(); const R = route(r);
  const bot = await make(r);
  R.main.push(assign(job), { text: '交了' });
  R.bot('记账').push({ hang: true });
  await r.say('让记账对账');
  await sawJob(r, '对账');
  await replied(r, '交了');
  const id = (await task(r))?.id ?? '';
  R.main.push(call('cancel_task', { ticket_id: id }), { text: '停了' });
  await r.say('对账别做了');
  await until(r, (t) => t.status === 'stopped');
  expect(await task(r)).toMatchObject({ ticket_status: 'ended', outcome: 'cancelled', wording: { confirmed: '已停' } });
  expect(typeof (await task(r))?.ended_at).toBe('string');
  expect(mainReqs(r).some((b) => b.includes('「对账」停了，不再交给「记账」做'))).toBe(true);
  await waitFor(async () => (await status(r, bot.conv)).state === 'idle', 15000);
});

it('主人在 bot 对话里插话：这一轮照样做完，票 done，结果回主线', async () => {
  const r = await boot(); const R = route(r);
  const bot = await make(r);
  const gate = createGate();
  R.main.push(assign(job), { text: '交了' }, { text: '记账对完了，尾数也看了' });
  R.bot('记账').push({ text: '先对账', pauseAfterChars: 1, gate }, { text: '对完了，尾数差 30' });
  await r.say('让记账对账');
  await sawJob(r, '对账');
  await r.say('顺便看下尾数', bot.conv);
  gate.release();
  await until(r, (t) => t.status === 'completed');
  expect(text(botReqs(r).at(-1)?.body ?? '')).toContain('顺便看下尾数');
  expect(await task(r)).toMatchObject({ ticket_status: 'ended', outcome: 'done' });
  await replied(r, '记账对完了，尾数也看了');
  expect(mainReqs(r).at(-1)).toContain('「记账」把「对账」交回来了');
});

it('core 在 bot 做活时重启：它自己接着做完，照常交回元', async () => {
  const r = await boot(); const R = route(r);
  await make(r);
  R.main.push(assign(job), { text: '交了' });
  R.bot('记账').push({ hang: true });
  await r.say('让记账对账');
  await sawJob(r, '对账');
  await replied(r, '交了');
  await r.close();
  R.bot('记账').push({ text: '对完了，差 30' });
  R.main.push({ text: '记账对完了' });
  const r2 = await boot({ dir: r.dir, fake: r.fake });
  await replied(r2, '记账对完了');
  expect(await task(r2)).toMatchObject({ ticket_status: 'ended', outcome: 'done' });
});

it('断了超过一小时：票 failed，元被告知「core 重启，这件活断了」', async () => {
  const r = await boot(); const R = route(r);
  await make(r);
  R.main.push(assign(job), { text: '交了' });
  R.bot('记账').push({ hang: true });
  await r.say('让记账对账');
  await until(r, (t) => t.status === 'running');
  await sawJob(r, '对账');
  await replied(r, '交了');
  await r.close();
  const l = new Ledger(r.dir); l.db.prepare("UPDATE turns SET started_at=? WHERE status='running'").run(new Date(Date.now() - 2 * 3600_000).toISOString()); l.close();
  R.main.push({ text: '记账那件断了' });
  const r2 = await boot({ dir: r.dir, fake: r.fake });
  await replied(r2, '记账那件断了');
  expect(mainReqs(r2).at(-1)).toContain('core 重启，这件活断了');
  expect(await task(r2)).toMatchObject({ status: 'failed', ticket_status: 'ended', outcome: 'failed' });
  expect((await tasks(r2)).filter((t) => t.status === 'running')).toEqual([]);
});
