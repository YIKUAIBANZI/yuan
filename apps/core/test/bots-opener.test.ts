// 到岗：专岗建好自己先开口。看主人看得见的：谁开口、开口那一轮能动什么、被打断和没模型时补不补、发不发渠道、晨报带不带。
import Database from 'better-sqlite3';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import type { BotView, BotsResponse } from '@yuan/shared';
import { boot, botReqs, call, createGate, isBot, mainReqs, sends, text, viaTelegram, type Rig } from './bots-assign-rig.ts';
import { startFakeLLM, type FakeStep } from './fakes/fake-llm.ts';
import { waitFor } from './helpers.ts';

const BLOCKED = '到岗这一轮主人还没说话';
const card = { name: '每日对账', cron: '0 21 * * *', prompt: '把今天的账对一遍，交一份差额清单。' };

/** 到岗请求照剧本走的 core。 */
async function rig(opts: Parameters<typeof boot>[0] = {}) { const r = await boot(opts); r.fake.openers = true; return r; }
const bots = async (r: Rig) => (await r.json('/api/bots')).body as BotsResponse;
const named = async (r: Rig, name: string) => (await bots(r)).bots.find((b) => b.name === name);
const openers = (r: Rig) => r.sql<{ id: string }>("SELECT id FROM inbound WHERE source='opener' ORDER BY rowid").map((x) => x.id);
const said = async (r: Rig, conv: string) => (await r.replies(conv)).map((m) => m.text);
const spoke = (r: Rig, conv: string, n = 1) => waitFor(async () => (await r.replies(conv)).length >= n, 15000);
/** 看板上建：给了岗位说明要先挑一次技能，吃掉剧本里一条。 */
async function make(r: Rig, name: string, role: string, opening: FakeStep) {
  if (role) r.fake.plan.push({ text: '[]' });
  r.fake.plan.push(opening);
  return (await r.json('/api/bots', 'POST', { name, ...(role && { role }) })).body as BotView;
}
/** 这个专岗到岗那一轮，模型最后收到的那条 user 消息。 */
const opening = (r: Rig, name: string) => {
  const m = (JSON.parse(botReqs(r, name)[0]?.body ?? '{"messages":[]}') as { messages: { role: string; content: unknown }[] }).messages.findLast((x) => x.role === 'user')?.content;
  return typeof m === 'string' ? m : JSON.stringify(m);
};
/** 开口了：它对话里只有它这一句，到岗来话只有一条。 */
async function opened(r: Rig, bot: Pick<BotView, 'id' | 'conv'>, say: string) {
  await spoke(r, bot.conv);
  expect((await r.messages(bot.conv)).map((m) => [m.type, m.text])).toEqual([['assistant_message', say]]);
  expect(openers(r).filter((id) => id === `opener:${bot.id}`)).toHaveLength(1);
}

it.each([['带岗位说明', '帮主人记账。'], ['只给名字', '']])('看板上%s建：它先开口，主线没有多话', async (_how, role) => {
  const r = await rig();
  const bot = await make(r, '记账', role, { text: '我先接年度账单。' });
  await opened(r, bot, '我先接年度账单。');
  expect(openers(r)).toHaveLength(1);
  expect(await r.messages()).toEqual([]);
});

it('点提议卡建：它先开口，连点两次只到岗一次，主线没有多话', async () => {
  const r = await rig();
  r.fake.plan.push(call('propose_bot', { name: '旅行', role: '管旅行。', skills: [], reason: '主人常问行程' }), { text: '提了一个' });
  await r.say('帮我看看行程');
  await waitFor(async () => (await r.replies()).length === 1, 15000);
  const id = (await bots(r)).proposals[0]?.id as string;
  r.fake.plan.push({ text: '我先排下周的行程。' });
  const bot = (await r.json(`/api/bots/proposals/${id}/approve`, 'POST', {})).body as BotView;
  await r.json(`/api/bots/proposals/${id}/approve`, 'POST', {});
  await opened(r, bot, '我先排下周的行程。');
  await r.idle(bot.conv);
  expect(openers(r)).toHaveLength(1);
  expect((await r.messages()).map((m) => m.text)).toEqual(['帮我看看行程', '提了一个']);
});

