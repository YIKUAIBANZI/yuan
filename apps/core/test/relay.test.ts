// 清单里几个专岗接力：真 core + 假模型。看的是主人看得见的：自己往下走、元什么时候被叫醒、改要求只重做哪几步、重启接着做。
import { existsSync, mkdirSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import type { PlanView, TasksResponse } from '@yuan/shared';
import { boot, botReqs, call, createGate, isMain, mainReqs, make, replied, route, text, toolsOf, type Rig } from './bots-assign-rig.ts';
import { waitFor } from './helpers.ts';

const STEPS = [
  { key: 'research', title: '调研三款录屏工具', expect: '对比要点', bot: '调研', checks: ['三款都查到', '每个价格有出处'], avoid: '不写稿' },
  { key: 'draft', title: '写推荐稿', expect: '一份稿子', bot: '写作', checks: ['有开头结尾'], after: ['research'] },
  { key: 'price', title: '核价格', expect: '核过价格的稿子', bot: '核价', checks: ['价格都对过官网'], after: ['draft'] },
];
const yes = (n: number) => Array.from({ length: n }, (_, i) => ({ n: i + 1, met: 'yes', how: '看过' }));
const hand = (summary: string, n: number, more: object = {}) => call('hand_back', { summary, checks: yes(n), ...more });
const plan = async (r: Rig): Promise<PlanView | undefined> => ((await r.json('/api/tasks')).body as TasksResponse).plans[0];
const steps = async (r: Rig) => (await plan(r))?.steps.map((s) => `${s.key}=${s.status}`).join(' ') ?? '';
const reach = (r: Rig, want: string) => waitFor(async () => (await steps(r)).includes(want), 15000);
// 清单号等主人说了话才有：发给模型的那一刻再从账本里取。
const judge = (r: Rig, key: string, verdict = 'pass', note?: string) => call('judge_step', {
  get plan_id() { return r.sql<{ id: string }>('SELECT id FROM plans')[0]?.id; }, key, verdict, ...(note && { note }),
});

async function crew() {
  const r = await boot({ workers: true, scene: 'silent' }); const R = route(r);
  for (const name of ['调研', '写作', '核价']) await make(r, name);
  mkdirSync(join(r.dir, 'workspace'), { recursive: true });
  const file = (name: string) => { const p = join(r.dir, 'workspace', name); writeFileSync(p, name); return realpathSync(p); };
  const start = async (...later: Parameters<typeof R.main.push>) => { R.main.push(call('plan', { title: '录屏工具推荐', steps: STEPS }), { text: '安排好了' }, ...later); await r.say('调研三款录屏工具，写推荐稿，再核价格'); };
  return { r, R, file, start };
}

it('三个专岗自己接着往下走，元只在最后被叫醒一次；下一个人收到主人原话和上一步的交接单，不带过程', async () => {
  const { r, R, file, start } = await crew(); const draft = file('稿子.md');
  R.bot('调研').push(call('web_search', { query: '一段很长的搜索过程' }), hand('OBS 免费，Loom 每月 15 刀', 2, { decisions: ['只看 Mac 版'] }), { text: '查完了' });
  R.bot('写作').push(hand('稿子写好了', 1, { outputs: [{ path: draft, what: '初稿' }] }), { text: '写完了' });
  R.bot('核价').push(hand('价格都对', 1, { outputs: [{ path: draft, what: '定稿' }] }), { text: '核完了' });
  await start(judge(r, 'price'), { text: '稿子好了，价格核过' });
  await replied(r, '稿子好了，价格核过');

  expect(r.sql("SELECT 1 FROM inbound WHERE source='plan'")).toHaveLength(1);
  expect(r.sql("SELECT 1 FROM inbound WHERE source='bot'")).toHaveLength(0);
  const write = text(botReqs(r, '写作')[0]?.body ?? '');
  expect(write).toContain('调研三款录屏工具，写推荐稿，再核价格');
  expect(write).toContain('OBS 免费，Loom 每月 15 刀');
  expect(write).toContain('只看 Mac 版');
  expect(write).not.toContain('一段很长的搜索过程');
  expect(text(botReqs(r, '核价')[0]?.body ?? '')).toContain(draft);
  // 最后一步交的文件跟着元那句话走。
  expect(r.sql<{ path: string }>("SELECT path FROM agent_files WHERE turn_id LIKE 'turn-plan:%'").map((f) => f.path)).toEqual([draft]);
  expect((await plan(r))?.status).toBe('done');
}, 40000);

it('有一条没验到就停下叫醒元，不往下传；元让重做，它拿着上一版和要改的再做，只许一次', async () => {
  const { r, R, start } = await crew();
  R.bot('调研').push(call('hand_back', { summary: 'Loom 价格没查到', checks: [{ n: 1, met: 'yes', how: '看过' }, { n: 2, met: 'unknown', how: '官网打不开' }] }), { text: '差一个' });
  R.bot('调研').push(hand('补上了，15 刀', 2), { text: '补好了' }); R.bot('写作').push({ text: '忘了填' });
  await start(judge(r, 'research', 'redo', '去定价页查 Loom'), { text: 'NO_REPLY' });
  await waitFor(() => mainReqs(r).some((b) => b.includes('官网打不开')), 15000);
  await reach(r, 'research=passed');
  const again = text(botReqs(r, '调研').at(-1)?.body ?? '');
  expect(again).toContain('去定价页查 Loom');
  expect(again).toContain('Loom 价格没查到');
  expect(botReqs(r, '写作').every((q) => text(q.body).includes('补上了，15 刀'))).toBe(true);
}, 40000);

it('交接单填不全、文件不在，当场退回去让它补', async () => {
  const { r, R, start } = await crew();
  R.bot('调研').push(call('hand_back', { summary: '好了', checks: [{ n: 1, met: 'yes', how: '看过' }] }), hand('好了', 2, { outputs: [{ path: '没有.md', what: '表' }] }), hand('好了', 2), { text: '好了' });
  R.bot('写作').push({ text: '忘了填单子' });
  await start(); await reach(r, 'draft=judging');
  const reqs = botReqs(r, '调研').map((q) => text(q.body));
  expect(reqs[1]).toContain('第 2 条没填：每个价格有出处');
  expect(reqs[2]).toContain('没有这个文件：没有.md');
  // 忘了填的不算过，由元看。
  expect((await plan(r))?.steps[1]?.hand?.checks).toEqual([{ item: '有开头结尾', met: 'unknown', how: '' }]);
}, 40000);

it('中途改要求：改到的那步和等它的重做，前面做好的不动', async () => {
  const { r, R, start } = await crew();
  R.bot('调研').push(hand('三款都查了', 2), { text: '查完了' });
  R.bot('写作').push(hand('正经的稿子', 1), { text: '写完了' });
  const hold = createGate();
  R.bot('核价').push({ gate: hold, pauseAfterChars: 1, text: '停了' });
  await start(); await waitFor(() => botReqs(r, '核价').length === 1, 15000);
  R.bot('写作').push(hand('轻松的稿子', 1), { text: '改完了' });
  R.bot('核价').push(hand('价格都对', 1), { text: '核完了' });
  const id = (await plan(r))?.id;
  R.main.push(call('plan', { plan_id: id, title: '录屏工具推荐', reason: '语气要轻松', steps: STEPS.map((s) => s.key === 'draft' ? { ...s, expect: '一份语气轻松的稿子' } : s) }), { text: '改了，调研不重做' });
  await r.say('稿子语气轻松点'); await replied(r, '改了，调研不重做');
  hold.release(); await reach(r, 'price=judging');
  expect(r.sql("SELECT 1 FROM tickets t JOIN bots b ON b.id=t.bot_id WHERE b.name='调研'")).toHaveLength(1);
  const again = text(botReqs(r, '写作').at(-1)?.body ?? '');
  expect(again).toContain('正经的稿子'); // 在上一版上改
  expect(again).toContain('稿子语气轻松点');
  expect(text(botReqs(r, '核价').at(-1)?.body ?? '')).toContain('轻松的稿子');
}, 40000);

it('步骤里专岗的名字大小写写错也派给它，清单上记它现在的名字', async () => {
  const { r, R } = await crew(); await make(r, 'Ops');
  R.bot('Ops').push(hand('看过了', 1), { text: '看完了' });
  R.main.push(call('plan', { title: '巡检', steps: [{ key: 'look', title: '看一眼', expect: '一句话', bot: 'ops', checks: ['看了'] }] }), { text: '派了' });
  await r.say('让 ops 看一眼'); await reach(r, 'look=judging');
  expect((await plan(r))?.steps[0]?.bot?.name).toBe('Ops');
}, 40000);

it('做到一半重启：接着做完，不重复交付', async () => {
  const { r, R, start } = await crew();
  R.bot('调研').push(hand('三款都查了', 2), { text: '查完了' });
  R.bot('写作').push({ gate: createGate(), pauseAfterChars: 1, text: '没说完' });
  await start(); await waitFor(() => botReqs(r, '写作').length === 1, 15000);
  await r.close();
  R.bot('写作').push(hand('稿子写好了', 1), { text: '写完了' }); R.bot('核价').push(hand('都对', 1), { text: '核完了' });
  const again = await boot({ workers: true, scene: 'silent', dir: r.dir, fake: r.fake });
  await reach(again, 'price=judging');
  expect(again.sql('SELECT 1 FROM tickets WHERE bot_id IS NOT NULL')).toHaveLength(3);
}, 60000);

it('交了又不见的文件：停下告诉主人，下一步不开工', async () => {
  const { r, R, file, start } = await crew(); const p = file('要点.md');
  const hold = createGate();
  R.bot('调研').push(hand('写在文件里', 2, { outputs: [{ path: p, what: '要点' }] }), { gate: hold, pauseAfterChars: 1, text: '查完了' });
  await start(); await waitFor(() => botReqs(r, '调研').length === 2, 15000);
  unlinkSync(p); expect(existsSync(p)).toBe(false); hold.release();
  await waitFor(async () => (await plan(r))?.status === 'stopped', 15000);
  expect((await plan(r))?.steps[1]?.note).toContain('要点.md');
  expect(botReqs(r, '写作')).toHaveLength(0);
}, 40000);

it('写作问调研一句：直接送到、答完接着做，元不用转；第二次被挡', async () => {
  const { r, R, start } = await crew();
  R.bot('调研').push(hand('三款都查了', 2), { text: '查完了' });
  R.bot('写作').push(call('ask_peer', { to: '调研', question: 'Loom 是按人收费吗' }), { text: '在等调研' });
  R.bot('调研').push(call('write_file', { path: 'x.md', content: '改一下' }), { text: '按人，每人每月 15 刀' });
  R.bot('写作').push(call('ask_peer', { to: '调研', question: '再问一句' }), hand('稿子写好了', 1), { text: '写完了' });
  await start(); await reach(r, 'draft=passed');
  const asked = botReqs(r, '调研').at(-1)?.body ?? '';
  expect(text(asked)).toContain('Loom 是按人收费吗');
  // 同一段会话，工具清单不能变；答一句的这一轮动手会被挡下。
  expect(toolsOf(asked)).toEqual(toolsOf(botReqs(r, '调研')[0]?.body ?? ''));
  expect(text(asked)).toContain('这一轮只是答下一步问的一句');
  const reqs = botReqs(r, '写作').map((q) => text(q.body));
  expect(reqs.some((b) => b.includes('「调研」回答了你') && b.includes('按人，每人每月 15 刀'))).toBe(true);
  expect(reqs.some((b) => b.includes('这一步已经问过一次了'))).toBe(true);
  expect(r.fake.requests.filter((q) => isMain(q.body) && text(q.body).includes('按人收费'))).toHaveLength(0);
  expect((await plan(r))?.steps[1]?.asks).toMatchObject([{ to: '调研', question: 'Loom 是按人收费吗', answer: '按人，每人每月 15 刀' }]);
}, 40000);

it('上一步也答不了：转给元', async () => {
  const { r, R, start } = await crew();
  R.bot('调研').push(hand('三款都查了', 2), { text: '查完了' });
  R.bot('写作').push(call('ask_peer', { to: '调研', question: '要不要写竞品' }), { text: '在等' });
  R.bot('调研').push(call('ask_yuan', { question: '这个该主人定' }), { text: '答不了' });
  await start();
  await waitFor(() => mainReqs(r).some((b) => b.includes('要不要写竞品') && b.includes('该主人定')), 15000);
}, 40000);

it('清单写得不对当场退回：没这个岗、没写怎么算好、超过三个岗', async () => {
  const { r, R } = await crew(); await make(r, '校对');
  const four = [...STEPS, { key: 'proof', title: '校对', expect: '定稿', bot: '校对', checks: ['没错字'], after: ['price'] }];
  R.main.push(call('plan', { title: 'x', steps: [{ ...STEPS[0], bot: '没有的' }] }), call('plan', { title: 'x', steps: [{ ...STEPS[0], checks: undefined }] }), call('plan', { title: 'x', steps: four }), { text: '写不成' });
  await r.say('安排一下'); await replied(r, '写不成');
  const last = mainReqs(r).at(-1) ?? '';
  for (const s of ['没有叫「没有的」的专岗', '要写 checks', '最多 3 个专岗']) expect(last).toContain(s);
  expect(await plan(r)).toBeUndefined();
}, 40000);

it('同一个专岗手上有一件时又来一件：两件一起做，各交各的', async () => {
  const { r, R } = await crew(); const hold = createGate();
  const job = (title: string) => call('assign_bot', { bot: '调研', title, goal: title, deliverable: '要点', acceptance: ['查到了'] });
  R.bot('调研').push({ gate: hold, pauseAfterChars: 1, text: '甲查完了' }, { text: '乙查完了' });
  R.main.push(job('查甲'), { text: '交了甲' }, job('查乙'), { text: '交了乙' });
  await r.say('查甲'); await replied(r, '交了甲'); await waitFor(() => botReqs(r, '调研').length === 1, 15000);
  await r.say('再查乙');
  const state = (title: string) => r.sql<{ status: string }>('SELECT status FROM tickets WHERE title=?', title)[0]?.status;
  await waitFor(() => state('查乙') === 'ended', 15000);
  expect(state('查甲')).toBe('running');
  hold.release(); await waitFor(() => state('查甲') === 'ended', 15000);
  const conv = r.sql<{ conv: string }>("SELECT c.id AS conv FROM conversations c JOIN bots b ON b.id=c.bot_id WHERE b.name='调研'")[0]?.conv ?? '';
  expect((await r.replies(conv)).map((m) => m.text)).toEqual(expect.arrayContaining(['甲查完了', '乙查完了']));
}, 40000);

it('最后一步只核对、没交文件：主人收到的是前一步那份，元也知道是哪份', async () => {
  const { r, R, file, start } = await crew(); const draft = file('稿子.md');
  R.bot('调研').push(hand('查到了', 2), { text: '查完了' });
  R.bot('写作').push(hand('稿子写好了', 1, { outputs: [{ path: draft, what: '稿子' }] }), { text: '写完了' });
  R.bot('核价').push(hand('价格都对', 1), { text: '核完了' });
  await start(judge(r, 'price'), { text: '稿子好了' });
  await replied(r, '稿子好了');
  expect(mainReqs(r).some((b) => b.includes(`自动跟在你那句话后面，不用写路径：${draft}`))).toBe(true);
  expect(r.sql<{ path: string }>("SELECT path FROM agent_files WHERE turn_id LIKE 'turn-plan:%'").map((f) => f.path)).toEqual([draft]);
}, 40000);

it('专岗做完、下一步是工人：工人的任务书里单有一节上一步的要求和交来的话', async () => {
  const { r, R } = await crew();
  R.bot('调研').push(hand('OBS 免费', 2, { open: ['Loom 价格没做'] }), { text: '查完了' });
  R.main.push(call('plan', { title: '录屏', steps: [STEPS[0], { key: 'page', title: '做网页', expect: '一个网页', worker: 'claude-code', after: ['research'] }] }), { text: '安排好了' }, judge(r, 'research'), { text: 'NO_REPLY' });
  await r.say('调研录屏工具再做个网页');
  const brief = () => r.sql<{ brief: string }>('SELECT brief FROM tickets WHERE bot_id IS NULL AND brief IS NOT NULL')[0]?.brief;
  await waitFor(() => !!brief(), 20000);
  const pack = JSON.parse(brief() ?? '{}') as { upstream: string; context: string };
  for (const s of ['【调研三款录屏工具】调研 交来', '它当时要做的：对比要点', 'OBS 免费', 'Loom 价格没做']) expect(pack.upstream).toContain(s);
  expect(pack.context).not.toContain('OBS 免费');
}, 40000);
