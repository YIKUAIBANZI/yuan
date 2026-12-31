// 没仓库的任务交活：查出毛病催一次，催完照样交付；补话和停止随时能打断。
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import type { DeliveryCheck, Effect, WorkerResult, WorkerStart } from '@yuan/shared';
import { Ledger } from '../src/ledger/db.ts';
import { Tickets } from '../src/ledger/tickets.ts';
import { WorkerRunner } from '../src/workers/runner.ts';
import { checkDelivery } from '../src/verify/delivery.ts';
import { deliverableText } from '../src/verify/judge.ts';
import { htmlToMarkdown } from '../src/agent/hands/page.ts';
import { listArtifacts } from '../src/workers/task-dir.ts';
import { WorkerQuotaError } from '../src/workers/quota.ts';
import { MemoryWriter } from '../src/memory/writer.ts';
import { taskTools } from '../src/agent/tools/tasks.ts';
import { initDataDir } from '../src/init.ts';
import { ticketTmpPath } from '../src/workers/sandbox.ts';
import { resultCard } from '../src/ui/result-card.ts';
import { stageReports } from '../src/ledger/reports.ts';
import { resultDigest } from '../src/ledger/worker-results.ts';
import { requestSteer } from '../src/ledger/steers.ts';
import { listInbox } from '../src/ledger/inbox.ts';
import { present, testConfig, testWorkers, waitFor } from './helpers.ts';

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn(); });

type Check = typeof checkDelivery;
const blank: DeliveryCheck = { kind: 'page', target: 'a.html', status: 'fail', text: '打开是空白的' };
const fine: DeliveryCheck = { kind: 'page', target: 'a.html', status: 'pass', text: '打开正常' };
const unsure: DeliveryCheck = { kind: 'links', target: '汇报', status: 'skipped', text: '1 个链接没法判断' };
/** 按轮次给结果；轮次用完沿用最后一份。 */
const rounds = (...each: DeliveryCheck[][]): Check => { let n = 0; return async () => each[Math.min(n++, each.length - 1)] as DeliveryCheck[]; };
/** 一直查不完，直到被打断。 */
const hang: Check = ({ signal }) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason as Error), { once: true }));
const quota = () => new WorkerQuotaError({ raw: 'limit', reset_text: null, message: '工人额度用完' });

