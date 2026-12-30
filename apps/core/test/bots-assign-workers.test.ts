// bot 做元交来的活时派工人：票不收，等工人汇报出来、汇报进了 bot 的对话，才连同那句交回元。
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { assign, boot, botReqs, call, isBot, isMain, job, make, mainReqs, replied, route, task, text, toolsOf, until } from './bots-assign-rig.ts';
import type { Rig } from './bots-assign-rig.ts';
import { waitFor } from './helpers.ts';

const dispatch = (...titles: string[]) => ({ text: '', toolCalls: titles.map((title) => ({ name: 'dispatch_task', arguments: { worker: 'claude-code', completion: [], title, goal: `做${title}` }, id: `d-${title}` })) });
const back = (r: Rig) => r.sql<{ body: string }>("SELECT body FROM inbound WHERE source='bot' ORDER BY rowid").map((b) => JSON.parse(b.body) as { kind: string; text: string; files?: string[] });
const workerTickets = (r: Rig) => r.sql<{ title: string; status: string; mandate: string }>("SELECT title, status, mandate FROM tickets WHERE json_extract(mandate,'$.for_ticket') IS NOT NULL ORDER BY rowid");
// 工人的汇报在 bot 的对话里是一句话：core 的模板句，或者 bot 自己开口说的。两种都只数它对话里多了一句，不认措辞。
const said = (r: Rig, conv: string, n: number) => waitFor(async () => (await r.replies(conv)).length >= n, 15000);

it('bot 做票时派了工人：工人票带 for_ticket，bot 说完那句票仍在做，派活的对话没收到交回', async () => {
  const r = await boot({ workers: true, scene: 'silent' }); const R = route(r);
  const bot = await make(r);
  R.main.push(assign(job), { text: '交了' });
  R.bot('记账').push(dispatch('查差额'), { text: '已派工人去查差额' });
  await r.say('让记账对账');
  await replied(r, '交了');
  await replied(r, '已派工人去查差额', bot.conv);
  await waitFor(() => workerTickets(r).length === 1, 15000);
  const id = (await task(r))?.id ?? '';
  expect(JSON.parse(workerTickets(r)[0]?.mandate ?? '{}')).toMatchObject({ for_ticket: id });
  expect(await task(r)).toMatchObject({ status: 'running', ticket_status: 'running' });
  expect(back(r)).toEqual([]);
  expect((await r.replies()).map((m) => m.text)).toEqual(['交了']);
}, 60000);

it('工人做完：汇报出现在 bot 的对话，票做完，派活的对话收到的是那句汇报，元转述了', async () => {
  const r = await boot({ workers: true }); const R = route(r);
  const bot = await make(r);
  R.main.push(assign(job), { text: '交了' }, { text: '记账说差额查完了' });
  R.bot('记账').push(dispatch('查差额'), { text: '已派工人去查差额' }, { text: '工人查完了：差额三块' });
  await r.say('让记账对账');
  await until(r, (t) => t.status === 'completed');
  expect(await task(r)).toMatchObject({ ticket_status: 'ended', outcome: 'done' });
  const last = (await r.replies(bot.conv)).at(-1)?.text ?? '';
  expect(last).not.toBe('');
  expect(back(r)).toHaveLength(1);
  expect(back(r)[0]).toMatchObject({ kind: 'result', text: last });
  expect(back(r)[0]?.text).not.toContain('已派工人');
  await replied(r, '记账说差额查完了');
  expect(mainReqs(r).at(-1)).toContain(last);
  // 接活、派工人、收汇报都在同一个会话里，元那边派活和听交回也是：清单一变 CLI 大脑就得换会话。
  const lists = (own: (body: string) => boolean) => new Set(r.fake.requests.filter((q) => own(q.body)).map((q) => toolsOf(q.body).sort().join()).filter(Boolean));
  expect(lists(isBot('记账')).size).toBe(1);
  expect(lists(isMain).size).toBe(1);
}, 60000);

it('没仓库的工人交了成品文件：路径在交回元的 files 里', async () => {
  const r = await boot({ workers: true, scene: 'plain-doc' }); const R = route(r);
  await make(r);
  R.main.push(assign(job), { text: '交了' }, { text: '调研写好了' });
  R.bot('记账').push({ text: '', toolCalls: [{ name: 'dispatch_task', arguments: { completion: [], title: '写调研', goal: '做写调研', worker: 'claude-code' }, id: 'd-写调研' }] }, { text: '已派工人写调研' });
  await r.say('让记账对账');
  await until(r, (t) => t.status === 'completed');
  expect((back(r)[0]?.files ?? []).some((f) => f.endsWith('插话机制调研.md'))).toBe(true);
}, 60000);