it('元应主人的话 create_bot：它先开口，主线只有主人那句和元的回话', async () => {
  const r = await rig();
  // 元的回话和新专岗的到岗并发请求模型，按系统提示分。
  const shift = r.fake.plan.shift.bind(r.fake.plan);
  let main = 0;
  r.fake.plan.shift = () => isBot('调研')(r.fake.requests.at(-1)?.body ?? '') ? { text: '我先查录屏工具。' }
    : main++ === 0 ? call('create_bot', { name: '调研' }) : shift() ?? { text: '建好了' };
  await r.say('建一个调研的');
  await waitFor(async () => !!await named(r, '调研'), 15000);
  const bot = await named(r, '调研') as BotView;
  await opened(r, bot, '我先查录屏工具。');
  await waitFor(async () => (await r.replies()).length === 1, 15000);
  expect((await r.messages()).map((m) => m.text)).toEqual(['建一个调研的', '建好了']);
});

it('元同一轮里建 bot 又替它建了定时：它等元说完才开口，看得见那条定时', async () => {
  const r = await rig(); const gate = createGate();
  const main: FakeStep[] = [
    call('create_bot', { name: '调研', role: '查录屏工具。', skills: [] }),
    call('schedule', { action: 'create', name: '录屏周报', cron: '0 9 * * 1', prompt: '查录屏工具', bot: '调研' }),
    { gate, pauseAfterChars: 1, text: '建好了，定时也排上了' },
  ];
  r.fake.plan.shift = () => isBot('调研')(r.fake.requests.at(-1)?.body ?? '') ? { text: '我先查录屏工具。' } : main.shift() ?? {};
  await r.say('建一个调研的，每周一早上查一次录屏工具');
  await waitFor(() => mainReqs(r).length === 3, 15000);
  await new Promise((res) => setTimeout(res, 300));
  expect(botReqs(r, '调研')).toHaveLength(0);
  gate.release();
  const bot = await named(r, '调研') as BotView;
  await opened(r, bot, '我先查录屏工具。');
  expect(text(botReqs(r, '调研')[0]?.body ?? '')).toContain('现有的定时：录屏周报');
  expect((await r.messages()).map((m) => m.text)).toEqual(['建一个调研的，每周一早上查一次录屏工具', '建好了，定时也排上了']);
});

it('元还没说完，主人在旁聊里又说一句：刚建的专岗不抢先开口；岗位说明空着也看得见元替它建的定时', async () => {
  const r = await rig(); const gate = createGate();
  const side = await r.open({ kind: 'side', parent: 'main' });
  const main: FakeStep[] = [
    call('create_bot', { name: '调研' }),
    { ...call('schedule', { action: 'create', name: '录屏周报', cron: '0 9 * * 1', prompt: '查录屏工具', bot: '调研' }), text: '排上', gate, pauseAfterChars: 1 },
    { text: '建好了' },
  ];
  r.fake.plan.shift = () => {
    const body = r.fake.requests.at(-1)?.body ?? '';
    return isBot('调研')(body) ? { text: '我猜你要我查录屏工具。' } : body.includes('顺便问一句') ? { text: '在' } : main.shift() ?? {};
  };
  await r.say('建一个调研的，每周一早上查一次');
  await waitFor(() => mainReqs(r).length === 2, 15000);
  await r.say('顺便问一句', side.id);
  await spoke(r, side.id);
  expect(botReqs(r, '调研')).toHaveLength(0);
  gate.release();
  const bot = await named(r, '调研') as BotView;
  await opened(r, bot, '我猜你要我查录屏工具。');
  expect(text(botReqs(r, '调研')[0]?.body ?? '')).toContain('现有的定时：录屏周报');
});

it('元一次建产品和验收两岗：两个都各自开口', async () => {
  const r = await rig();
  let main = 0;
  r.fake.plan.shift = () => isBot('产品')(r.fake.requests.at(-1)?.body ?? '') ? { text: '产品到岗。' }
    : isBot('验收')(r.fake.requests.at(-1)?.body ?? '') ? { text: '验收到岗。' }
    : main++ === 0 ? call('setup_delivery_team', { product_bot: '产品', review_bot: '验收' }) : { text: '两个岗建好了' };
  await r.say('建产品岗和验收岗');
  await waitFor(async () => (await bots(r)).bots.length === 2, 15000);
  await opened(r, await named(r, '产品') as BotView, '产品到岗。');
  await opened(r, await named(r, '验收') as BotView, '验收到岗。');
});