async function fixture(check: Check, opts: { judge?: boolean } = {}) {
  const d = realpathSync(mkdtempSync(join(tmpdir(), 'yuan-delivery-run-'))); initDataDir(d);
  const ledger = new Ledger(d); const tickets = new Tickets(ledger);
  const writer = new MemoryWriter({ dataDir: d, deviceId: 'mac', timezone: 'Asia/Shanghai' });
  const workers = testWorkers({ 'claude-code': { adapter: 'claude-agent-acp', executable: process.execPath } });
  const config = opts.judge ? testConfig(d, 'http://fake-llm.invalid') : undefined;
  const inputs: WorkerStart[] = []; const turns: { resolve: (r: WorkerResult) => void; reject: (e: Error) => void }[] = [];
  const checked: Parameters<Check>[0][] = [];
  const runner = new WorkerRunner({ ledger, dataDir: d, workers, ...(config && { config }), env: { PATH: process.env.PATH, HOME: d, YUAN_TEST_KEY: 'fake' }, emit: () => {}, wakeEffects: () => {}, wakeRouter: () => {}, cancelGraceMs: 10,
    checkDelivery: (input) => { checked.push(input); return check(input); },
    adapter: { start: async (input) => {
      inputs.push(input); input.onSpawn(0, 'fake'); input.onSession('fake-session'); input.onEvent('init_verified', {});
      return { pid: 0, command: 'fake', result: new Promise<WorkerResult>((resolve, reject) => { turns.push({ resolve, reject }); }), cancel: async () => {}, kill: async () => {} };
    } } });
  const tool = present(taskTools({ status: { env: {}, apiModels: () => [] }, ledger, writer, workers, dataDir: d, deviceId: 'mac', turnId: 'turn-1', threadId: 'thr-main', wake() {}, updated() {} }).find((t) => t.name === 'dispatch_task'));
  const { ticket_id: id, task_dir: taskDir } = (await tool.execute('call', { title: '做网页', goal: '做成网页' })).details as { ticket_id: string; task_dir: string };
  cleanup.push(async () => { await runner.close(); rmSync(ticketTmpPath(id), { recursive: true, force: true }); ledger.close(); rmSync(d, { recursive: true, force: true }); });
  const lastEffect = () => ledger.db.prepare('SELECT * FROM effects ORDER BY rowid DESC LIMIT 1').get() as Effect;
  // 成品要在开工之后写：开工前就在目录里的不算这一轮的。
  const start = async () => { await runner.execute(lastEffect()); if (inputs.length === 1) writeFileSync(join(taskDir, 'a.html'), '<p>v1</p>'); return present(inputs.at(-1)); };
  const latest = () => present(tickets.latest(id));
  const settled = async (assignmentId: string) => { await waitFor(() => !runner.settling(assignmentId)); };
  /** 这一轮正常收工，等收尾做完。 */
  const end = async (lastMessage: string) => { const a = latest(); present(turns.at(-1)).resolve({ stopReason: 'end_turn', lastMessage }); await waitFor(() => tickets.assignment(a.id).status === 'completed'); await settled(a.id); };
  const crash = async (error: Error) => { const a = latest(); present(turns.at(-1)).reject(error); await waitFor(() => !['starting', 'running'].includes(tickets.assignment(a.id).status)); await settled(a.id); };
  /** 断线续跑到次数用完。 */
  const disconnect = async () => { for (;;) { await crash(new Error('connection closed')); if (tickets.get(id)?.status !== 'running') return; await start(); } };
  const count = (kind: string) => (ledger.db.prepare('SELECT count(*) AS n FROM worker_events WHERE kind=?').get(kind) as { n: number }).n;
  const body = () => (ledger.db.prepare("SELECT body FROM inbound WHERE source='worker' AND ticket_id=? ORDER BY rowid DESC LIMIT 1").get(id) as { body: string }).body;
  const facts = () => JSON.parse(body()) as { outcome: string | null; result: string; delivery?: DeliveryCheck[]; worker_said: string | null; redo_failed?: string };
  const said = () => { stageReports(ledger, Date.now()); return (ledger.db.prepare("SELECT body FROM inbound WHERE source='report' ORDER BY rowid DESC LIMIT 1").get() as { body: string } | undefined)?.body ?? ''; };
  const card = () => present(resultCard(ledger, id)).plain?.checks;
  const log = () => readdirSync(join(d, 'logs')).map((f) => readFileSync(join(d, 'logs', f), 'utf8')).join('');
  return { d, ledger, tickets, runner, id, taskDir, inputs, turns, checked, lastEffect, start, latest, end, crash, disconnect, count, body, facts, said, card, log };
}

it('查出毛病：带着证据在原会话里催一次；改好了就交付，汇报里没有毛病', async () => {
  const f = await fixture(rounds([blank, fine, unsure], [fine]));
  await f.start(); await f.end('做好了。\nYUAN_DELIVERABLES: ["a.html"]');
  expect(f.checked[0]).toMatchObject({ dir: f.taskDir, marked: ['a.html'] });
  expect(f.tickets.get(f.id)?.status).toBe('running');
  const redo = await f.start();
  expect(redo.externalId).toBe('fake-session');
  expect(redo.prompt).toContain('core 打开查了一遍');
  expect(redo.prompt).toContain('打开是空白的');
  expect(redo.prompt).not.toContain('打开正常');
  expect(redo.prompt).not.toContain('核实没过');
  await f.end('改好了。');
  expect(f.count('nudge')).toBe(1);
  expect(f.tickets.get(f.id)).toMatchObject({ status: 'ended', outcome: 'done' });
  expect(f.facts()).toMatchObject({ result: expect.not.stringContaining('空白'), delivery: [fine] });
  expect(f.card()).toEqual([fine]);
  expect(f.said()).toContain('做网页 交付了');
  expect(f.said()).not.toContain('交付了；');
});