it('派了两个工人：第一个做完不叫醒 bot，都做完才叫它看一次结果，交回那句，只交回一次', async () => {
  const hold = join(tmpdir(), `yuan-hold-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  const r = await boot({ workers: true, scene: `hold:${hold}:乙` }); const R = route(r);
  const bot = await make(r);
  R.main.push(assign(job), { text: '交了' }, { text: '记账说都查完了' });
  R.bot('记账').push(dispatch('甲', '乙'), { text: '已派甲乙两个工人' }, { text: '甲乙两件齐了' });
  await r.say('让记账对账');
  await waitFor(() => workerTickets(r).filter((t) => t.status === 'ended').map((t) => t.title).join() === '甲', 15000);
  // 汇报一秒一拍，多等两拍确认没叫它。
  await new Promise((done) => setTimeout(done, 2500));
  expect(await r.replies(bot.conv)).toHaveLength(1);
  expect(await task(r)).toMatchObject({ status: 'running', ticket_status: 'running' });
  expect(back(r)).toEqual([]);
  writeFileSync(hold, '');
  await until(r, (t) => t.status === 'completed');
  const last = (await r.replies(bot.conv)).at(-1)?.text ?? '';
  expect(last).toBe('甲乙两件齐了');
  expect(back(r)).toHaveLength(1);
  expect(back(r)[0]).toMatchObject({ kind: 'result', text: last });
  expect(workerTickets(r)).toHaveLength(2);
}, 60000);

it('元停掉这张票后工人才做完：票仍是已取消，派活的对话没有再收到交回', async () => {
  const hold = join(tmpdir(), `yuan-hold-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  const r = await boot({ workers: true, scene: `hold:${hold}:查差额` }); const R = route(r);
  const bot = await make(r);
  R.main.push(assign(job), { text: '交了' });
  R.bot('记账').push(dispatch('查差额'), { text: '已派工人去查差额' }, { text: '工人查完了' });
  await r.say('让记账对账');
  await replied(r, '已派工人去查差额', bot.conv);
  await waitFor(() => workerTickets(r).length === 1, 15000);
  const id = (await task(r))?.id ?? '';
  R.main.push(call('cancel_task', { ticket_id: id }), { text: '停了' });
  await r.say('对账别做了');
  await until(r, (t) => t.status === 'stopped');
  expect(await task(r)).toMatchObject({ ticket_status: 'ended', outcome: 'cancelled' });
  writeFileSync(hold, '');
  await said(r, bot.conv, 2);
  await waitFor(async () => (await r.json(`/api/agent/status?conv=${bot.conv}`)).body !== null && workerTickets(r).every((t) => t.status === 'ended'), 15000);
  expect(await task(r)).toMatchObject({ status: 'stopped', ticket_status: 'ended', outcome: 'cancelled' });
  expect(back(r)).toEqual([]);
}, 60000);

it('做票那一轮不带 schedule，能派工人', async () => {
  const r = await boot({ workers: true, scene: 'silent' }); const R = route(r);
  await make(r);
  R.main.push(assign(job), { text: '交了' });
  R.bot('记账').push(call('schedule', { action: 'list' }), dispatch('查差额'), { text: '已派工人' });
  await r.say('让记账对账');
  await waitFor(() => botReqs(r).length >= 3, 15000);
  for (const q of botReqs(r)) expect(toolsOf(q.body)).not.toContain('schedule');
  expect(workerTickets(r)).toHaveLength(1);
}, 60000);

it('给 bot 的规矩说了小活自己做、才用 dispatch_task 派工人', async () => {
  const r = await boot({ workers: true, scene: 'silent' }); const R = route(r);
  await make(r);
  R.main.push(assign(job), { text: '交了' });
  R.bot('记账').push({ text: '做完了' });
  await r.say('让记账对账');
  await waitFor(() => botReqs(r).length >= 1, 15000);
  const body = text(botReqs(r)[0]?.body ?? '');
  expect(body).toContain('小活自己做');
  expect(body).toContain('才用 dispatch_task 派工人');
}, 60000);

it('子工人未完成握手：由 bot 定怎么收，交回时 core 附上没做成的那张',async()=>{
  const r=await boot({workers:true,scene:'missing-init'}); const R=route(r);
  await make(r);
  R.main.push(assign(job),{text:'交了'},{text:'失败了'});
  R.bot('记账').push(dispatch('握手失败'),{text:'已派工人'},{text:'工人没交付，我自己对完了'});
  await r.say('对账');
  await until(r,t=>t.ticket_status==='ended');
  expect((await task(r))?.outcome).toBe('done');
  expect(back(r)).toEqual([expect.objectContaining({kind:'result',text:'工人没交付，我自己对完了',undone:['「握手失败」失败了']})]);
},60000);
