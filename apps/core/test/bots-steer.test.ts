// 元给没做完的专岗票补话，和专岗问元的次数上限。
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { ASK_YUAN_MAX, askRefusal } from '../src/bots/assign.ts';
import { Ledger } from '../src/ledger/db.ts';
import { assign, boot, botReqs, call, createGate, job, mainReqs, make, page, replied, route, task, text, toolsOf, until, type Rig } from './bots-assign-rig.ts';
import { waitFor } from './helpers.ts';

const LIMIT = '已达向元提问上限，请基于现有信息继续或明确标注阻塞';

const steerCall = (ticket: string, said: string, id = said) => ({ name: 'steer_bot', id: `s-${id}`, arguments: { ticket, text: said } });
const steer = (ticket: string, ...said: string[]) => ({ text: '', toolCalls: said.map((s) => steerCall(ticket, s)) });
const ask = (question: string) => call('ask_yuan', { question });
const answer = (ticket: string, said: string) => call('answer_bot', { ticket, answer: said });

type Row = { id: string; processed: number; turn_id: string | null };
const steers = (r: Rig) => r.sql<Row>("SELECT id,processed,turn_id FROM inbound WHERE id LIKE 'steer:%' ORDER BY rowid");
const backs = (r: Rig) => r.sql<{ body: string }>("SELECT body FROM inbound WHERE source='bot' ORDER BY rowid").map((b) => JSON.parse(b.body) as { kind: string; text: string });
const questions = (r: Rig) => backs(r).filter((b) => b.kind === 'question').map((b) => b.text);
const lastBot = (r: Rig) => text(botReqs(r).at(-1)?.body ?? '');
const cards = async (r: Rig, conv: string) => (await page(r, `conv=${conv}`)).messages.flatMap((m) => m.type === 'task_event' && m.handoff ? [m.handoff] : []);
const inOrder = (body: string, ...parts: string[]) => {
  const at = parts.map((p) => body.indexOf(p));
  expect(at).not.toContain(-1);
  expect(at).toEqual([...at].sort((a, b) => a - b));
};
/** 不经 kick 直接落一行：做出「话到了，但正在做的那一轮没看到」这个时序。 */
const slipIn = (r: Rig, ticket: string, said: string) => {
  const ledger = new Ledger(r.dir);
  try {
    ledger.db.prepare("INSERT INTO inbound (id,source,thread_id,conv,ticket_id,body,created_at) SELECT ?,source,thread_id,conv,ticket_id,?,? FROM inbound WHERE id=?")
      .run(`steer:${ticket}:1`, JSON.stringify({ kind: 'steer', ticket_id: ticket, text: said }), new Date().toISOString(), `assign:${ticket}`);
  } finally { ledger.close(); }
};

/** 交一件活，专岗那一轮按给的剧本走。 */
async function start(...script: Parameters<ReturnType<typeof route>['main']['push']>) {
  const r = await boot(); const R = route(r);
  const bot = await make(r);
  R.main.push(assign(job), { text: '交了' });
  R.bot('记账').push(...script);
  const go = async () => {
    await r.say('让记账对账');
    await until(r, (t) => t.status === 'running' || t.ticket_status === 'waiting_user');
    return (await task(r))?.id ?? '';
  };
  return { r, R, bot, go };
}
/** 主人说一句，元按剧本做，等元回完。 */
async function tell(s: Awaited<ReturnType<typeof start>>, said: string, reply: string, ...steps: Parameters<ReturnType<typeof route>['main']['push']>) {
  s.R.main.push(...steps, { text: reply });
  await s.r.say(said);
  await replied(s.r, reply);
}

it('在跑时连补四句：一句一条、按顺序进这张票，票一直在做，结果只交回一次', async () => {
  const gate = createGate();
  const s = await start({ text: '先对一部分', pauseAfterChars: 1, gate }, { text: '都照办了' });
  const { r, R, bot } = s;
  const id = await s.go();
  await replied(r, '交了');
  const said = ['只看招行卡', '金额保留两位', '把退款单列', '漏的标红'] as const;
  await tell(s, '跟记账说只看招行，金额两位', '补了两句', steer(id, said[0], said[1]));
  await tell(s, '再让它单列退款、漏的标红', '又补两句', steer(id, said[2], said[3]));
  expect(steers(r).map((x) => x.id)).toEqual([1, 2, 3, 4].map((n) => `steer:${id}:${n}`));
  expect((await task(r))?.ticket_status).toBe('running');
  expect(botReqs(r)).toHaveLength(1);

  R.main.push({ text: '记账做完了' });
  gate.release();
  await until(r, (t) => t.status === 'completed');
  await replied(r, '记账做完了');
  inOrder(lastBot(r), ...said);
  expect((await cards(r, bot.conv)).filter((h) => h.kind === 'steer')).toEqual(said.map((t) => ({ kind: 'steer', ticket_id: id, text: t })));
  expect(steers(r).map((x) => x.processed)).toEqual([1, 1, 1, 1]);
  expect(backs(r)).toMatchObject([{ kind: 'result' }]);
});

