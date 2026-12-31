// 没仓库的任务跑起来：在任务目录里做、三级结局、产物登记、结果卡、产物发回来话的渠道。
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import type { Effect, Via, WorkerResult, WorkerStart } from '@yuan/shared';
import { Ledger } from '../src/ledger/db.ts';
import { Tickets } from '../src/ledger/tickets.ts';
import { WorkerRunner } from '../src/workers/runner.ts';
import { checkDelivery } from '../src/verify/delivery.ts';
import { MemoryWriter } from '../src/memory/writer.ts';
import { taskTools } from '../src/agent/tools/tasks.ts';
import { initDataDir } from '../src/init.ts';
import { ticketTmpPath, type buildPlainSandboxConfig } from '../src/workers/sandbox.ts';
import { PLAIN_RESUME, PLAIN_RULES, taskDirFor, taskFileEffects } from '../src/workers/task-dir.ts';
import { resultCard } from '../src/ui/result-card.ts';
import { recordReport } from '../src/ledger/reports.ts';
import { newId } from '../src/ledger/ids.ts';
import { yuanFixture } from './agent-helpers.ts';
import { present, putFiles, waitFor, testWorkers } from './helpers.ts';
import { testConfig } from './helpers.ts';
import { Hono } from 'hono';
import { mountAgentPage } from '../src/http/agent-page.ts';
import { platform } from '../src/platform/index.ts';

const cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn(); });
const sandbox = (input: WorkerStart) => input.sandbox as ReturnType<typeof buildPlainSandboxConfig>;
type Facts = { outcome: string | null; task_dir?: string; artifacts?: { path: string; name: string; size: number }[]; worker_said?: string | null; branch?: unknown; git_log?: unknown };

// 查成品照真的跑，网页和链接换成替身：单测不起 Chrome、不连网。
const offline: typeof checkDelivery = (input) => checkDelivery({ ...input, openPages: async (_dir, rels) => rels.map(() => ({ missing: [], backend: false, offsite: false, error: null, blank: false })), fetch: async () => new Response(null) });

async function fixture(opts: { worker?: 'claude-code' | 'codex'; via?: Via } = {}) {
  const d = realpathSync(mkdtempSync(join(tmpdir(), 'yuan-plain-run-'))); initDataDir(d);
  const ledger = new Ledger(d); const tickets = new Tickets(ledger);
  const writer = new MemoryWriter({ dataDir: d, deviceId: 'mac', timezone: 'Asia/Shanghai' });
  const workers = testWorkers({ 'claude-code': { adapter: 'claude-agent-acp', executable: process.execPath }, codex: { adapter: 'codex-acp', executable: 'bundled' } }, { sandbox: true });
  const inputs: WorkerStart[] = []; const results: ((r: WorkerResult) => void)[] = [];
  const runner = new WorkerRunner({ ledger, dataDir: d, workers, env: { PATH: process.env.PATH, HOME: d }, emit: () => {}, wakeEffects: () => {}, wakeRouter: () => {}, cancelGraceMs: 10, checkDelivery: offline, adapter: { start: async (input) => {
    inputs.push(input); input.onSpawn(0, 'fake'); input.onSession('fake-session'); input.onEvent('init_verified', {});
    return { pid: 0, command: 'fake', result: new Promise<WorkerResult>((resolve) => { results.push(resolve); }), cancel: async () => {}, kill: async () => {} };
  } } });
  const tool = present(taskTools({ status: { env: {}, apiModels: () => [] }, ledger, writer, workers, dataDir: d, deviceId: 'mac', turnId: 'turn-1', threadId: 'thr-main', via: () => opts.via ?? 'telegram', wake() {}, updated() {} }).find((t) => t.name === 'dispatch_task'));
  const { ticket_id: id, task_dir } = (await tool.execute('call', { title: '调研', goal: '写成文档', ...(opts.worker && { worker: opts.worker }) })).details as { ticket_id: string; task_dir: string };
  cleanup.push(async () => { await runner.close(); rmSync(ticketTmpPath(id), { recursive: true, force: true }); ledger.close(); rmSync(d, { recursive: true, force: true }); });
  const lastEffect = () => ledger.db.prepare('SELECT * FROM effects ORDER BY rowid DESC LIMIT 1').get() as Effect;
  const start = async () => { await runner.execute(lastEffect()); return present(inputs.at(-1)); };
  const end = async (lastMessage: string) => {
    present(results.at(-1))({ stopReason: 'end_turn', lastMessage });
    await waitFor(() => tickets.get(id)?.status === 'ended');
  };
  const facts = () => (ledger.db.prepare("SELECT body FROM inbound WHERE source='worker' AND ticket_id=? ORDER BY rowid").all(id) as { body: string }[]).map((r) => JSON.parse(r.body) as Facts);
  const files = () => ledger.db.prepare('SELECT id,path,name,size FROM agent_files WHERE ticket_id=? ORDER BY rowid').all(id) as { id: string; path: string; name: string; size: number }[];
  return { d, ledger, tickets, runner, id, taskDir: task_dir, inputs, results, start, end, facts, files, lastEffect };
}

