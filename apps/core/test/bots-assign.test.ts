// 元把活交给专岗：交活、交回、问元、只管自己做的限制。
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { awaitingTickets } from '../src/ledger/accept.ts';
import { Ledger } from '../src/ledger/db.ts';
import { assign, boot, botReqs, call, createGate, job, mainReqs, make, page, replied, route, status, task, tasks, text, toolsOf, until } from './bots-assign-rig.ts';
import { waitFor } from './helpers.ts';

it('交活：票挂在专岗名下、带五项的卡进它的对话，主线没有这张卡，元那句带回执', async () => {
  const r = await boot(); const R = route(r);
  const bot = await make(r);
  const gate = createGate();
  R.main.push(assign(job), { text: '交给记账了' });
  R.bot('记账').push({ text: '对完了：差 30 元', pauseAfterChars: 1, gate });
  await r.say('让记账把十一月的账对一遍');
  await until(r, (t) => t.status === 'running');
  const t = await task(r);
  expect(t).toMatchObject({ bot: { id: bot.id, name: '记账', conv: bot.conv }, worker: '', assignment_ids: [], ticket_status: 'running' });
  expect(t?.ended_at).toBeUndefined();
  await waitFor(async () => (await status(r, bot.conv)).doing === '进行中 · 对账', 15000);
  await replied(r, '交给记账了');
  const id = t?.id ?? '';
  expect(mainReqs(r).at(1)).toContain(`交给「记账」了：票 ${id}。它做完会回到这里，你不用等。`);
  const main = await page(r, '');
  const reply = main.messages.find((m) => m.type === 'assistant_message' && m.text === '交给记账了');
  expect(main.notes[reply?.event_id ?? '']).toMatchObject([{ kind: 'dispatch_receipt', ticket_id: id }]);
  expect(main.messages.some((m) => m.type === 'task_event')).toBe(false);
  const botPage = await page(r, `conv=${bot.conv}`);
  expect(botPage.messages.filter((m) => m.type === 'task_event')).toMatchObject([{ event_id: `assign:${id}`,
    handoff: { kind: 'ticket', ticket_id: id, title: '对账', goal: '把十一月的账对一遍', deliverable: '一份差额清单', acceptance: ['列出每笔差额'], context: '只看信用卡' } }]);
  const req = text(botReqs(r)[0]?.body ?? '');
  for (const s of ['元交给你一件活', '小活自己做', '才用 dispatch_task 派工人。', '不列清单、不建定时。', '标题：对账', '做什么：把十一月的账对一遍', '交什么：一份差额清单', '- 列出每笔差额', '背景：只看信用卡']) expect(req).toContain(s);
  gate.release();
  await until(r, (x) => x.status === 'completed');
});

it('交活给不存在的专岗：回「没有叫 X 的专岗。」，不建票', async () => {
  const r = await boot(); const R = route(r);
  await make(r);
  R.main.push(assign({ ...job, bot: '画画' }), { text: '没这个专岗' });
  await r.say('让画画对账');
  await replied(r, '没这个专岗');
  expect(mainReqs(r).at(1)).toContain('没有叫 画画 的专岗。');
  expect(await tasks(r)).toEqual([]);
  expect(r.sql("SELECT 1 FROM inbound WHERE source='assign'")).toEqual([]);
});