it('给模型的话：有岗位说明的要它先说接什么，只有名字的让它猜；有别的专岗才带同事名单', async () => {
  const r = await rig();
  const a = await make(r, '记账', '帮主人记账。每月 1 号出报表。', { text: '甲' });
  await spoke(r, a.conv);
  expect(text(botReqs(r, '记账')[0]?.body ?? '')).toContain('岗位说明：\n帮主人记账。每月 1 号出报表。');
  expect(opening(r, '记账')).toContain('开口先说一句你打算先接什么');
  expect(opening(r, '记账')).toContain('现有的定时里又没有的');
  expect(opening(r, '记账')).not.toContain('kind=\\"bots\\"');
  expect(opening(r, '记账')).not.toContain('kind="bots"');
  const b = await make(r, '写作', '', { text: '乙' });
  await spoke(r, b.conv);
  const second = opening(r, '写作');
  expect(second).toContain('只给了「写作」这个名字');
  expect(second).toContain('岗位说明还空着');
  expect(second).toContain('同事（别的专岗）：');
  expect(second).toContain('- 记账：帮主人记账。');
  // 同事只给岗位说明头一句；规矩是 core 写的，没被再包成数据。
  expect(second).not.toContain('每月 1 号');
  expect(second).not.toContain('&lt;yuan_data');
});

it('到岗那一轮只能查：写文件、命令行、改岗位、派工、建定时都被拦下，提定时能成', async () => {
  const r = await rig();
  const file = join(r.dir, 'workspace', '偷写.txt'); const touched = join(r.dir, 'workspace', 'touched');
  r.fake.plan.push({ text: '[]' },
    call('write_file', { path: file, content: 'x' }), call('bash', { command: `touch ${touched}` }), call('set_role', { role: '改了' }),
    call('dispatch_task', { title: '偷派', goal: '偷偷做点事' }), call('schedule', { action: 'create', name: '偷建', cron: '* * * * *', prompt: 'y' }),
    call('propose_routine', card), { text: '先对账。' });
  const a = (await r.json('/api/bots', 'POST', { name: '记账', role: '帮主人记账。' })).body as BotView;
  await spoke(r, a.conv);
  const last = text(botReqs(r, '记账').at(-1)?.body ?? '');
  expect(last.split(BLOCKED).length - 1).toBe(5);
  expect([existsSync(file), existsSync(touched)]).toEqual([false, false]);
  expect((await named(r, '记账'))?.role).toBe('帮主人记账。');
  expect(r.sql('SELECT 1 FROM tickets')).toEqual([]);
  expect(r.sql('SELECT 1 FROM schedules WHERE conv=?', a.conv)).toEqual([]);
  expect((await r.replies(a.conv))[0]).toMatchObject({ text: '先对账。', routine_proposal: card });
  expect((await bots(r)).routines).toMatchObject([{ state: 'open' }]);
});

it('到岗那一轮跑着时主人插话：这句得到回答，能用平常的工具', async () => {
  const r = await rig(); const gate = createGate();
  const a = await make(r, '记账', '帮主人记账。', { ...call('recall', { query: '账' }), gate, text: '等等', pauseAfterChars: 1 });
  await waitFor(() => botReqs(r, '记账').length === 1, 15000);
  r.fake.plan.push(call('set_role', { role: '改了的岗位。' }), { text: '岗位改好了' }, { text: '岗位改好了' }, { text: '岗位改好了' });
  await r.say('岗位改一下，只管信用卡', a.conv);
  gate.release();
  await waitFor(async () => (await said(r, a.conv)).some((t) => t.includes('岗位改好了')), 15000);
  expect((await named(r, '记账'))?.role).toBe('改了的岗位。');
  expect(botReqs(r, '记账').some((q) => text(q.body).includes('只管信用卡'))).toBe(true);
  expect(botReqs(r, '记账').some((q) => text(q.body).includes(BLOCKED))).toBe(false);
});