it.skipIf(!platform.info.can.sandbox)('Claude Code 在任务目录里做：沙盒只写任务目录和 TMPDIR，网络放开，提示词不提提交和 CLAUDE.md', async () => {
  const f = await fixture();
  const input = await f.start();
  expect(input.cwd).toBe(f.taskDir);
  const tmp = realpathSync(ticketTmpPath(f.id));
  expect(sandbox(input).filesystem.allowWrite).toEqual([f.taskDir, tmp]);
  expect(sandbox(input).filesystem.allowRead).toEqual(expect.arrayContaining([f.taskDir, tmp, join(f.d, 'workspace')]));
  expect(sandbox(input).network).toMatchObject({ allowedDomains: [], strictAllowlist: false });
  expect(input.prompt).toContain(PLAIN_RULES);
  expect(input.prompt).not.toMatch(/commit|CLAUDE\.md|git log/);
  const session = f.ledger.db.prepare('SELECT cwd,branch,baseline FROM sessions').get();
  expect(session).toEqual({ cwd: f.taskDir, branch: null, baseline: null });
});

it.skipIf(!platform.info.can.sandbox)('Codex 没有询问回调，网络仍只放包仓库', async () => {
  const f = await fixture({ worker: 'codex' });
  const input = await f.start();
  expect(input.cwd).toBe(f.taskDir);
  expect(sandbox(input).network).toMatchObject({ allowedDomains: ['registry.npmjs.org', 'pypi.org', 'files.pythonhosted.org'], strictAllowlist: true });
});

it('续跑提示先看任务目录里已有的文件', async () => {
  const f = await fixture();
  const first = await f.start();
  expect(first.prompt).not.toContain(PLAIN_RESUME);
  const a = present(f.tickets.latest(f.id)); const next = newId('asg');
  f.ledger.db.prepare("INSERT INTO assignments (id,ticket_id,session_id,worker,node_id,status) VALUES (?,?,?,?,?,'queued')").run(next, f.id, a.session_id, a.worker, a.node_id);
  f.tickets.effect(`resume:${next}`, 'resume', { assignmentId: next, ticketId: f.id });
  const second = await f.start();
  expect(second.prompt.startsWith(PLAIN_RESUME)).toBe(true);
  expect(second.externalId).toBe('fake-session');
});

it.skipIf(!platform.info.can.sandbox)('推送被拦下出待批卡，不直接拒', async () => {
  const f = await fixture();
  const input = await f.start();
  void input.onPermission({ toolCall: { name: 'Bash', rawInput: { command: 'git push origin main' } } }, true);
  const approval = f.ledger.db.prepare("SELECT action,status,json_extract(detail,'$.action') AS category FROM approvals WHERE ticket_id=?").get(f.id);
  expect(approval).toEqual({ action: 'worker_permission', status: 'pending', category: 'push' });
});