it('最后一刻才到、那一轮没看到的补话：票先不收，下一轮看到了才交回，不丢不重', async () => {
  const gate = createGate(); const second = createGate();
  const s = await start({ text: '对完了第一版', pauseAfterChars: 1, gate }, { text: '按补的改好了', pauseAfterChars: 1, gate: second });
  const { r, R, bot } = s;
  const id = await s.go();
  await replied(r, '交了');
  await waitFor(() => botReqs(r).length === 1);
  slipIn(r, id, '只看招行卡');
  gate.release();

  await waitFor(() => botReqs(r).length === 2);
  expect((await task(r))?.ticket_status).toBe('running');
  expect(backs(r)).toEqual([]);
  expect(text(botReqs(r)[0]?.body ?? '')).not.toContain('只看招行卡');
  expect(lastBot(r).split('只看招行卡')).toHaveLength(2);
  R.main.push({ text: '记账做完了' });
  second.release();
  await until(r, (t) => t.status === 'completed');
  await replied(r, '记账做完了');
  expect(backs(r)).toMatchObject([{ kind: 'result', text: '按补的改好了' }]);
  expect(steers(r)).toMatchObject([{ id: `steer:${id}:1`, processed: 1 }]);
  expect((await cards(r, bot.conv)).filter((h) => h.kind === 'steer')).toHaveLength(1);
  expect(botReqs(r)).toHaveLength(2);
});

it('没看到补话的那一轮被主人停掉：票照样收，补话不再另开一轮', async () => {
  const gate = createGate();
  const s = await start({ text: '对着呢', pauseAfterChars: 1, gate });
  const { r, R, bot } = s;
  const id = await s.go();
  await replied(r, '交了');
  await waitFor(() => botReqs(r).length === 1);
  slipIn(r, id, '只看招行卡');
  R.main.push({ text: '停了' });
  await r.json('/api/agent/stop', 'POST', { conv: bot.conv });
  await until(r, (t) => t.status === 'failed');
  await replied(r, '停了');
  expect(steers(r)).toMatchObject([{ processed: 1 }]);
  expect(botReqs(r)).toHaveLength(1);
});

it('问元两次各自停下等回答，第三次被拒：专岗拿到上限那句，票照常做完', async () => {
  expect(ASK_YUAN_MAX).toBe(2);
  const s = await start(ask('按哪张卡对？'), { text: '卡在卡号' });
  const { r, R } = s;
  R.main.push({ text: '记账在问卡号' });
  const id = await s.go();
  await replied(r, '记账在问卡号');
  expect((await task(r))?.ticket_status).toBe('waiting_user');
  expect(botReqs(r)).toHaveLength(2);

  const gate = createGate();
  R.bot('记账').push({ text: '接着对', pauseAfterChars: 1, gate }, ask('退款算不算？'), { text: '卡在退款' });
  await tell(s, '用招行那张', '转给它了', answer(id, '招行'));
  await waitFor(() => botReqs(r).length === 3);
  expect((await task(r))?.ticket_status).toBe('running');
  // gate 这一步只说话，接着补一句让它进下一步去问第二次。
  await tell(s, '让它别漏退款', '补上了', steer(id, '别漏退款'));
  R.main.push({ text: '记账在问退款' });
  gate.release();
  await replied(r, '记账在问退款');
  expect((await task(r))?.ticket_status).toBe('waiting_user');
  expect(botReqs(r)).toHaveLength(5);

  R.bot('记账').push(ask('差额报给谁？'), { text: '差 30 元' });
  R.main.push(answer(id, '不算'), { text: '也转了' }, { text: '记账做完了' });
  await r.say('不算');
  await until(r, (t) => t.status === 'completed');
  await replied(r, '记账做完了');
  expect(lastBot(r)).toContain(LIMIT);
  expect(questions(r)).toEqual(['按哪张卡对？', '退款算不算？']);
  expect(backs(r).at(-1)).toMatchObject({ kind: 'result', text: '差 30 元' });
});

