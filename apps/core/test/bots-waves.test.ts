// 专岗派工人分几波做：一波都结束了才叫它看结果，整件做完只交回元一次。
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve, basename } from 'node:path';
import { expect, it } from 'vitest';
import type { PlanView, TasksResponse } from '@yuan/shared';
import { MemoryWriter } from '../src/memory/writer.ts';
import { assign, boot, botReqs, call, job, make, mainReqs, replied, route, task, text, until, type Rig } from './bots-assign-rig.ts';
import { waitFor } from './helpers.ts';
import { platform } from '../src/platform/index.ts';

type Back = { kind: string; text: string; files?: string[]; undone?: string[] };
const dispatch = (names: string[], more: object = {}) => ({ text: '', toolCalls: names.map((name) => ({ name: 'dispatch_task', id: `d-${name}`,
  arguments: { worker: 'claude-code', completion: [], title: name, goal: `产出=${name}`, ...more } })) });
const kids = (r: Rig) => r.sql<{ id: string; title: string; status: string; outcome: string | null; mandate: string }>(
  "SELECT id,title,status,outcome,mandate FROM tickets WHERE json_extract(mandate,'$.for_ticket') IS NOT NULL ORDER BY rowid");
const kid = (r: Rig, title: string) => kids(r).find((k) => k.title === title);
const ended = (r: Rig, ...titles: string[]) => waitFor(() => titles.every((t) => kid(r, t)?.status === 'ended'), 30000);
const backs = (r: Rig) => r.sql<{ body: string }>("SELECT body FROM inbound WHERE source='bot' ORDER BY rowid").map((b) => JSON.parse(b.body) as Back);
const reports = (r: Rig) => r.sql<{ body: string }>("SELECT body FROM inbound WHERE source='report' ORDER BY rowid").map((b) => b.body);
const asked = (r: Rig, name = '记账') => botReqs(r, name).map((q) => text(q.body));
const cancel = async (r: Rig, title: string) => expect((await r.json(`/api/tasks/${kid(r, title)?.id}/cancel`, 'POST', {})).status).toBe(202);