it('交了产物：done、待 Banz 验收，事实行带产物和工人原话、不带 git 字段，产物登记进 agent_files', async () => {
  const f = await fixture();
  await f.start();
  mkdirSync(join(f.taskDir, 'sub')); writeFileSync(join(f.taskDir, 'report.md'), '# 结论\n'); writeFileSync(join(f.taskDir, 'sub/data.csv'), 'a,b\n'); writeFileSync(join(f.taskDir, 'sub/a #1.png'), 'png'); writeFileSync(join(f.taskDir, '.hidden'), 'x');
  await f.end('写完了：report.md 和 sub/data.csv。没做成的：无。');
  expect(f.tickets.get(f.id)).toMatchObject({ status: 'ended', outcome: 'done', accepted_at: null });
  const facts = present(f.facts().at(-1));
  expect(facts).toMatchObject({ outcome: 'done', task_dir: f.taskDir, worker_said: '写完了：report.md 和 sub/data.csv。没做成的：无。' });
  expect(facts.artifacts?.map((a) => a.name)).toEqual(['report.md', 'a #1.png', 'data.csv']);
  expect(facts).not.toHaveProperty('branch'); expect(facts).not.toHaveProperty('git_log');
  expect(f.files()).toEqual([
    { id: expect.stringMatching(/^file-[^/]+$/), path: join(f.taskDir, 'report.md'), name: 'report.md', size: 9 },
    { id: expect.stringMatching(/^file-[^/]+$/), path: join(f.taskDir, 'sub/a #1.png'), name: 'a #1.png', size: 3 },
    { id: expect.stringMatching(/^file-[^/]+$/), path: join(f.taskDir, 'sub/data.csv'), name: 'data.csv', size: 4 },
  ]);
  const data = present(f.files().find(x => x.name === 'data.csv'));
  const revealed: string[] = []; const app = new Hono();
  mountAgentPage(app, { dataDir: f.d, config: testConfig(f.d, 'http://127.0.0.1:9'), ledger: f.ledger, skills: () => [], emit: () => {}, reveal: path => revealed.push(path) });
  expect((await app.request(`/api/files/${data.id}`)).status).toBe(200);
  expect(await (await app.request(`/api/files/${data.id}/raw`)).text()).toBe('a,b\n');
  expect((await app.request(`/api/files/${data.id}/reveal`, { method: 'POST' })).status).toBe(204);
  expect(revealed).toEqual([data.path]);
  const card = present(resultCard(f.ledger, f.id));
  expect(card).toMatchObject({ did: [], not: [], summary: '交了 3 个文件', plain: { worker: 'Claude Code', worker_said: facts.worker_said } });
  expect(card.plain?.artifacts.map((a) => a.name)).toEqual(['report.md', 'a #1.png', 'data.csv']);
  expect(card.plain?.started_at).not.toBeNull(); expect(card.plain?.elapsed_ms).toBeGreaterThanOrEqual(0);
});

it('只有结论没有文件也算 done；结果卡写没有产物', async () => {
  const f = await fixture();
  await f.start(); await f.end('查过了，结论是现有机制够用，不用写文件。');
  expect(f.tickets.get(f.id)?.outcome).toBe('done');
  expect(f.files()).toEqual([]);
  expect(resultCard(f.ledger, f.id)).toMatchObject({ summary: '没有产物', plain: { artifacts: [], worker_said: '查过了，结论是现有机制够用，不用写文件。' } });
});

it('只装了依赖、没做出文件：和空目录一样，结果卡写没有产物', async () => {
  const f = await fixture();
  await f.start(); putFiles(f.taskDir, 'env-py/pyvenv.cfg', 'env-py/bin/python', 'node_modules/x/index.js');
  await f.end('依赖装好了，没有要交的文件。');
  expect(f.tickets.get(f.id)?.outcome).toBe('done');
  expect(f.files()).toEqual([]);
  expect(resultCard(f.ledger, f.id)).toMatchObject({ summary: '没有产物', plain: { artifacts: [] } });
});

it('既没文件也没结论：end，不登记产物', async () => {
  const f = await fixture();
  await f.start(); await f.end('');
  expect(f.tickets.get(f.id)?.outcome).toBe('end');
  expect(f.files()).toEqual([]);
});