it('同一轮里连问两次：第二次不收，交回元的只有第一个问题', async () => {
  const s = await start({ text: '', toolCalls: [{ name: 'ask_yuan', id: 'q1', arguments: { question: '按哪张卡对？' } }, { name: 'ask_yuan', id: 'q2', arguments: { question: '退款算不算？' } }] }, { text: '卡住了' });
  const { r, R } = s;
  R.main.push({ text: '记账在问' });
  await s.go();
  await replied(r, '记账在问');
  expect(lastBot(r)).toContain('已经问过元了');
  expect((await task(r))?.ticket_status).toBe('waiting_user');
  expect(questions(r)).toEqual(['按哪张卡对？']);
  expect(botReqs(r)).toHaveLength(2);
});

it('问满两次后重启：第三次照样被拒；重开账本数出来也一样', async () => {
  const s = await start(ask('按哪张卡对？'), { text: '卡在卡号' });
  const { r, R } = s;
  R.main.push({ text: '问一' });
  const id = await s.go();
  await replied(r, '问一');
  R.bot('记账').push(ask('退款算不算？'), { text: '卡在退款' });
  await tell(s, '用招行那张', '转了一', answer(id, '招行'));
  R.main.push({ text: '问二' });
  await replied(r, '问二');
  expect((await task(r))?.ticket_status).toBe('waiting_user');
  R.bot('记账').push({ hang: true });
  await tell(s, '退款不算', '转了二', answer(id, '不算'));
  await waitFor(() => botReqs(r).length === 5);
  await r.close();

  R.bot('记账').push(ask('差额报给谁？'), { text: '差 30 元' });
  R.main.push({ text: '记账做完了' });
  const again = await boot({ dir: r.dir, fake: r.fake });
  await until(again, (t) => t.status === 'completed');
  await replied(again, '记账做完了');
  expect(lastBot(again)).toContain(LIMIT);
  expect(questions(again)).toEqual(['按哪张卡对？', '退款算不算？']);
  await again.close();

  const ledger = new Ledger(r.dir);
  try { expect(askRefusal(ledger, { id })).toBe(LIMIT); } finally { ledger.close(); }
});

it('在等回答时补话：先压着不起轮，答了以后先补话后回答一起送进同一轮', async () => {
  const s = await start(ask('按哪张卡对？'), { text: '卡在卡号' });
  const { r, R, bot } = s;
  R.main.push({ text: '记账在问' });
  const id = await s.go();
  await replied(r, '记账在问');
  await tell(s, '跟它说金额保留两位', '先收着了', steer(id, '金额保留两位'));
  expect(mainReqs(r).at(-1)).toContain('补话先收着');
  expect(mainReqs(r).at(-1)).toContain('answer_bot');
  expect((await task(r))?.ticket_status).toBe('waiting_user');
  expect(botReqs(r)).toHaveLength(2);
  expect((await cards(r, bot.conv)).map((h) => h.kind)).toEqual(['ticket']);
  expect(steers(r)).toMatchObject([{ processed: 0, turn_id: null }]);

  R.bot('记账').push({ text: '对完了' });
  R.main.push(answer(id, '招行那张卡'), { text: '转了' }, { text: '记账做完了' });
  await r.say('用招行那张');
  await until(r, (t) => t.status === 'completed');
  await replied(r, '记账做完了');
  expect(botReqs(r)).toHaveLength(3);
  inOrder(lastBot(r), '金额保留两位', '招行那张卡');
  expect((await cards(r, bot.conv)).map((h) => h.kind)).toEqual(['ticket', 'steer', 'answer']);
  const turns = r.sql<{ turn_id: string }>("SELECT turn_id FROM inbound WHERE id IN (?,?)", `steer:${id}:1`, `answer:${id}:1`).map((x) => x.turn_id);
  expect(new Set(turns).size).toBe(1);
  expect(steers(r)).toMatchObject([{ processed: 1 }]);
});