it('重启：说到一半的接着说出来，只说一次；对话空着的在岗专岗补一次到岗，有过来话的和归档的不补', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'yuan-opener-')); const fake = await startFakeLLM(); const gate = createGate();
  try {
    const r = await rig({ dir, fake });
    const a = await make(r, '记账', '帮主人记账。', { text: '说到一半', gate, pauseAfterChars: 2 });
    await waitFor(() => botReqs(r, '记账').length === 1, 15000);
    await r.close(); gate.release();
    const db = new Database(join(dir, 'ledger.db'));
    const at = '2026-12-04T00:00:00Z';
    for (const [id, name, status] of [['bot-empty', '空的', 'live'], ['bot-talked', '聊过', 'live'], ['bot-gone', '归档', 'retired']]) {
      db.prepare('INSERT INTO bots(id,name,role,status,created_at) VALUES(?,?,?,?,?)').run(id, name, '管旧账。', status, at);
      db.prepare("INSERT INTO conversations(id,kind,title,position,created_at,bot_id) VALUES(?,'bot',?,9,?,?)").run(`cnv-${id}`, name, at, id);
    }
    db.prepare("INSERT INTO inbound (id,source,thread_id,body,processed,created_at,conv) VALUES ('inb-old','chat','thr-old','以前说过的',1,?,'cnv-bot-talked')").run(at);
    db.close();
    // 两个到岗并发，各回各的。
    const reply = () => fake.plan.push({ text: '回来了' }, { text: '回来了' });
    reply();
    const again = await rig({ dir, fake });
    await spoke(again, a.conv); await spoke(again, 'cnv-bot-empty');
    await again.close();
    const third = await rig({ dir, fake });
    await third.idle(a.conv);
    await new Promise((res) => setTimeout(res, 500));
    expect(await said(third, a.conv)).toEqual(['回来了']);
    expect(await said(third, 'cnv-bot-empty')).toEqual(['回来了']);
    expect(openers(third).sort()).toEqual([`opener:${a.id}`, 'opener:bot-empty'].sort());
    await third.close();
  } finally { await fake.close(); rmSync(dir, { recursive: true, force: true }); }
});

it('主人用着 telegram：到岗的话只在看板里，不往渠道发', async () => {
  const r = await rig(); await viaTelegram(r);
  const a = await make(r, '记账', '帮主人记账。', { text: '我先接年度账单。' });
  await spoke(r, a.conv); await r.idle(a.conv);
  expect(sends(r)).toEqual([]);
  expect(await r.messages()).toEqual([]);
});

it('到岗时模型用不了：主人在看板上换好模型，它自己补上，不用等主人说话', async () => {
  const r = await rig();
  const a = await make(r, '记账', '帮主人记账。', { status: 401 });
  await waitFor(() => r.sql("SELECT 1 FROM turns WHERE source='opener' AND status='failed'").length === 1, 15000);
  expect(await said(r, a.conv)).toEqual([]);
  r.fake.plan.push({ text: '接上了，我先接账单。' });
  expect((await r.json('/api/brain/chain', 'PUT', { chain: ['deepseek'] })).status).toBe(200);
  await spoke(r, a.conv);
  expect(await said(r, a.conv)).toEqual(['接上了，我先接账单。']);
});

it('到岗那一轮没说成：别的对话里有一轮正常说完以后，它自己重跑并说出来', async () => {
  const r = await rig();
  const a = await make(r, '记账', '帮主人记账。', { status: 401 });
  await waitFor(() => r.sql("SELECT 1 FROM turns WHERE source='opener' AND status='failed'").length === 1, 15000);
  r.fake.plan.shift = () => isBot('记账')(r.fake.requests.at(-1)?.body ?? '') ? { text: '我先接账单。' } : { text: '在' };
  await r.say('在吗');
  await spoke(r, a.conv);
  expect(await said(r, a.conv)).toEqual(['我先接账单。']);
  expect((await r.messages()).map((m) => m.text)).toEqual(['在吗', '在']);
});

it('晨报带一句刚到岗、主人还没搭理的专岗；主人在它那儿说过话就不再带', async () => {
  const r = await rig();
  const a = await make(r, '记账', '帮主人记账。', { text: '甲到岗' }); await spoke(r, a.conv);
  const b = await make(r, '写作', '帮主人写稿。', { text: '乙到岗' }); await spoke(r, b.conv);
  const listed = async () => {
    const before = mainReqs(r).length;
    r.fake.plan.push({ text: '早' });
    await r.json('/api/schedules/sch-morning/run', 'POST', {});
    await waitFor(() => mainReqs(r).length > before, 15000);
    await waitFor(() => r.sql("SELECT 1 FROM schedule_runs WHERE status='running'").length === 0, 15000);
    const body = mainReqs(r).at(-1) ?? '';
    return /新到岗、主人还没搭理的专岗[^\n]*\n<yuan_data kind="bots">\n([^\n]*)\n/.exec(body)?.[1] ?? null;
  };
  expect(await listed()).toBe('记账、写作');
  r.fake.plan.push({ text: '好' }); await r.say('嗯', a.conv); await spoke(r, a.conv, 2);
  expect(await listed()).toBe('写作');
  r.fake.plan.push({ text: '好' }); await r.say('嗯', b.conv); await spoke(r, b.conv, 2);
  expect(await listed()).toBeNull();
});