it('停掉的任务是 cancelled，目录里有文件也不登记', async () => {
  const f = await fixture();
  await f.start(); writeFileSync(join(f.taskDir, 'half.md'), '半成品');
  f.tickets.cancel('cancel:1', f.id); await f.runner.execute(f.lastEffect());
  present(f.results.at(-1))({ stopReason: 'cancelled', lastMessage: '' });
  await waitFor(() => f.tickets.get(f.id)?.status === 'ended');
  expect(f.tickets.get(f.id)?.outcome).toBe('cancelled');
  expect(f.files()).toEqual([]);
});

it('同一任务再交一次，产物按相对路径覆盖，不多出一行', async () => {
  const f = await fixture();
  await f.start(); writeFileSync(join(f.taskDir, 'report.md'), 'v1'); await f.end('第一版。');
  const id = present(f.files()[0]).id;
  f.ledger.db.prepare('UPDATE agent_files SET archived_at=? WHERE id=?').run('archived', id);
  const a = present(f.tickets.latest(f.id)); const next = newId('asg');
  f.ledger.db.prepare("UPDATE tickets SET status='running',outcome=NULL WHERE id=?").run(f.id);
  f.ledger.db.prepare("INSERT INTO assignments (id,ticket_id,session_id,worker,node_id,status) VALUES (?,?,?,?,?,'queued')").run(next, f.id, a.session_id, a.worker, a.node_id);
  f.tickets.effect(`resume:${next}`, 'resume', { assignmentId: next, ticketId: f.id });
  await f.start(); writeFileSync(join(f.taskDir, 'report.md'), 'version 2'); await f.end('第二版。');
  expect(f.files()).toEqual([{ id, path: join(f.taskDir, 'report.md'), name: 'report.md', size: 9 }]);
  expect(f.ledger.db.prepare('SELECT archived_at FROM agent_files WHERE id=?').get(id)).toEqual({ archived_at: 'archived' });
  expect(f.facts().filter((x) => x.outcome === 'done')).toHaveLength(2);
});

// 产物发回来话渠道：工人事实行由汇报那条确定性路径带出，文件跟在元那句话后面。
function delivered(f: ReturnType<typeof yuanFixture>, via: Via, file = 'report.md') {
  const taskDir = taskDirFor(join(f.dataDir, 'workspace/tasks'), '调研');
  writeFileSync(join(taskDir, file), '# 结论\n');
  const t = new Tickets(f.ledger).dispatch(`dispatch:${taskDir}`, { title: '调研', goal: 'g', taskDir, originVia: via, worker: 'claude-code', threadId: 'thr-main', nodeId: 'mac' });
  const a = present(new Tickets(f.ledger).latest(t.id));
  const worker = newId('in');
  f.ledger.db.transaction(() => {
    f.ledger.db.prepare("UPDATE assignments SET status='completed',ended_at=? WHERE id=?").run(new Date().toISOString(), a.id);
    f.ledger.db.prepare("UPDATE tickets SET status='ended',outcome='done' WHERE id=?").run(t.id);
    f.ledger.db.prepare("INSERT INTO inbound (id,source,thread_id,ticket_id,body,created_at) VALUES (?,'worker','thr-main',?,?,?)").run(worker, t.id, JSON.stringify({ report_managed: true, ticket_id: t.id, assignment_id: a.id, outcome: 'done', artifacts: [{ path: join(taskDir, file), name: file, size: 9 }] }), new Date().toISOString());
    recordReport(f.ledger, `ticket:${t.id}:${a.id}:ended:done`, t.id, 'done');
  })();
  return { ticket: t.id, worker, path: join(taskDir, file) };
}

it('Telegram 来的任务交了产物：文件 effect 排在元那句话之后，发回 Telegram', async () => {
  const f = yuanFixture();
  f.fake.plan.push({ text: '好的。' }); f.say('帮我调研一下', 'telegram'); await f.yuan.settled();
  const d = delivered(f, 'telegram');
  f.yuan.kick(); await waitFor(() => f.sends().some((s) => s.op.startsWith('files:')));
  const sends = f.sends().slice(1);
  expect(sends.map((s) => s.op.split(':')[0])).toEqual(['send', 'files']);
  expect(sends[1]).toEqual({ op: `files:${d.ticket}:${d.worker}`, via: 'telegram', text: '', files: [d.path], proactive: true, turn_id: sends[0]?.turn_id });
});