it('催了还没改好：照样交付不等主人，汇报列前 3 处、链接只说几个', async () => {
  const faults: DeliveryCheck[] = [blank,
    { kind: 'links', target: 'r.md', status: 'fail', text: '2 个链接打不开：https://a.com/1、https://a.com/2' },
    { kind: 'file', target: 'b.pdf', status: 'fail', text: '没找到' },
    { kind: 'file', target: 'c.pdf', status: 'fail', text: '是空的' }];
  const f = await fixture(rounds([blank], [...faults, unsure]));
  await f.start(); await f.end('第一版。'); await f.start(); await f.end('第二版。');
  expect(f.count('nudge')).toBe(1);
  expect(f.tickets.get(f.id)).toMatchObject({ status: 'ended', outcome: 'done' });
  expect(listInbox(f.ledger)).toEqual([]);
  const said = f.said();
  expect(said).toContain('交付了；a.html 打开是空白的；r.md 2 个链接打不开；b.pdf 没找到；等 4 处');
  expect(said).not.toContain('https://a.com/1');
  expect(f.card()).toEqual([...faults, unsure]);
  const digest = resultDigest(f.body());
  expect(digest).toContain('已交付，内容没核实');
  expect(digest).toContain('core 查过：汇报 1 个链接没法判断');
  expect(digest).toContain('没过：a.html 打开是空白的；r.md 2 个链接打不开：https://a.com/1、https://a.com/2');
});

it('只有通过和没法判断：不催，汇报就是「交付了」', async () => {
  const f = await fixture(rounds([fine, unsure]));
  await f.start(); await f.end('做好了。');
  expect(f.count('nudge')).toBe(0);
  expect(f.tickets.get(f.id)?.outcome).toBe('done');
  expect(f.said()).toContain('做网页 交付了');
  expect(f.said()).not.toContain('交付了；');
  expect(f.card()).toEqual([fine, unsure]);
});

it('催的那一轮查的过程出错：结果卡不拿上一轮的毛病顶上', async () => {
  let n = 0;
  const f = await fixture(async () => { if (n++) throw new Error('查炸了'); return [blank]; });
  await f.start(); await f.end('第一版。'); await f.start(); await f.end('改好了。');
  expect(f.card()).toEqual([]);
  expect(f.said()).not.toContain('交付了；');
});

it('每一轮查都带着这张票之前查出来的；成品里报过的死链，工人交代删了哪个不再算毛病', async () => {
  const dead = 'https://a.com/dead';
  // 链接照真的查，网络换成替身。
  const f = await fixture((input) => checkDelivery({ ...input, openPages: async (_dir, rels) => rels.map(() => ({ missing: [], backend: false, offsite: false, error: null, blank: false })), fetch: async (url) => new Response(null, { status: url === dead ? 404 : 200 }) }));
  await f.start(); writeFileSync(join(f.taskDir, 'report.md'), dead); await f.end('第一版。');
  await f.start();
  writeFileSync(join(f.taskDir, 'report.md'), '没有链接了');
  await f.end(`已删掉 ${dead}`);
  expect(f.said()).toContain('做网页 交付了');
  expect(f.said()).not.toContain('交付了；');
  requestSteer(f.ledger, { ticketId: f.id, text: '再加一段', source: 'card', op: 'owner:1', reopen: true });
  await f.runner.execute(f.lastEffect());
  await f.start(); await f.end(`加好了，之前删掉的是 ${dead}`);
  const reported = f.checked.map((c) => c.reported ?? []);
  const first = reported[1] as DeliveryCheck[];
  expect(reported[0]).toEqual([]);
  expect(first).toContainEqual({ kind: 'links', target: 'report.md', status: 'fail', text: `1 个链接打不开：${dead}` });
  expect(reported[2]?.slice(0, first.length)).toEqual(first);
  expect(reported[2]?.length).toBeGreaterThan(first.length);
  expect(f.facts().delivery?.filter((c) => c.kind === 'links')).toEqual([]);
  expect(f.said()).not.toContain('交付了；');
});

it('查的过程出错：照常交活，回报不带检查结果，日志记下原因', async () => {
  const f = await fixture(async () => { throw new Error('查炸了'); });
  await f.start(); await f.end('做好了。');
  expect(f.tickets.get(f.id)).toMatchObject({ status: 'ended', outcome: 'done' });
  expect(f.facts()).not.toHaveProperty('delivery');
  expect(f.card()).toEqual([]);
  expect(f.log()).toContain('delivery_check_failed');
  expect(f.log()).toContain('查炸了');
});