/** 一个专岗、一个带闸的假工人：open() 放行名字带「慢」的那些。 */
async function setup() {
  const gate = join(process.env['TMPDIR'] ?? '/tmp', `yuan-waves-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  const r = await boot({ workers: true, scene: `doc:${gate}` }); const R = route(r);
  const bot = await make(r);
  return { r, R, bot, open: () => writeFileSync(gate, '') };
}

it('两波：都结束了才叫它一次；做坏的补上后只交回一次，带着没做成的那张和文件，同在一个项目目录', async () => {
  const { r, R, open } = await setup();
  R.main.push(assign(job), { text: '交了' }, { text: '都好了' });
  R.bot('记账').push(dispatch(['甲', '慢坏']), { text: '派了两个' }, dispatch(['补']), { text: '重派了' }, { text: '齐了' });
  await r.say('让记账对账');
  await ended(r, '甲');
  // 一波里先做完的不单独叫它。
  // 账上记下甲结束的那一下，发不发汇报已经定了。
  await waitFor(() => r.sql("SELECT 1 FROM report_facts WHERE op_id LIKE ?", `ticket:${kid(r, '甲')?.id}:%:ended:%`).length === 1, 15000);
  expect(reports(r)).toEqual([]);
  open();
  await until(r, (t) => t.ticket_status === 'ended'); await replied(r, '都好了');

  expect(kid(r, '慢坏')?.outcome).toBe('failed');
  expect(asked(r)).toHaveLength(5);
  expect(backs(r)).toHaveLength(1);
  expect(backs(r)[0]).toMatchObject({ kind: 'result', text: '齐了', undone: ['「慢坏」失败了'] });
  const dir = join(realpathSync(r.dir), 'workspace', 'tasks', '对账');
  const mandates = kids(r).map((k) => JSON.parse(k.mandate) as { task_dir: string; project_dir: string });
  expect(mandates.map((m) => m.project_dir)).toEqual([dir, dir, dir]);
  expect(backs(r)[0]?.files?.map((f) => basename(f))).toEqual(['甲.md', '补.md']);
  expect(mainReqs(r).at(-1)).toContain('名下没做成的：「慢坏」失败了');
  // 工人的活专岗看过就算，不摆到主人面前等他收。
  const owner = r.sql<{ id: string }>('SELECT id FROM tickets WHERE bot_id IS NOT NULL')[0]?.id;
  const { tasks } = (await r.json('/api/tasks', 'GET')).body as TasksResponse;
  expect(tasks.filter((t) => t.title === '甲' || t.title === '补').map((t) => t.used_by)).toEqual([owner, owner]);
}, 90000);

it('专岗自己附了成品：交回元只带那一份，工人的中间稿不带', async () => {
  const { r, R } = await setup();
  R.main.push(assign(job), { text: '交了' }, { text: '都好了' });
  R.bot('记账').push(dispatch(['甲', '乙']), { text: '派了两个' }, call('send_file', { path: '甲.md' }), { text: '齐了' });
  await r.say('让记账对账');
  await until(r, (t) => t.ticket_status === 'ended'); await replied(r, '都好了');
  expect(backs(r)[0]?.files?.map((f) => basename(f))).toEqual(['甲.md']);
}, 90000);

it('一波第五个、第四波派不出去，话说清为什么；之后还能问元', async () => {
  const { r, R } = await setup();
  R.main.push(assign(job), { text: '交了' }, { text: '它在问' });
  R.bot('记账').push(dispatch(['a1', 'a2', 'a3', 'a4', 'a5']), { text: '一波' }, dispatch(['b']), { text: '二波' }, dispatch(['c']), { text: '三波' },
    dispatch(['d']), call('ask_yuan', { question: '还缺一块怎么办' }), { text: '卡住了' });
  await r.say('让记账对账');
  await until(r, (t) => t.ticket_status === 'waiting_user');
  expect(kids(r).map((k) => k.title)).toEqual(['a1', 'a2', 'a3', 'a4', 'b', 'c']);
  expect(asked(r)[1]).toContain('这一波已经派了 4 个工人');
  expect(asked(r).at(-2)).toContain('这件活已经派过 3 波工人');
  expect(backs(r)).toMatchObject([{ kind: 'question', text: '还缺一块怎么办' }]);
}, 120000);

/** 派一个工人，做完叫它看结果时让那一轮停在半路。 */
async function midReview() {
  const s = await setup();
  s.R.main.push(assign(job), { text: '交了' });
  s.R.bot('记账').push(dispatch(['甲']), { text: '派了' }, { hang: true });
  await s.r.say('让记账对账');
  await waitFor(() => asked(s.r).length === 3, 30000);
  return s;
}
const reboot = (r: Rig) => boot({ dir: r.dir, fake: r.fake, workers: true });

it('看结果那一轮被重启打断：重来，只交回一次', async () => {
  const { r, R } = await midReview(); await r.close();
  R.bot('记账').push({ text: '看完了' }); R.main.push({ text: '好' });
  const again = await reboot(r);
  await until(again, (t) => t.ticket_status === 'ended'); await replied(again, '好');
  expect(backs(again)).toMatchObject([{ kind: 'result', text: '看完了' }]);
}, 90000);

it('话进了流水、账没写就断：重启后照那句交回一次', async () => {
  const { r, R, bot } = await midReview();
  const report = r.sql<{ id: string }>("SELECT id FROM inbound WHERE source='report'")[0]?.id ?? '';
  await r.close();
  new MemoryWriter({ dataDir: r.dir, deviceId: 'mac', timezone: 'Asia/Shanghai' })
    .assistant('看完了', `turn-${report}`, [report], `thr-${bot.conv}`, 'web', true, undefined, undefined, { conv: bot.conv });
  R.main.push({ text: '好' });
  const again = await reboot(r);
  await until(again, (t) => t.ticket_status === 'ended'); await replied(again, '好');
  expect(backs(again)).toMatchObject([{ kind: 'result', text: '看完了' }]);
  expect((await task(again))?.outcome).toBe('done');
  expect(asked(again)).toHaveLength(3);
}, 90000);

it('看结果那一轮主人点停：这件活算没做成，不再派', async () => {
  const { r, R, bot } = await midReview();
  R.main.push({ text: '停了' });
  await r.json('/api/agent/stop', 'POST', { conv: bot.conv });
  await until(r, (t) => t.status === 'failed'); await replied(r, '停了');
  expect(backs(r)).toMatchObject([{ kind: 'failed', text: '主人停了这一轮' }]);
  expect(kids(r)).toHaveLength(1);
  // 这件没做成，工人交的就回到主人手里，等他自己定。
  const { tasks } = (await r.json('/api/tasks', 'GET')).body as TasksResponse;
  expect(tasks.find((t) => t.id === kids(r)[0]?.id)).toMatchObject({ outcome: 'done' });
  expect(tasks.find((t) => t.id === kids(r)[0]?.id)?.used_by).toBeUndefined();
}, 90000);

it('接力那步：看结果时能问上一步，派第二波后填单；没做成的写进交接单，清单自己往下走', async () => {
  const { r, R } = await setup(); await make(r, '调研'); await make(r, '核价');
  const hand = (summary: string) => call('hand_back', { summary, checks: [{ n: 1, met: 'yes', how: '看过' }] });
  const step = (key: string, bot: string, after: string[] = []) => ({ key, title: `步${key}`, expect: '一份稿子', bot, checks: ['做到了'], after });
  R.main.push(call('plan', { title: '录屏', steps: [step('a', '调研'), step('b', '记账', ['a']), step('c', '核价', ['b'])] }), { text: '安排好了' });
  R.bot('调研').push(hand('查到了'), { text: '查完了' }, { text: '按人收费' });
  R.bot('记账').push(dispatch(['坏', '好']), { text: '派了' }, call('ask_peer', { to: '调研', question: '按人收费吗' }), { text: '在等' },
    dispatch(['补']), { text: '又派了' }, hand('写好了'), { text: '交了' });
  R.bot('核价').push({ text: '核完了' });
  await r.say('做一份'); await waitFor(() => botReqs(r, '核价').length > 0, 45000);

  expect(asked(r).some((b) => b.includes('「调研」回答了你') && b.includes('按人收费'))).toBe(true);
  expect(kids(r).map((k) => k.title)).toEqual(['坏', '好', '补']);
  const plan = ((await r.json('/api/tasks')).body as TasksResponse).plans[0] as PlanView;
  expect(plan.steps.map((s) => s.status).slice(0, 2)).toEqual(['passed', 'passed']);
  expect(plan.steps[1]?.hand).toMatchObject({ summary: '写好了', decisions: ['名下没做成的：「坏」失败了'] });
  expect(backs(r)).toEqual([]);
}, 120000);

it('一波全被主人停掉：也叫它一次', async () => {
  const { r, R } = await setup();
  R.main.push(assign(job), { text: '交了' }, { text: '知道了' });
  R.bot('记账').push(dispatch(['慢一', '慢二']), { text: '派了' }, { text: '都停了，没做成' });
  await r.say('让记账对账');
  await waitFor(() => asked(r).length === 2 && kids(r).length === 2, 30000);
  await cancel(r, '慢一'); await cancel(r, '慢二');
  await until(r, (t) => t.ticket_status === 'ended'); await replied(r, '知道了');
  expect(asked(r)).toHaveLength(3);
  expect(backs(r)).toMatchObject([{ text: '都停了，没做成', undone: ['「慢一」被停了', '「慢二」被停了'] }]);
}, 90000);

it('一个停在核实、一个做完：卡住的马上报、那一轮派不了活；做完的压着，都结束了才叫它接着做', async () => {
  const { r, R, bot } = await setup();
  const repo = join(r.work, 'repo'); mkdirSync(repo);
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: repo });
  git('init', '-q', '-b', 'main'); git('commit', '-q', '--allow-empty', '-m', 'i');
  R.main.push(assign(job), { text: '交了' }, { text: '好' });
  R.bot('记账').push({ text: '', toolCalls: [...dispatch(['甲']).toolCalls, ...dispatch(['核'], { repo, completion: ['new_commit'], acceptance: [{ kind: 'command', cmd: 'false' }] }).toolCalls] }, { text: '派了' },
    dispatch(['偷派']), { text: '有一个卡住了' }, { text: '收尾了' });
  await r.say('让记账对账');
  await replied(r, '有一个卡住了', bot.conv);
  await ended(r, '甲');
  expect(kid(r, '核')?.status).toBe('waiting_user');
  expect(kids(r).map((k) => k.title)).toEqual(['甲', '核']);
  expect((await task(r))?.ticket_status).toBe('running');
  expect(asked(r)).toHaveLength(4);
  expect(asked(r)[3]).toContain('只能查，不能动手');

  await cancel(r, '核');
  await until(r, (t) => t.ticket_status === 'ended');
  expect(asked(r)).toHaveLength(5);
  expect(asked(r)[4]).toContain('派的工人都结束了');
  expect(backs(r)).toMatchObject([{ kind: 'result', text: '收尾了', undone: ['「核」被停了'] }]);
}, 120000);

it('在等元回答时工人都做完了：票不收，答完再收', async () => {
  const { r, R, open } = await setup();
  R.main.push(assign(job), { text: '交了' }, { text: '它在问' });
  R.bot('记账').push({ text: '', toolCalls: [...dispatch(['慢甲']).toolCalls, ...call('ask_yuan', { question: '按哪张卡' }).toolCalls ?? []] }, { text: '派了，也问了' },
    dispatch(['偷派']), { text: '工人回来了' });
  await r.say('让记账对账'); await replied(r, '它在问');
  open(); await ended(r, '慢甲');
  await waitFor(() => asked(r).length === 4, 30000);
  await waitFor(() => r.sql("SELECT 1 FROM inbound WHERE source='report' AND processed=1").length === 1, 15000);
  expect((await task(r))?.ticket_status).toBe('waiting_user');
  expect(asked(r)[3]).toContain('只能查，不能动手');
  expect(kids(r)).toHaveLength(1);
  expect(backs(r)).toHaveLength(1);

  const id = (await task(r))?.id;
  R.main.push(call('answer_bot', { ticket: id, answer: '招行' }), { text: '答了' }, { text: '做完了' });
  R.bot('记账').push({ text: '按招行收尾' });
  await r.say('招行'); await until(r, (t) => t.ticket_status === 'ended');
  expect(backs(r).map((b) => b.kind)).toEqual(['question', 'result']);
  expect(backs(r)[1]?.files?.map((f) => basename(f))).toEqual(['慢甲.md']);
}, 90000);

it('元自己派的两个工人照旧：先做完的先报，不等另一个', async () => {
  const { r, R, open } = await setup();
  R.main.push(dispatch(['甲', '慢乙']), { text: '派了' }, { text: '甲好了' }, { text: '乙也好了' });
  await r.say('做两件');
  await replied(r, '甲好了');
  expect(reports(r)).toHaveLength(1);
  expect(r.sql("SELECT 1 FROM tickets WHERE title='慢乙' AND status<>'ended'")).toHaveLength(1);
  open(); await replied(r, '乙也好了');
  expect(reports(r)).toHaveLength(2);
}, 90000);

const write = (path: string, content: string) => call('write_file', { path, content });
const ticketOf = (r: Rig, title: string) => r.sql<{ id: string }>('SELECT id FROM tickets WHERE bot_id IS NOT NULL AND title=?', title)[0]?.id;
const botDirs = (r: Rig) => r.sql<{ mandate: string }>('SELECT mandate FROM tickets WHERE bot_id IS NOT NULL ORDER BY rowid').map((t) => JSON.parse(t.mandate) as { project_dir: string; task_dir: string });

it('单独交的活写在自己目录，相对路径和命令都落在里面；填 continue_from 接着做落回原目录、在原件上改', async () => {
  const { r, R } = await setup(); const ws = join(realpathSync(r.dir), 'workspace'); const dir = join(ws, 'tasks', '对账');
  R.main.push(assign(job), { text: '交了' }, { text: '一好了' });
  R.bot('记账').push(write('表.md', '一'), call('bash', { command: `${platform.info.os === 'windows' ? 'pwd -W' : 'pwd'} > 在哪.txt` }), call('send_file', { path: '表.md' }), { text: '写好了' });
  await r.say('让记账对账'); await replied(r, '一好了');
  expect(asked(r)[0]).toContain(`文件都写到 ${dir}，`);
  expect(asked(r)[0]).not.toContain('接着做原来的项目');
  // Git Bash 的 pwd 印它自己的写法（/c/…、/tmp/…），-W 印系统的。
  expect(resolve(readFileSync(join(dir, '在哪.txt'), 'utf8').trim())).toBe(dir);
  expect(backs(r)[0]?.files).toEqual([join(dir, '表.md')]);

  R.main.push(assign({ ...job, title: '补三款', continue_from: ticketOf(r, '对账') }), { text: '又交了' }, { text: '二好了' });
  R.bot('记账').push(write('表.md', '二'), dispatch(['甲']), { text: '派了' }, { text: '补好了' });
  await r.say('那张表再补三款'); await replied(r, '二好了');
  expect(r.fake.requests.some((q) => q.body.includes('填这里的名字）：对账'))).toBe(true);
  expect(asked(r).find((b) => b.includes('标题：补三款'))).toContain('要改的稿子就在原件上改');
  // 看结果那一轮也说了写在哪，工人也在这个目录里。
  expect(asked(r).at(-1)?.split('派的工人都结束了').at(-1)).toContain(`文件都写到 ${dir}，`);
  expect(JSON.parse(kid(r, '甲')?.mandate ?? '{}')).toMatchObject({ project_dir: dir, task_dir: dir });
  expect(botDirs(r).map((d) => d.task_dir)).toEqual([dir, dir]);
  expect(readFileSync(join(dir, '表.md'), 'utf8')).toBe('二');
  expect(readdirSync(join(ws, 'tasks'))).toEqual(['对账']);
}, 90000);

it('没写文件的不留空目录，也不进最近的项目；接进原有项目的目录不删', async () => {
  const { r, R } = await setup(); const tasks = join(realpathSync(r.dir), 'workspace', 'tasks');
  R.main.push(assign(job), { text: '交了' }, { text: '一好了' }, assign({ ...job, title: '旧项目' }), { text: '又交了' }, { text: '二好了' });
  R.bot('记账').push({ text: '不用对' }, write('稿.md', 'x'), { text: '写了' }, { text: '问完了' });
  await r.say('让记账对账'); await replied(r, '一好了');
  expect(botDirs(r)[0]?.task_dir).toBe(join(tasks, '对账'));
  expect(existsSync(join(tasks, '对账'))).toBe(false);
  await r.say('写一份'); await replied(r, '二好了');
  // 主人把稿子挪走了，文件夹还在；接着做它又没写文件，这个原有的目录不能收掉。
  rmSync(join(tasks, '旧项目', '稿.md'));
  R.main.push(assign({ ...job, title: '问一句', continue_from: ticketOf(r, '旧项目') }), { text: '又交了' }, { text: '三好了' });
  await r.say('再问一句'); await replied(r, '三好了');
  expect(botDirs(r)[2]?.task_dir).toBe(join(tasks, '旧项目'));
  expect(mainReqs(r).some((b) => b.includes('填这里的名字）：旧项目'))).toBe(true);
  expect(mainReqs(r).some((b) => /填这里的名字）：.*对账/.test(b))).toBe(false);
  expect(readdirSync(tasks)).toEqual(['旧项目']);
}, 90000);

it('目录里有别的没结束的票：后交的开自己那一格，叫岗名', async () => {
  const { r, R } = await setup(); await make(r, '调研'); const dir = join(realpathSync(r.dir), 'workspace', 'tasks', '对账');
  R.main.push(assign(job), { text: '交了' });
  R.bot('记账').push({ hang: true });
  await r.say('让记账对账'); await waitFor(() => asked(r).length === 1, 15000);
  R.main.push(assign({ ...job, bot: '调研', title: '补三款', continue_from: ticketOf(r, '对账') }), { text: '又交了' }, { text: '补完了' });
  R.bot('调研').push(write('新表.md', 'x'), { text: '好了' });
  await r.say('让调研补'); await replied(r, '补完了');
  expect(botDirs(r)[1]).toMatchObject({ project_dir: dir, task_dir: join(dir, '调研') });
  expect(asked(r, '调研')[0]).toContain(`这是你在 ${dir} 里的那一格`);
  expect(existsSync(join(dir, '调研', '新表.md'))).toBe(true);
}, 90000);

it('continue_from 填了不存在的票号：不建票，元收到没有这张票', async () => {
  const { r, R } = await setup();
  R.main.push(assign({ ...job, continue_from: '没这张' }), { text: '没交出去' });
  await r.say('接着对账'); await replied(r, '没交出去');
  expect(mainReqs(r).at(-1)).toContain('没有票 没这张');
  expect(r.sql('SELECT 1 FROM tickets')).toEqual([]);
}, 60000);