it('补话拦得住：没有的票、工人的票、做完的票、空话，都不落账、不改票', async () => {
  const gate = createGate();
  const s = await start({ text: '对完了' });
  const { r, R } = s;
  R.main.push({ text: '记账做完了' });
  await r.say('让记账对账');
  await until(r, (t) => t.status === 'completed');
  await replied(r, '记账做完了');
  const done = (await task(r))?.id ?? '';
  R.main.push(assign({ ...job, title: '第二件' }), { text: '第二件交了' });
  R.bot('记账').push({ text: '做着', pauseAfterChars: 1, gate });
  await r.say('再让记账做第二件');
  await replied(r, '第二件交了');
  const live = (await task(r, '第二件'))?.id ?? '';
  const ledger = new Ledger(r.dir);
  try {
    ledger.db.prepare("INSERT INTO tickets (id,title,goal,status,outcome,mandate,created_at,updated_at) VALUES ('tkt-w','工人票','g','running',NULL,'{}','2026-12-04T00:00:00Z','2026-12-04T00:00:00Z')").run();
  } finally { ledger.close(); }
  const tickets = () => r.sql('SELECT id,status,outcome FROM tickets ORDER BY rowid');
  const before = tickets();

  await tell(s, '都补一句', '补不了', { text: '', toolCalls: [
    steerCall('tkt-none', '快点', 'none'), steerCall('tkt-w', '快点', 'worker'), steerCall(done, '快点', 'done'),
    steerCall(live, '', 'empty'), steerCall(live, '  \n ', 'blank'),
  ] });
  const seen = mainReqs(r).at(-1) ?? '';
  expect(seen).toContain('没有交给专岗的这张票：tkt-none');
  expect(seen).toContain('没有交给专岗的这张票：tkt-w');
  expect(seen).toContain('「对账」已经结束了，补不了话');
  expect(steers(r)).toEqual([]);
  expect(tickets()).toEqual(before);
  R.main.push({ text: '第二件做完了' });
  gate.release();
  await until(r, (t) => t.status === 'completed', '第二件');
  await replied(r, '第二件做完了');
});

it('steer_bot 只有元有：专岗的两种轮都没有；元用 steer_task 点专岗票被指到 steer_bot', async () => {
  const gate = createGate();
  const s = await start({ text: '做着', pauseAfterChars: 1, gate });
  const { r, R, bot } = s;
  const id = await s.go();
  await replied(r, '交了');
  await tell(s, '让它快点', '知道了', call('steer_task', { ticket_id: id, text: '快点' }));
  expect(toolsOf(r.fake.requests.filter((q) => q.body.includes('"assign_bot"')).at(-1)?.body ?? '')).toContain('steer_bot');
  const seen = mainReqs(r).at(-1) ?? '';
  expect(seen).toContain('bot_ticket');
  expect(seen).toContain('补话用 steer_bot');
  expect(steers(r)).toEqual([]);
  expect(toolsOf(botReqs(r)[0]?.body ?? '')).not.toContain('steer_bot');
  R.main.push({ text: '记账做完了' });
  gate.release();
  await until(r, (t) => t.status === 'completed');
  await replied(r, '记账做完了');
  R.bot('记账').push({ text: '好' });
  await r.say('你好', bot.conv);
  await waitFor(() => botReqs(r).length === 2, 15000);
  expect(toolsOf(botReqs(r)[1]?.body ?? '')).not.toContain('steer_bot');
});

it('只有专岗交回、没有主人话的一轮：元调 steer_bot 被拦', async () => {
  const hold = createGate();
  const s = await start({ ...ask('按哪张卡对？'), text: '想', pauseAfterChars: 1, gate: hold }, { text: '卡在卡号' });
  const { r, R } = s;
  const id = await s.go();
  await replied(r, '交了');
  R.main.push(steer(id, '自己定'), { text: '看过了' });
  hold.release();
  await replied(r, '看过了');
  expect(mainReqs(r).at(-1)).toContain('只能查，不能动手');
  expect(steers(r)).toEqual([]);
});