it('正在查的时候主人补话：带着补话续跑，这一轮不留检查记录', async () => {
  const f = await fixture(hang);
  await f.start();
  present(f.turns.at(-1)).resolve({ stopReason: 'end_turn', lastMessage: '做好了。' });
  await waitFor(() => f.checked.length === 1);
  requestSteer(f.ledger, { ticketId: f.id, text: '标题改成蓝色', source: 'card', op: 'owner:1' });
  await f.runner.execute(f.lastEffect());
  const next = await f.start();
  expect(next.prompt).toContain('标题改成蓝色');
  expect(next.externalId).toBe('fake-session');
  expect(f.count('delivery_check')).toBe(0);
  expect(f.log()).not.toContain('delivery_check_failed');
  expect(f.tickets.get(f.id)?.status).toBe('running');
});

it('正在查的时候主人按停止：已停止，没有检查记录', async () => {
  const f = await fixture(hang);
  await f.start();
  present(f.turns.at(-1)).resolve({ stopReason: 'end_turn', lastMessage: '做好了。' });
  await waitFor(() => f.checked.length === 1);
  f.tickets.cancel('cancel:1', f.id); await f.runner.execute(f.lastEffect());
  await waitFor(() => f.tickets.get(f.id)?.status === 'ended');
  expect(f.tickets.get(f.id)?.outcome).toBe('cancelled');
  expect(f.count('delivery_check')).toBe(0);
  expect(f.log()).not.toContain('delivery_check_failed');
});

it.each<[string, (f: Awaited<ReturnType<typeof fixture>>) => Promise<void>]>([
  ['撞额度', (f) => f.crash(quota())],
  ['断线次数用完', (f) => f.disconnect()],
])('催的那一轮%s：按上一轮交付，不出额度卡，看板不是失败', async (_name, fail) => {
  const f = await fixture(rounds([blank]));
  await f.start(); await f.end('第一版交代。');
  await f.start(); await fail(f);
  expect(f.tickets.get(f.id)).toMatchObject({ status: 'ended', outcome: 'done' });
  expect(f.facts()).toMatchObject({ outcome: 'done', worker_said: '第一版交代。', delivery: [blank], redo_failed: expect.any(String) });
  expect(f.card()).toEqual([blank]);
  expect(listInbox(f.ledger).filter((c) => (c.body as { type?: string }).type === 'worker_quota')).toEqual([]);
  expect(f.tickets.view(f.id)).toMatchObject({ status: 'completed', wording: { confirmed: '工人已交付' } });
  expect(f.said()).toContain('交付了；a.html 打开是空白的');
  expect(resultDigest(f.body())).toContain('让工人改的那一轮没做完：');
});

it('催的那一轮主人按停止：还是停止', async () => {
  const f = await fixture(rounds([blank]));
  await f.start(); await f.end('第一版。'); await f.start();
  const a = f.latest();
  f.tickets.cancel('cancel:1', f.id); await f.runner.execute(f.lastEffect());
  present(f.turns.at(-1)).resolve({ stopReason: 'cancelled', lastMessage: '' });
  await waitFor(() => f.tickets.get(f.id)?.status === 'ended');
  expect(f.tickets.assignment(a.id).status).toBe('stopped');
  expect(f.tickets.get(f.id)?.outcome).toBe('cancelled');
});

it('催之后主人补过话，再失败就是失败，不拿旧的交付顶上', async () => {
  const f = await fixture(rounds([blank]));
  await f.start(); await f.end('第一版。'); await f.start();
  requestSteer(f.ledger, { ticketId: f.id, text: '再加一页', source: 'card', op: 'owner:1' });
  const steering = f.runner.execute(f.lastEffect());
  present(f.turns.at(-1)).resolve({ stopReason: 'cancelled', lastMessage: '' });
  await steering;
  await f.start(); await f.disconnect();
  expect(f.tickets.get(f.id)).toMatchObject({ status: 'ended', outcome: 'failed' });
});

it.each<[string, (f: Awaited<ReturnType<typeof fixture>>) => Promise<void>, { status: string; outcome: string | null }]>([
  ['撞额度', (f) => f.crash(quota()), { status: 'waiting_user', outcome: null }],
  ['断线次数用完', (f) => f.disconnect(), { status: 'ended', outcome: 'failed' }],
])('没催过就%s：照原样停下或失败', async (_name, fail, expected) => {
  const f = await fixture(rounds([blank]));
  await f.start(); await fail(f);
  expect(f.tickets.get(f.id)).toMatchObject(expected);
  expect(f.checked).toEqual([]);
});

it('催的那一轮做完但没留话：用上一轮的交代', async () => {
  const f = await fixture(rounds([blank], [fine]));
  await f.start(); await f.end('第一版交代。');
  await f.start(); await f.end('');
  expect(f.facts()).toMatchObject({ outcome: 'done', worker_said: '第一版交代。' });
});