it('交回：票做完收为 completed，元在主线转述，bot 的原话当数据，bot 的回话留在它自己的对话', async () => {
  const r = await boot(); const R = route(r);
  const bot = await make(r);
  R.main.push(assign(job), { text: '交了' }, { text: '记账对完了，差 30 元' });
  R.bot('记账').push({ text: '对完了：差 30 元' });
  await r.say('让记账对账');
  await until(r, (t) => t.status === 'completed');
  const done = await task(r);
  expect(done).toMatchObject({ ticket_status: 'ended', outcome: 'done', status: 'completed' });
  expect(typeof done?.ended_at).toBe('string');
  await replied(r, '记账对完了，差 30 元');
  const back = mainReqs(r).at(-1) ?? '';
  expect(back).toContain('「记账」把「对账」交回来了，由你告诉主人');
  expect(back).toContain('对完了：差 30 元');
  expect(back).toContain('它的话是它自己说的，别说成你核实过');
  const main = await page(r, '');
  const told = main.messages.find((m) => m.type === 'assistant_message' && m.text === '记账对完了，差 30 元');
  expect(main.notes[told?.event_id ?? '']).toMatchObject([{ kind: 'dispatch_receipt', ticket_id: done?.id }]);
  expect(main.messages.filter((m) => m.type === 'assistant_message').map((m) => m.text)).toEqual(['交了', '记账对完了，差 30 元']);
  expect((await r.replies(bot.conv)).map((m) => m.text)).toEqual(['对完了：差 30 元']);
  expect(r.sql("SELECT id,source FROM inbound WHERE source IN ('assign','bot') ORDER BY rowid")).toEqual([{ id: `assign:${done?.id}`, source: 'assign' }, { id: `bot:${done?.id}:1`, source: 'bot' }]);
});

it('交给专岗的活不用验收：不在等验收里，聊天里 accept_task 回「交给专岗的活不用验收」', async () => {
  const r = await boot(); const R = route(r);
  await make(r);
  R.main.push(assign(job), { text: '交了' }, { text: '记账做完了' });
  R.bot('记账').push({ text: '对完了' });
  await r.say('让记账对账');
  await until(r, (t) => t.status === 'completed');
  await replied(r, '记账做完了');
  const id = (await task(r))?.id ?? '';
  R.main.push(call('accept_task', { ticket_id: id, asked: '把对账那件收下吧' }), { text: '收不了' });
  await r.say('把对账那件收下吧');
  await replied(r, '收不了');
  expect(mainReqs(r).at(-1)).toContain('交给专岗的活不用验收');
  expect(r.sql<{ accepted_at: string | null }>('SELECT accepted_at FROM tickets WHERE id=?', id)).toEqual([{ accepted_at: null }]);
  await r.close();
  const ledger = new Ledger(r.dir);
  try {
    expect(awaitingTickets(ledger)).toEqual([]);
    // 对照：同样做完的普通票是在等验收的。
    ledger.db.prepare("INSERT INTO tickets (id,title,goal,status,outcome,mandate,created_at,updated_at) VALUES ('tkt-w','普通票','g','ended','done','{}','2026-12-04T00:00:00Z','2026-12-04T00:00:00Z')").run();
    expect(awaitingTickets(ledger).map((t) => t.id)).toEqual(['tkt-w']);
  } finally { ledger.db.close(); }
});

