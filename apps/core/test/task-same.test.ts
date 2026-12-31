// 派单前翻旧账：像是旧任务就先退回给元判，看过的再派就放行。
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { planTools, stepPrepare } from '../src/agent/tools/plans.ts';
import { dispatchPrep, taskTools } from '../src/agent/tools/tasks.ts';
import { assignTools, enqueueBot } from '../src/bots/assign.ts';
import { insertBot } from '../src/bots/store.ts';
import { initDataDir } from '../src/init.ts';
import { Ledger } from '../src/ledger/db.ts';
import { Tickets } from '../src/ledger/tickets.ts';
import { readArchive } from '../src/memory/archive.ts';
import { MemoryWriter } from '../src/memory/writer.ts';
import { present, testWorkers } from './helpers.ts';

const cleanup: (() => void)[] = [];
afterEach(() => { for (const fn of cleanup.splice(0).reverse()) fn(); });

type Candidate = { ticket_id: string; title: string; project?: string; files: string[]; state: string; how: string };
type Result = { ok: boolean; code?: string; reason?: string; ticket_id: string; candidates?: Candidate[] };

function fixture() {
  const d = realpathSync(mkdtempSync(join(tmpdir(), 'yuan-same-'))); initDataDir(d);
  const ledger = new Ledger(d); const tickets = new Tickets(ledger);
  const writer = new MemoryWriter({ dataDir: d, deviceId: 'mac', timezone: 'Asia/Shanghai' });
  const workers = testWorkers({ 'claude-code': { adapter: 'claude-agent-acp', executable: process.execPath } });
  cleanup.push(() => { ledger.close(); rmSync(d, { recursive: true, force: true }); });
  const status = { env: {}, apiModels: () => [] };
  let n = 0;
  /** 主人说一句话；不给就是一轮没有原话。 */
  const say = (text: string) => writer.user(text).event_id;
  const tool = (name: string, src: string[], banzText?: string) => present(taskTools({ status, ledger, writer, workers, dataDir: d, deviceId: 'mac', turnId: `turn-${++n}`, threadId: 'thr-main', srcEventIds: src, ...(banzText !== undefined && { banzText }), wake() {}, updated() {} }).find((t) => t.name === name));
  const run = async (name: string, args: Record<string, unknown>, src: string[] = [], banzText?: string) => (await tool(name, src, banzText).execute('call', args)).details as Result;
  const dispatch = (args: Record<string, unknown>, words?: string) => run('dispatch_task', { goal: 'g', ...args }, words === undefined ? [] : [say(words)]);
  const dirOf = (id: string) => (JSON.parse(present(tickets.get(id)).mandate) as { task_dir: string }).task_dir;
  const end = (id: string, outcome = 'done') => {
    ledger.db.prepare("UPDATE tickets SET status='ended',outcome=? WHERE id=?").run(outcome, id);
    ledger.db.prepare("UPDATE assignments SET status=? WHERE ticket_id=?").run(outcome === 'done' ? 'completed' : 'failed', id);
  };
  const file = (id: string, name: string) => {
    const path = join(dirOf(id), name); mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, name);
    ledger.db.prepare("INSERT INTO agent_files (id,turn_id,ticket_id,path,name,size,created_at) VALUES (?,NULL,?,?,?,1,?)").run(`f-${path}-${id}`, id, path, basename(name), new Date().toISOString());
  };
  /** 一张做完的旧单。 */
  const old = async (title: string, o: { project?: string; files?: string[] } = {}) => {
    const r = await dispatch({ title, ...(o.project && { project: o.project }) });
    expect(r.ok, r.reason).toBe(true);
    for (const name of o.files ?? []) file(r.ticket_id, name);
    end(r.ticket_id);
    return r.ticket_id;
  };
  const count = () => (ledger.db.prepare('SELECT COUNT(*) FROM tickets').pluck().get() as number);
  const dirs = () => { const root = join(d, 'workspace', 'tasks'); return existsSync(root) ? readdirSync(root).sort() : []; };
  const summaries = () => readArchive(d, 'mac').flatMap((e) => e.type === 'tool_summary' ? [e.text] : []);
  const repo = (name: string) => {
    const dir = join(d, name); mkdirSync(dir);
    spawnSync('git', ['init', '-q', dir]); spawnSync('git', ['-C', dir, '-c', 'user.name=x', '-c', 'user.email=x@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'base']);
    return dir;
  };
  const bot = () => insertBot(ledger.db, { name: '记账', role: '记账', skills: [], at: new Date().toISOString() });
  const botJob = (b: ReturnType<typeof bot>, op: string, title: string) => enqueueBot(ledger, { bot: b, thread: 'thr-main', turn: op, src: [], via: 'web', op, title, goal: 'g', deliverable: 'x', acceptance: ['a'] });
  const plan = async (args: Record<string, unknown>, words: string) => {
    const planTool = present(planTools({ ledger, writer, dataDir: d, deviceId: 'mac', turn: { id: `turn-${++n}`, threadId: 'thr-main', episodeId: null, srcEventIds: [say(words)], source: 'chat' }, changed() {},
      deps: { tickets, prepare: stepPrepare(dispatchPrep({ defaultWorker: () => undefined, report: undefined, ledger, workers, status, dataDir: d, deviceId: 'mac', via: () => 'web', timezone: 'Asia/Shanghai', catalogs: null })) } }).find((t) => t.name === 'plan'));
    return (await planTool.execute('call', args)).details as Result & { plan_id: string };
  };
  const assign = async (args: Record<string, unknown>, words: string) => {
    const src = say(words);
    const t = present(assignTools({ ledger, writer, dataDir: d, deviceId: 'mac', turnId: `turn-${++n}`, threadId: 'thr-main', via: () => 'web', srcEventIds: () => [src], changed() {} }).find((x) => x.name === 'assign_bot'));
    const r = await t.execute('call', { bot: '记账', goal: 'g', deliverable: 'x', acceptance: ['a'], ...args });
    return r.details as Result | undefined;
  };
  return { d, ledger, tickets, say, run, dispatch, dirOf, end, file, old, count, dirs, summaries, repo, bot, botJob, plan, assign };
}

it('主人点到旧票交过的文件名：退回 maybe_same，列出票、项目、文件、状态和续法；不出票不建目录', async () => {
  const f = fixture();
  const a = await f.old('做对比', { project: '耳机', files: ['竞品表.csv'] });
  const [count, dirs] = [f.count(), f.dirs()];
  const r = await f.dispatch({ title: '加两款' }, '竞品表里再补两款');
  expect(r).toMatchObject({ ok: false, code: 'maybe_same' });
  expect(r.candidates).toEqual([{ ticket_id: a, title: '做对比', project: '耳机', files: ['竞品表.csv'], state: '待验收', how: expect.stringContaining(`steer_task，ticket_id 填 ${a}`) }]);
  for (const s of ['做对比', '耳机', '竞品表.csv', '待验收', a, 'apart_from']) expect(r.reason).toContain(s);
  expect(f.count()).toBe(count);
  expect(f.dirs()).toEqual(dirs);
  expect(f.summaries().at(-1)).toContain('maybe_same');
  const again = await f.dispatch({ title: '加两款', apart_from: [a] }, '竞品表里再补两款');
  expect(again.ok, again.reason).toBe(true);
  expect(f.count()).toBe(count + 1);
  expect(f.summaries().at(-1)).toContain(`"apart_from":["${a}"]`);
});

it.each([
  ['continue_from', (a: string) => ({ continue_from: a })],
  ['inputs', (a: string) => ({ inputs: [a] })],
  ['refs', (a: string) => ({ refs: [{ ticket_id: a, take: '表头', excerpt: '名称,价格' }] })],
])('参数里用 %s 提到了旧票，就算看过，照派', async (_name, args) => {
  const f = fixture();
  const a = await f.old('做对比', { files: ['竞品表.csv'] });
  const r = await f.dispatch({ title: '加两款', ...args(a) }, '竞品表里再补两款');
  expect(r.ok, r.reason).toBe(true);
});

it('只有标题很像也列；完全不相干的不拦', async () => {
  const f = fixture();
  const a = await f.old('耳机竞品调研');
  expect((await f.dispatch({ title: '订去上海的机票' })).ok).toBe(true);
  const r = await f.dispatch({ title: '耳机竞品调研表' });
  expect(r).toMatchObject({ code: 'maybe_same', candidates: [{ ticket_id: a }] });
});

it('三个以上项目都有的文件名（README、周报汇总）认不出是哪件事，不拦', async () => {
  const f = fixture();
  const names = ['README.md', '周报汇总.md'];
  await f.old('甲方案', { project: '甲', files: names });
  await f.old('乙对账', { project: '乙', files: names });
  expect((await f.dispatch({ title: '订机票' }, '看下 README 和周报汇总')).code).toBe('maybe_same');
  await f.old('丙海报', { project: '丙', files: names });
  const r = await f.dispatch({ title: '订酒店' }, '看下 README 和周报汇总');
  expect(r.ok, r.reason).toBe(true);
});

it('同一句话派出去的、忘掉的、分支丢了的、被接手的、专岗自己派的工人票都不列', async () => {
  const f = fixture();
  const src = f.say('两个工人各写一版产品简介');
  const one = await f.run('dispatch_task', { title: '产品简介', goal: 'g', project: '对比' }, [src]);
  const two = await f.run('dispatch_task', { title: '产品简介', goal: 'g2', project: '对比' }, [src]);
  expect([one.ok, two.ok]).toEqual([true, true]);

  const set = (id: string, column: string, value: string) => f.ledger.db.prepare(`UPDATE tickets SET ${column}=? WHERE id=?`).run(value, id);
  const forgotten = await f.old('做报价', { files: ['报价单草案.md'] });
  set(forgotten, 'title', '[已忘掉]');
  const lost = await f.old('做海报', { files: ['海报初稿设计.md'] });
  set(lost, 'branch_discarded_at', 'x');
  new Tickets(f.ledger).dispatch('dispatch:inner', { title: '专岗内部的整理', goal: 'g', worker: 'claude-code', threadId: 'thr-main', nodeId: 'mac', taskDir: join(f.d, 'inner'), forTicket: 'tkt-bot' });
  for (const [title, words] of [['订机票', '报价单草案'], ['订酒店', '海报初稿设计'], ['专岗内部的整理', '专岗内部的整理']] as const) {
    const r = await f.dispatch({ title }, words);
    expect(r.ok, `${title} ${r.reason}`).toBe(true);
  }

  const first = await f.old('季度复盘材料');
  f.end(first, 'failed');
  const next = await f.old('接手后的那张', {});
  f.ledger.db.prepare("UPDATE tickets SET title='季度复盘材料',mandate=json_set(mandate,'$.continue_from',json(?)) WHERE id=?").run(JSON.stringify({ ticket_id: first, title: '季度复盘材料', worker: 'claude-code' }), next);
  const r = await f.dispatch({ title: '季度复盘材料' });
  expect(r.candidates?.map((c) => c.ticket_id)).toEqual([next]);
});

it('带仓库的只比同一个仓库，不带的不比带仓库的', async () => {
  const f = fixture();
  const alpha = f.repo('alpha'); const beta = f.repo('beta');
  const first = await f.dispatch({ title: '补导出按钮', repo: alpha });
  expect(first.ok, first.reason).toBe(true);
  expect((await f.dispatch({ title: '补导出按钮', repo: beta })).ok).toBe(true);
  expect((await f.dispatch({ title: '补导出按钮' })).ok).toBe(true);
  const r = await f.dispatch({ title: '补导出按钮', repo: alpha });
  expect(r).toMatchObject({ code: 'maybe_same', candidates: [{ ticket_id: first.ticket_id }] });
  expect(r.candidates?.[0]).not.toHaveProperty('project');
});

it('续法按状态给：在做补话、做完点名、没做成接手；专岗的补话或再交', async () => {
  const f = fixture();
  const ask = async (title: string) => present((await f.dispatch({ title })).candidates?.[0]);
  const running = (await f.dispatch({ title: '整理发票清单' })).ticket_id;
  expect(await ask('整理发票清单')).toMatchObject({ ticket_id: running, state: '在做', how: expect.stringContaining(`steer_task，ticket_id 填 ${running}`) });
  const done = await f.old('画活动海报');
  expect((await ask('画活动海报')).how).toContain(`steer_task，ticket_id 填 ${done}`);
  f.ledger.db.prepare("UPDATE tickets SET accepted_at='x' WHERE id=?").run(done);
  expect((await ask('画活动海报')).state).toBe('已验收');
  const failed = await f.old('翻译用户手册');
  f.end(failed, 'failed');
  expect(await ask('翻译用户手册')).toMatchObject({ state: '没做成', how: expect.stringContaining(`takeover_task，ticket_id 填 ${failed}`) });

  const b = f.bot();
  const job = f.botJob(b, 'op-1', '核对信用卡账单');
  expect(await ask('核对信用卡账单')).toMatchObject({ ticket_id: job, how: expect.stringContaining(`steer_bot，ticket 填 ${job}`) });
  f.ledger.db.prepare("UPDATE tickets SET status='ended',outcome='done' WHERE id=?").run(job);
  expect((await ask('核对信用卡账单')).how).toContain(`assign_bot，continue_from 填 ${job}`);
});

it('新建清单同样退回；project 填候选的项目名放行；改已有清单不拦', async () => {
  const f = fixture();
  const a = await f.old('做对比', { project: '耳机', files: ['竞品表.csv'] });
  const count = f.count();
  const steps = [{ key: 'one', title: '补款式', expect: '补两款' }, { key: 'two', title: '核价', expect: '核对价格', after: ['one'] }];
  const words = '竞品表里再补两款，然后核价';
  const no = await f.plan({ title: '扩充清单', steps }, words);
  expect(no).toMatchObject({ ok: false, code: 'maybe_same', candidates: [{ ticket_id: a }] });
  expect(f.count()).toBe(count);
  expect(f.ledger.db.prepare('SELECT COUNT(*) FROM plans').pluck().get()).toBe(0);
  const yes = await f.plan({ title: '扩充清单', project: '耳机', steps }, words);
  expect(yes.ok, yes.reason).toBe(true);
  const edit = await f.plan({ plan_id: yes.plan_id, title: '扩充清单', reason: '多核一项', steps }, words);
  expect(edit.ok, edit.reason).toBe(true);
});

it('assign_bot 同样退回；带 apart_from 就交出去', async () => {
  const f = fixture(); f.bot();
  const a = await f.old('做对比', { files: ['竞品表.csv'] });
  const count = f.count();
  expect(await f.assign({ title: '加两款' }, '竞品表里再补两款')).toMatchObject({ code: 'maybe_same', candidates: [{ ticket_id: a }] });
  expect(f.count()).toBe(count);
  await f.assign({ title: '加两款', apart_from: [a] }, '竞品表里再补两款');
  expect(f.count()).toBe(count + 1);
  expect(f.summaries().at(-1)).toContain(`"apart_from":["${a}"]`);
});

it('补话点错票：主人说的是别的票交的文件就退回、票不重开；点到自己的文件或带 apart_from 照常', async () => {
  const f = fixture();
  const b = await f.old('做对比', { files: ['竞品表.csv'] });
  const a = await f.old('选型建议', { files: ['选型建议书.md'] });
  const steer = (words: string, args: Record<string, unknown> = {}) => f.run('steer_task', { text: words, ticket_id: a, ...args }, [f.say(words)], words);
  const no = await steer('竞品表里 Bee 改成 45 美元');
  expect(no).toMatchObject({ ok: false, code: 'maybe_same', candidates: [{ ticket_id: b }] });
  expect(no.reason).toContain('竞品表.csv');
  expect(f.tickets.get(a)?.status).toBe('ended');
  await steer('竞品表里 Bee 改成 45 美元，选型建议书也跟着改');
  expect(f.tickets.get(a)?.status).not.toBe('ended');
  f.end(a);
  await steer('竞品表里 Bee 改成 45 美元', { apart_from: [b] });
  expect(f.tickets.get(a)?.status).not.toBe('ended');
});

it('list_tasks 带 query 找得到 20 张以前的；不带 query 只有最近 20 张', async () => {
  const f = fixture();
  const oldest = await f.old('老早的耳机对比', { files: ['耳机参数.csv'] });
  f.ledger.db.prepare("UPDATE tickets SET updated_at='2000-01-01T00:00:00Z',created_at='2000-01-01T00:00:00Z' WHERE id=?").run(oldest);
  for (let i = 0; i < 20; i++) await f.old(String.fromCodePoint(0x4e00 + i));
  const list = async (args: Record<string, unknown>) => (await f.run('list_tasks', args)) as unknown as { id?: string; ticket_id?: string }[];
  const plain = await list({});
  expect(plain).toHaveLength(20);
  expect(plain.map((t) => t.id)).not.toContain(oldest);
  expect((await list({ query: '耳机对比' })).map((t) => t.ticket_id)).toEqual([oldest]);
});

const INCIDENT = ['half-block', 'half block', 'Claude Code', 'claudecode', '照 CLAUDE.md 的规矩', 'half-block.jpg'];

it.each([...INCIDENT, INCIDENT.join('，')])('不相干的新活，goal 里写了「%s」也直接派出去', async (goal) => {
  const f = fixture();
  await f.old('Skydive 视频插入引用片段', { files: ['block.f'] });
  await f.old('参考 Claude Opus 5.5 风格制作江西宣传片', { files: ['block.jpg'] });
  await f.old('细看 Clawdmeter', { files: ['CLAUDE.md'] });
  const r = await f.dispatch({ title: '重画元 Mac 图标的终端像素画', goal });
  expect(r.ok, r.reason).toBe(true);
});

it.each(['把 seoul-final-plan-0130-0203.md 改一下', 'seoul-final-plan 再加一天'])('标题完全不像，主人说「%s」点了名：仍退回', async (words) => {
  const f = fixture();
  const a = await f.old('首尔行程', { files: ['seoul-final-plan-0130-0203.md'] });
  const r = await f.dispatch({ title: '订酒店' }, words);
  expect(r).toMatchObject({ code: 'maybe_same' });
  expect(r.candidates?.map((c) => c.ticket_id)).toEqual([a]);
});

it('主人写了带后缀的完整文件名：只列交过它的票，同名不同后缀的不列', async () => {
  const f = fixture();
  const a = await f.old('江西宣传片', { files: ['block.jpg'] });
  await f.old('Skydive 视频插入引用片段', { files: ['block.f'] });
  const r = await f.dispatch({ title: '订机票' }, 'block.jpg 再亮一点');
  expect(r).toMatchObject({ code: 'maybe_same' });
  expect(r.candidates?.map((c) => c.ticket_id)).toEqual([a]);
});

it('只提到一个普通英文单词：标题也像才退回', async () => {
  const f = fixture();
  const a = await f.old('首页看板初稿', { files: ['dashboard.html'] });
  const words = '把 dashboard 改成深色';
  expect(await f.dispatch({ title: '首页看板换成深色' }, words)).toMatchObject({ code: 'maybe_same', candidates: [{ ticket_id: a }] });
  const r = await f.dispatch({ title: '订去上海的机票' }, words);
  expect(r.ok, r.reason).toBe(true);
});

it('英文项目名要单独成词：webgl 不算 web', async () => {
  const f = fixture();
  const a = await f.old('首页看板初稿', { project: 'web' });
  // 两个标题的二元组 dice 是 0.5：单靠标题不拦，加上项目名才拦。
  const title = '首页看板换成深色';
  expect(await f.dispatch({ title, goal: '放到 web 项目里' })).toMatchObject({ code: 'maybe_same', candidates: [{ ticket_id: a }] });
  const r = await f.dispatch({ title, goal: '背景用 webgl 画' });
  expect(r.ok, r.reason).toBe(true);
});

it.each(['venv/lib/python3.12/site-packages/numpy', 'node_modules/numpy'])('%s 下的依赖文件不用来认旧任务，也不列进候选', async (dir) => {
  const f = fixture();
  const a = await f.old('像素风海报', { files: [`${dir}/block_docstring.py`, '像素对比图.png'] });
  const skipped = await f.dispatch({ title: '订机票' }, 'block_docstring.py 是干嘛的');
  expect.soft(skipped.ok, skipped.reason).toBe(true);
  const r = await f.dispatch({ title: '订酒店' }, '像素对比图再放大些');
  expect(r).toMatchObject({ code: 'maybe_same' });
  expect(r.candidates?.map((c) => [c.ticket_id, c.files])).toEqual([[a, ['像素对比图.png']]]);
});

it('补话里的 half-block 不算点了别的票的 block.jpg；写出 block.jpg 才退回', async () => {
  const f = fixture();
  const b = await f.old('江西宣传片', { files: ['block.jpg'] });
  const a = await f.old('选型建议', { files: ['选型建议书.md'] });
  const steer = (words: string) => f.run('steer_task', { text: words, ticket_id: a }, [f.say(words)], words);
  const named = await steer('把 block.jpg 换掉');
  expect(named).toMatchObject({ ok: false, code: 'maybe_same', candidates: [{ ticket_id: b }] });
  expect(f.tickets.get(a)?.status).toBe('ended');
  const other = await steer('图标改成 half-block 画法');
  expect(other.code, other.reason).toBeUndefined();
  expect(f.tickets.get(a)?.status).not.toBe('ended');
});

it('补话提到目标票自己的单词文件名，同时提到别的票的文件，照常放行', async () => {
  const f = fixture();
  await f.old('做对比', { files: ['竞品表.csv'] });
  const a = await f.old('首页看板初稿', { files: ['dashboard.html'] });
  const words = '把竞品表的数据加进 dashboard';
  const r = await f.run('steer_task', { text: words, ticket_id: a }, [f.say(words)], words);
  expect(r.code, r.reason).toBeUndefined();
  expect(f.tickets.get(a)?.status).not.toBe('ended');
});

it('没有后缀的单词文件（venv/bin/playwright）只算普通单词：标题不像就不拦', async () => {
  const f = fixture();
  await f.old('像素风海报', { files: ['venv/bin/playwright'] });
  const r = await f.dispatch({ title: '订机票' }, '用 playwright 截张图');
  expect(r.ok, r.reason).toBe(true);
});