it('交付判官看得到成品正文：只给标了的那几份', async () => {
  const sent: string[] = [];
  const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => { sent.push(await new Request(input, init).text()); throw new Error('只看请求'); });
  cleanup.push(async () => { spy.mockRestore(); });
  const f = await fixture(rounds([fine]), { judge: true });
  await f.start();
  writeFileSync(join(f.taskDir, 'report.md'), '结论是用方案乙');
  writeFileSync(join(f.taskDir, 'draft.md'), '没标的草稿内容');
  writeFileSync(join(f.taskDir, 'a.html'), '<!doctype html><html><body><p>网页里的话</p></body></html>');
  await f.end('写好了。\nYUAN_DELIVERABLES: ["report.md", "a.html"]');
  await waitFor(() => sent.length > 0);
  expect(sent[0]).toContain('结论是用方案乙');
  expect(sent[0]).toContain('网页里的话');
  expect(sent[0]).toContain('以正文为准');
  expect(sent[0]).not.toContain('没标的草稿内容');
});

it.each<[string, string, string]>([
  ['没写 <body> 和 <html>', '<h1>标题</h1><p>v1</p>', '# 标题\n\nv1'],
  ['有 <html> 没 <body>', '<!doctype html><html><head><title>t</title></head><p>v1</p></html>', 'v1'],
  ['有 <body> 没 <html>', '<body><p>v1</p></body>', 'v1'],
  ['只有脚本', '<script>draw()</script>', ''],
  ['空串', '', ''],
  ['两个标签都有', '<!doctype html><html><head><title>t</title></head><body><p>v1</p></body></html>', 'v1'],
])('网页转文字：%s', async (_name, html, text) => {
  expect(await htmlToMarkdown(html)).toBe(text);
});

it('给判官的正文：没写 <body> 的网页也读得到', async () => {
  const d = mkdtempSync(join(tmpdir(), 'yuan-deliverable-html-'));
  cleanup.push(async () => { rmSync(d, { recursive: true, force: true }); });
  writeFileSync(join(d, 'p.html'), '<p>网页里的话</p>');
  expect(await deliverableText(listArtifacts(d), (error) => { throw error; })).toBe('【p.html】\n网页里的话');
});

it('给判官的正文：读不出的跳过，总长不超过 24000，截断有标记', async () => {
  const d = mkdtempSync(join(tmpdir(), 'yuan-deliverable-text-'));
  cleanup.push(async () => { rmSync(d, { recursive: true, force: true }); });
  writeFileSync(join(d, 'a.pdf'), '坏的');
  writeFileSync(join(d, 'b.png'), '图片不读');
  writeFileSync(join(d, 'c.html'), '<html><body><script>draw()</script></body></html>');
  writeFileSync(join(d, 'd.md'), '甲'.repeat(20_000));
  writeFileSync(join(d, 'e.txt'), '乙'.repeat(20_000));
  writeFileSync(join(d, 'f.md'), '丙');
  const errors: unknown[] = [];
  const text = await deliverableText(listArtifacts(d), (error) => errors.push(error));
  expect(errors).toHaveLength(1);
  expect(text.length).toBeLessThanOrEqual(24_000);
  expect(text).toContain('【d.md】');
  expect(text).toContain('【e.txt】');
  expect(text).toContain('从这里起截断');
  for (const skipped of ['a.pdf', 'b.png', 'c.html', 'f.md', '丙']) expect(text).not.toContain(skipped);
});

it('工人写的做法小结记进派工事实，给主人看的和拿去查的里都没有那一行', async () => {
  const f = await fixture(rounds([fine]));
  await f.start(); await f.end('做好了。\nYUAN_NOTES: ["导出要先登录"]\nYUAN_DELIVERABLES: ["a.html"]');
  expect(JSON.parse(f.body())).toMatchObject({ notes: ['导出要先登录'], worker_said: '做好了。', deliverables: [join(f.taskDir, 'a.html')] });
  expect(f.checked[0]?.lastMessage).not.toContain('导出要先登录');
  expect(f.said()).toContain('做好了');
  for (const shown of [f.said(), resultDigest(f.body()), JSON.stringify(resultCard(f.ledger, f.id))]) expect(shown).not.toContain('导出要先登录');
});