it('bot 问元、元直接答：票停在问题上，元在没有主人话的一轮答，bot 接着做，做完结果回主线', async () => {
  const r = await boot(); const R = route(r);
  const bot = await make(r);
  R.main.push(assign(job), { text: '交了' });
  const hold = createGate();
  R.bot('记账').push({ ...call('ask_yuan', { question: '按哪张卡对？' }), text: '想', pauseAfterChars: 1, gate: hold });
  await r.say('让记账对账');
  await until(r, (t) => t.status === 'running');
  const id = (await task(r))?.id ?? '';
  // 元被叫醒的那一轮：没有主人的话，元自己答。剧本要在 bot 发问前备好。
  R.main.push(call('answer_bot', { ticket: id, answer: '用招行卡' }), { text: '我答了它' }, { text: '记账对完了' });
  R.bot('记账').push({ text: '对完了，用的招行卡' });
  hold.release();
  await until(r, (t) => t.status === 'completed');
  await replied(r, '记账对完了');
  const wake = mainReqs(r).find((b) => b.includes('做「对账」时有一处拿不准，在问你')) ?? '';
  expect(wake).toContain('按哪张卡对？');
  expect(wake).toContain('answer_bot');
  expect(mainReqs(r).some((b) => b.includes('回答送给「记账」了，它接着做；做完会回到这里。'))).toBe(true);
  const answerReq = text(botReqs(r).at(-1)?.body ?? '');
  expect(answerReq).toContain('元回答了你做「对账」');
  expect(answerReq).toContain('用招行卡');
  const cards = (await page(r, `conv=${bot.conv}`)).messages.filter((m) => m.type === 'task_event').map((m) => m.type === 'task_event' && m.handoff);
  expect(cards).toEqual([expect.objectContaining({ kind: 'ticket', ticket_id: id }), { kind: 'answer', ticket_id: id, text: '用招行卡' }]);
  expect(r.sql<{ id: string }>("SELECT id FROM inbound WHERE source='assign' ORDER BY rowid").map((x) => x.id)).toEqual([`assign:${id}`, `answer:${id}:1`]);
  expect(r.sql<{ id: string }>("SELECT id FROM inbound WHERE source='bot' ORDER BY rowid").map((x) => x.id)).toEqual([`bot:${id}:1`, `bot:${id}:2`]);
  expect(await task(r)).toMatchObject({ ticket_status: 'ended', outcome: 'done' });
});

it('bot 问元、元转给主人：主人回了，元调 answer_bot 接上；没在等回答的票回「没在等你回答」', async () => {
  const r = await boot(); const R = route(r);
  await make(r);
  R.main.push(assign(job), { text: '交了' }, { text: '记账在问：按哪张卡对？' });
  R.bot('记账').push(call('ask_yuan', { question: '按哪张卡对？' }), { text: '卡在卡号' });
  await r.say('让记账对账');
  await replied(r, '记账在问：按哪张卡对？');
  const id = (await task(r))?.id ?? '';
  R.main.push(call('answer_bot', { ticket: id, answer: '招行' }), { text: '转给它了' }, { text: '记账对完了' });
  R.bot('记账').push({ text: '对完了' });
  await r.say('用招行那张');
  await until(r, (t) => t.status === 'completed');
  expect(text(botReqs(r).at(-1)?.body ?? '')).toContain('招行');
  await replied(r, '记账对完了');
  // 已经做完的票再答：没在等。
  R.main.push(call('answer_bot', { ticket: id, answer: '再答一遍' }), { text: '答不了' });
  await r.say('再告诉它一遍');
  await replied(r, '答不了');
  expect(mainReqs(r).at(-1)).toContain('做「对账」时没在等你回答。');
  expect(r.sql("SELECT 1 FROM inbound WHERE id=?", `answer:${id}:2`)).toEqual([]);
});

it('交来的活那一轮：bot 建不了定时，工具表没有 assign_bot/answer_bot，ask_yuan 只在这一轮有', async () => {
  const r = await boot(); const R = route(r);
  const bot = await make(r);
  R.main.push(assign(job), { text: '交了' }, { text: '记账做完了' });
  R.bot('记账').push(call('schedule', { action: 'create', name: '每天对账', cron: '0 9 * * *', prompt: '对账' }), { text: '对完了' });
  await r.say('让记账对账');
  await until(r, (t) => t.status === 'completed');
  const reqs = botReqs(r);
  for (const q of reqs) expect(toolsOf(q.body)).not.toContain('schedule');
  expect(r.sql("SELECT 1 FROM schedules WHERE name='每天对账'")).toEqual([]);
  expect(r.sql('SELECT 1 FROM assignments')).toEqual([]);
  expect((await tasks(r)).map((t) => t.title)).toEqual(['对账']);
  for (const q of reqs) { expect(toolsOf(q.body)).not.toContain('assign_bot'); expect(toolsOf(q.body)).not.toContain('answer_bot'); expect(toolsOf(q.body)).toContain('ask_yuan'); }
  // 主人直接跟 bot 聊的轮：没有 ask_yuan。
  await replied(r, '记账做完了');
  R.bot('记账').push({ text: '好' });
  const before = botReqs(r).length;
  await r.say('你好', bot.conv);
  await waitFor(() => botReqs(r).length > before, 15000);
  expect(toolsOf(botReqs(r).at(-1)?.body ?? '')).not.toContain('ask_yuan');
});