it('派了工人、自己没有在跑的轮时补话：起一轮送到，票不收，工人结束后照常交回一次', async () => {
  const gate = join(process.env['TMPDIR'] ?? '/tmp', `yuan-steer-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  const r = await boot({ workers: true, scene: `doc:${gate}` }); const R = route(r);
  await make(r);
  R.main.push(assign(job), { text: '交了' });
  R.bot('记账').push(
    call('dispatch_task', { worker: 'claude-code', completion: [], title: '慢甲', goal: '产出=慢甲' }), { text: '派了' },
    { text: '记下了' }, { text: '齐了' });
  await r.say('让记账对账');
  await waitFor(() => botReqs(r).length === 2, 30000);
  await waitFor(() => r.sql("SELECT 1 FROM turns WHERE status='running'").length === 0, 15000);
  const id = (await task(r))?.id ?? '';
  R.main.push(steer(id, '只看招行卡'), { text: '补了' });
  await r.say('跟它说只看招行');
  await replied(r, '补了');
  await waitFor(() => botReqs(r).length === 3 && r.sql("SELECT 1 FROM turns WHERE status='running'").length === 0, 15000);
  expect(lastBot(r)).toContain('只看招行卡');
  expect(steers(r)).toMatchObject([{ processed: 1 }]);
  expect((await task(r))?.ticket_status).toBe('running');
  expect(backs(r)).toEqual([]);

  R.main.push({ text: '记账做完了' });
  writeFileSync(gate, '');
  await until(r, (t) => t.ticket_status === 'ended');
  await replied(r, '记账做完了');
  expect((await task(r))?.outcome).toBe('done');
  expect(backs(r)).toMatchObject([{ kind: 'result', text: '齐了' }]);
  expect(botReqs(r)).toHaveLength(4);
}, 90000);

it('同一专岗两张票各在一道：补话只进自己那张的那一轮', async () => {
  const first = createGate(); const second = createGate();
  const s = await start({ text: '第一张在做', pauseAfterChars: 1, gate: first }, { text: '第二张在做', pauseAfterChars: 1, gate: second });
  const { r, R, bot } = s;
  const a = await s.go();
  await replied(r, '交了');
  await tell(s, '再让记账做第二件', '第二件交了', assign({ ...job, title: '第二件' }));
  await waitFor(() => botReqs(r).length === 2);
  const b = (await task(r, '第二件'))?.id ?? '';
  await tell(s, '第二件只看招行', '补了第二件', steer(b, '只看招行卡'));
  await tell(s, '第一件金额留两位', '补了第一件', steer(a, '金额保留两位'));
  const turnOf = (inbound: string) => r.sql<{ turn_id: string }>('SELECT turn_id FROM inbound WHERE id=?', inbound)[0]?.turn_id;
  expect(turnOf(`steer:${b}:1`)).toBe(turnOf(`assign:${b}`));
  expect(turnOf(`steer:${a}:1`)).toBe(turnOf(`assign:${a}`));
  expect(turnOf(`assign:${a}`)).not.toBe(turnOf(`assign:${b}`));

  R.bot('记账').push({ text: '第一张做完' });
  R.main.push({ text: '第一件做完了' });
  first.release();
  await until(r, (t) => t.status === 'completed');
  await replied(r, '第一件做完了');
  expect(lastBot(r)).toContain('金额保留两位');
  expect(lastBot(r)).not.toContain('只看招行卡');
  R.bot('记账').push({ text: '第二张做完' });
  R.main.push({ text: '第二件也做完了' });
  second.release();
  await until(r, (t) => t.status === 'completed', '第二件');
  await replied(r, '第二件也做完了');
  expect(lastBot(r)).toContain('只看招行卡');
  expect(lastBot(r)).not.toContain('金额保留两位');
  expect(botReqs(r)).toHaveLength(4);
  expect((await cards(r, bot.conv)).filter((h) => h.kind === 'steer').map((h) => h.ticket_id)).toEqual([b, a]);
  expect(steers(r).map((x) => x.processed)).toEqual([1, 1]);
  // 插过话的那一轮，交回的是插话前后两段话接在一起。
  expect(backs(r)).toMatchObject([{ kind: 'result', text: '第一张在做\n\n第一张做完' }, { kind: 'result', text: '第二张在做\n\n第二张做完' }]);
});

it('那一轮收到补话、还没说完时重启：接着做，补话还在、只有一张卡，只交回一次', async () => {
  const gate = createGate();
  const s = await start({ text: '先对一部分', pauseAfterChars: 1, gate }, { hang: true });
  const { r, R, bot } = s;
  const id = await s.go();
  await replied(r, '交了');
  await tell(s, '跟它说只看招行', '补了', steer(id, '只看招行卡'));
  gate.release();
  await waitFor(() => botReqs(r).length === 2);
  expect(lastBot(r)).toContain('只看招行卡');
  await r.close();

  R.bot('记账').push({ text: '都照办了' });
  R.main.push({ text: '记账做完了' });
  const again = await boot({ dir: r.dir, fake: r.fake });
  await until(again, (t) => t.status === 'completed');
  await replied(again, '记账做完了');
  expect(botReqs(again)).toHaveLength(3);
  expect(lastBot(again)).toContain('只看招行卡');
  expect((await cards(again, bot.conv)).filter((h) => h.kind === 'steer')).toHaveLength(1);
  expect(steers(again)).toMatchObject([{ id: `steer:${id}:1`, processed: 1 }]);
  expect(backs(again)).toMatchObject([{ kind: 'result', text: '都照办了' }]);
});