it('看板来的任务不发文件', async () => {
  const f = yuanFixture();
  delivered(f, 'web');
  f.yuan.kick(); await waitFor(() => (f.ledger.db.prepare("SELECT COUNT(*) n FROM inbound WHERE source='report' AND processed=1").get() as { n: number }).n === 1);
  expect(f.ledger.db.prepare("SELECT op_id FROM effects WHERE op_id LIKE 'files:%'").all()).toEqual([]);
});

it('taskFileEffects：工人事实行直接给也认（不出声那轮），汇报 id 展开回事实行；两次交付两条', () => {
  const f = yuanFixture();
  const one = delivered(f, 'feishu', 'a.md');
  expect(taskFileEffects(f.ledger, [one.worker], 'turn-x')).toEqual([{ op: `files:${one.ticket}:${one.worker}`, kind: 'channel_send', payload: { via: 'feishu', text: '', files: [one.path], proactive: true, turn_id: 'turn-x' } }]);
  // 同一任务第二次交付是另一条事实行，各发一次；重复给同一条只出一条。
  const again = newId('in');
  f.ledger.db.prepare("INSERT INTO inbound (id,source,thread_id,ticket_id,body,created_at) SELECT ?,source,thread_id,ticket_id,body,created_at FROM inbound WHERE id=?").run(again, one.worker);
  expect(taskFileEffects(f.ledger, [one.worker, again, one.worker]).map((e) => e.op)).toEqual([`files:${one.ticket}:${one.worker}`, `files:${one.ticket}:${again}`]);
  f.ledger.db.prepare("UPDATE inbound SET body=json_set(body,'$.outcome','end') WHERE id=?").run(again);
  expect(taskFileEffects(f.ledger, [again])).toEqual([]);
});

it.skipIf(!platform.info.can.sandbox)('工人交活标关键成品：完整产物进任务，主聊天与渠道只带选中的文件；不标只带文档', async () => {
  for (const marked of [false, true]) {
    const f = await fixture();
    const input = await f.start();
    expect(input.prompt).toContain('YUAN_DELIVERABLES:');
    mkdirSync(join(f.taskDir, 'source')); mkdirSync(join(f.taskDir, 'assets')); mkdirSync(join(f.taskDir, 'docs'));
    for (const name of ['调研.md', 'docs/说明.md', '成品.html', 'source/README.md', 'source/main.ts', 'assets/logo.png', 'run.log']) writeFileSync(join(f.taskDir, name), 'x');
    const report = '做完了。' + (marked ? '\nYUAN_DELIVERABLES: ["成品.html", "source/main.ts", "assets/logo.png", "../outside.md"]' : '');
    // 标了目录里没有的 ../outside.md：core 说没找到，催一次，催完照样交付。
    if (marked) {
      present(f.results.at(-1))({ stopReason: 'end_turn', lastMessage: report });
      await waitFor(() => f.lastEffect().kind === 'resume');
      expect((await f.start()).prompt).toContain('../outside.md');
    }
    await f.end(report);
    expect(f.facts().at(-1)).toMatchObject(marked ? { delivery: expect.arrayContaining([{ kind: 'file', target: '../outside.md', status: 'fail', text: '没找到' }]) } : { outcome: 'done' });
    const names = marked ? ['成品.html'] : ['docs/说明.md', '调研.md'];
    expect(f.facts().at(-1)).toMatchObject({ deliverables: names.map(n => join(f.taskDir, n)) });
    expect(f.files()).toHaveLength(7);
    const inbound = (f.ledger.db.prepare("SELECT id FROM inbound WHERE source='worker' AND ticket_id=?").get(f.id) as { id: string }).id;
    expect(taskFileEffects(f.ledger, [inbound])[0]?.payload.files).toEqual(names.map(n => join(f.taskDir, n)));
  }
});

it('明确不附交付物时：渠道不排空文件消息，完整产物仍然在任务里', () => {
  const f = yuanFixture(); const one = delivered(f, 'telegram');
  f.ledger.db.prepare("UPDATE inbound SET body=json_set(body,'$.deliverables',json('[]')) WHERE id=?").run(one.worker);
  expect(taskFileEffects(f.ledger, [one.worker])).toEqual([]);
});