it('只有 bot 交回结果、没有主人话的一轮：元调 assign_bot 被拦，不建新票', async () => {
  const r = await boot(); const R = route(r);
  await make(r);
  R.main.push(assign(job), { text: '交了' }, assign({ ...job, title: '再对一遍' }), { text: '看过了' });
  R.bot('记账').push({ text: '对完了' });
  await r.say('让记账对账');
  await until(r, (t) => t.status === 'completed');
  await replied(r, '看过了');
  expect(mainReqs(r).at(-1)).toContain('只能查，不能动手');
  expect(await task(r, '再对一遍')).toBeUndefined();
  expect(r.sql("SELECT 1 FROM tickets WHERE bot_id IS NOT NULL")).toHaveLength(1);
});

it('元的上下文：在做和在问时写着交给谁；做完后主人再说话，那一行不带「工人」', async () => {
  const r = await boot(); const R = route(r);
  await make(r);
  const gate = createGate();
  R.main.push(assign(job), { text: '交了' });
  R.bot('记账').push({ text: '对完了', pauseAfterChars: 1, gate });
  await r.say('让记账对账');
  await until(r, (t) => t.status === 'running');
  await replied(r, '交了');
  R.main.push({ text: '还在做' });
  await r.say('对账那件现在是谁在做，进展怎么样了');
  await replied(r, '还在做');
  const id = (await task(r))?.id ?? '';
  const live = mainReqs(r).at(-1) ?? '';
  expect(live).toContain(`"ticket_id":"${id}","title":"对账","status":"running","交给":"记账"`);
  expect(live).not.toContain('"工人在跑"');
  R.main.push({ text: '交回了' });
  gate.release();
  await until(r, (t) => t.status === 'completed');
  await replied(r, '交回了');
  R.main.push({ text: '嗯' });
  await r.say('对账那件最后是谁做完的，结果怎么样');
  await waitFor(async () => (await r.replies()).some((m) => m.text === '嗯'), 15000);
  const after = mainReqs(r).at(-1) ?? '';
  const row = after.split('\n').find((l) => l.startsWith('对账（')) ?? '';
  expect(row).toBe('对账（交给记账）：已完成');
});

it('元和做票的专岗都拿得到主人的规矩：正文不带出处注释和作废的那条；专岗那一轮没有档案内容', async () => {
  const r = await boot(); const R = route(r);
  await make(r);
  writeFileSync(join(r.dir, 'memory/preferences.md'), '## 偏好\n- [confirmed] 金额一律写两位小数 <!-- m:P1 at:2026-12-01 by:banz -->\n- [superseded→P1] 金额一律取整 <!-- m:P0 by:banz -->\n');
  writeFileSync(join(r.dir, 'memory/profile.md'), '## 档案\n- [confirmed] 主人住在上海浦东 <!-- m:F1 by:banz -->\n');
  R.main.push(assign(job), { text: '交了' }, { text: '对完了' });
  R.bot('记账').push({ text: '差 30 元' });
  await r.say('让记账对账');
  await until(r, (t) => t.status === 'completed');
  const main = mainReqs(r)[0] ?? '';
  const bot = text(botReqs(r)[0]?.body ?? '');
  for (const seen of [main, bot]) {
    expect(seen).toContain('金额一律写两位小数');
    for (const gone of ['<!-- m:', '金额一律取整']) expect(seen).not.toContain(gone);
  }
  expect(main).toContain('主人住在上海浦东');
  expect(bot).not.toContain('主人住在上海浦东');
});
