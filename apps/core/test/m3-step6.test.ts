import { readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import type { WorkerEventsResponse } from '@yuan/shared';
import { present } from './helpers.ts';
import { fixture } from './m3-fixture.ts';
import { planned } from './plan-step.ts';
import { Tickets } from '../src/ledger/tickets.ts';
import { stageReports } from '../src/ledger/reports.ts';
import { addApproval, listInbox } from '../src/ledger/inbox.ts';
import { Yuan } from '../src/agent/yuan.ts';
import { ProgressThrottle } from '../src/workers/progress-throttle.ts';
import { startInProcessFakeLLM } from './fakes/in-process-llm.ts';
import type { WorkerEvent } from '@yuan/shared';
import { taskTools } from '../src/agent/tools/tasks.ts';
import { git } from '../src/workers/worktree.ts';
import * as files from '../src/ledger/task-files.ts';
import * as sandbox from '../src/workers/sandbox.ts';
import { platform } from '../src/platform/index.ts';

it('配置的默认汇报模式用于建票，幂等重放不改旧票；无配置保持phase', async () => {
  const f = fixture();
  const input = { title: 'configured', goal: 'goal', repo: f.repo, worker: 'fake', threadId: 'thr-main', nodeId: 'mac', completion: [] };
  expect(new Tickets(f.ledger, { default_mode: 'mute' }).dispatch('configured', input).report_mode).toBe('mute');
  expect(new Tickets(f.ledger, { default_mode: 'all_done' }).dispatch('configured', input).report_mode).toBe('mute');
  expect(f.tickets.dispatch('default', input).report_mode).toBe('phase');
  const tool = taskTools({ status: { env: {}, apiModels: () => [] }, ledger: f.ledger, writer: f.writer, workers: f.workers, dataDir: f.d, deviceId: 'mac', turnId: 'configured', threadId: 'thr-main', report: { default_mode: 'all_done', digest_every_min: 2 }, wake: () => {}, updated: () => {} }).find(t => t.name === 'dispatch_task');
  expect(tool).toBeDefined();
  await tool?.execute('call', { title: 'via router', goal: 'goal', repo: f.repo, worker: 'fake' });
  expect(f.tickets.list()[0]?.report_mode).toBe('all_done');
});

it.each([2, 30])('Router通过配置使用%d分钟progress边界，重开Router也沿用账本时钟', async minutes => {
  const f = fixture(); f.config.report.digest_every_min = minutes;
  f.ledger.db.prepare("UPDATE tickets SET status='running'").run();
  planned(f, f.ticket.id, ['甲'], { at: 1000 });
  let router = new Yuan({ dataDir: f.d, config: f.config, ledger: f.ledger, writer: f.writer, env: {}, emit: () => {} });
  router.report(1000 + minutes * 60_000 - 1);
  expect(f.ledger.db.prepare('SELECT * FROM report_batches').all()).toHaveLength(0);
  router.report(1000 + minutes * 60_000);
  expect(f.ledger.db.prepare('SELECT * FROM report_batches').all()).toHaveLength(1);
  await router.close();
  planned(f, f.ticket.id, ['甲', '乙'], { at: 1001 + minutes * 60_000 });
  router = new Yuan({ dataDir: f.d, config: f.config, ledger: f.ledger, writer: f.writer, env: {}, emit: () => {} });
  // 上一次说进展的时刻在账本里：重开后边界前不说，到边界才说，而且只说新做完的那步。
  const reportedAt = () => (f.ledger.db.prepare("SELECT reported_at FROM report_facts ORDER BY id DESC LIMIT 1").get() as { reported_at: number | null }).reported_at;
  try {
    router.report(1000 + 2 * minutes * 60_000 - 1); expect(reportedAt()).toBeNull();
    router.report(1000 + 2 * minutes * 60_000); expect(reportedAt()).toBe(1000 + 2 * minutes * 60_000);
    expect(f.ledger.db.prepare('SELECT last_progress_at FROM report_clocks').get()).toEqual({ last_progress_at: 1000 + 2 * minutes * 60_000 });
    expect((f.ledger.db.prepare('SELECT text FROM report_batches ORDER BY rowid').all() as { text: string }[]).map(b => b.text))
      .toEqual(['1 个任务：task 在执行；刚做完「甲」（1/1）。', '1 个任务：task 在执行；刚做完「乙」（2/2）。']);
  }
  finally { await router.close(); }
});
it('无配置的progress合并仍然15分钟', () => {
  const f = fixture(); f.ledger.db.prepare("UPDATE tickets SET status='running'").run(); planned(f, f.ticket.id, ['甲'], { at: 1 });
  stageReports(f.ledger, 900000); expect(f.ledger.pending()).toHaveLength(0);
  stageReports(f.ledger, 900001); expect(f.ledger.pending()).toHaveLength(1);
});
it('FakeLLM工具轮经Router实际传递default_mode，未触及模型服务',async()=>{
  const f=fixture();const fake=startInProcessFakeLLM();
  f.config.providers.local={base_url:fake.baseUrl,api:'openai-completions',key:{source:'env',name:'YUAN_TEST_KEY'}};
  f.config.models.router={provider:'local',model:'deepseek-flash',thinking:'off'};f.config.report.default_mode='mute';
  fake.plan.push({toolCalls:[{name:'dispatch_task',arguments:{title:'配置接线',goal:'goal',repo:f.repo,worker:'fake'}}]},{text:'任务已记下'});
  const router=new Yuan({dataDir:f.d,config:f.config,workers:f.workers,ledger:f.ledger,writer:f.writer,env:{YUAN_TEST_KEY:'fake'},emit:()=>{}});
  try{f.ledger.recordUser(f.writer.user('派一个任务'));router.kick();await router.settled();expect(f.tickets.list()[0]).toMatchObject({title:'配置接线',report_mode:'mute'});expect(fake.requests).toHaveLength(2);}
  finally{await router.close();await fake.close();}
});
it('碎片完整落盘，SSE节流只剩首尾，不能声称默认列表完整成句',()=>{
  vi.useFakeTimers();const f=fixture();const pushed:WorkerEvent[]=[];const throttle=new ProgressThrottle(e=>pushed.push(e));
  try{
    for(const text of ['我先','看一下。','没','问题。'])throttle.push(f.tickets.event(f.latest().id,'message_chunk',{content:{text}}));
    vi.advanceTimersByTime(1000);
    const concat=(events:WorkerEvent[])=>events.map(e=>(JSON.parse(e.payload) as {content:{text:string}}).content.text).join('');
    expect(concat(pushed)).toBe('我先问题。');expect(pushed.map(e=>e.id)).toEqual([1,4]);
    expect(concat(f.tickets.eventsForTicket(f.ticket.id,0,500).events)).toBe('我先看一下。没问题。');
  }finally{throttle.close();vi.useRealTimers();}
});

it('完整事件按票跨assignment分页，含所有碎片；不改变现有恢复接口且仍默认拒', async () => {
  const f = fixture(); const a = f.latest();
  const first = f.tickets.event(a.id, 'message_chunk', { content: { text: '我先' } });
  f.tickets.event(a.id, 'message_chunk', { content: { text: '看完' } });
  f.ledger.db.prepare("INSERT INTO assignments(id,ticket_id,session_id,worker,node_id,status) VALUES('next',?,?,'fake','mac','running')").run(f.ticket.id, a.session_id);
  f.tickets.event('next', 'message_chunk', { content: { text: '代码' } });
  const foreign = f.tickets.dispatch('foreign', { title: 'other', goal: '', repo: f.repo, worker: 'fake', threadId: 'thr-main', nodeId: 'mac' });
  f.tickets.event(present(f.tickets.latest(foreign.id)).id, 'tool_call', {});
  const path = `/api/worker-events?ticket_id=${f.ticket.id}&after=0&limit=2`;
  expect((await f.req(path)).status).toBe(401); await f.auth();
  const response = await f.req(path); expect(response.status).toBe(200);
  const page = await response.json() as WorkerEventsResponse;
  expect(page.events.map(e => e.id)).toEqual([first.id, first.id + 1]);
  // 首次分页之后再落盘的本票事件不混进这次全量快照。
  f.tickets.event('next', 'thought', {});
  const next = await (await f.req(`/api/worker-events?ticket_id=${f.ticket.id}&after=${page.next_after}&limit=2&through=${page.through}`)).json() as WorkerEventsResponse;
  expect(next.events.map(e => e.id)).toEqual([first.id + 2]); expect(next.next_after).toBeNull();
  expect((await (await f.req('/api/worker-events?after=0')).json() as WorkerEventsResponse).events).toHaveLength(3);
  expect((await f.req('/api/worker-events?ticket_id=missing&after=0')).status).toBe(404);
  expect((await f.req(`/api/worker-events?ticket_id=${f.ticket.id}&after=0&through=bad`)).status).toBe(400);
});
it('事件计数按完整分段计算，即便首次只有5条关键事件也能展开旧历史',()=>{
  const f=fixture();const a=f.latest();
  for(let i=0;i<7;i++)f.tickets.event(a.id,'tool_call',{});
  f.tickets.event(a.id,'message_chunk',{content:{text:'我先'}});f.tickets.event(a.id,'message_chunk',{content:{text:'看完'}});
  f.tickets.event(a.id,'thought',{});f.tickets.event(a.id,'thought',{});
  expect(f.tickets.view(f.ticket.id)).toMatchObject({event_entry_count:9});
  expect(f.tickets.view(f.ticket.id)?.events).toHaveLength(5);
});

it('第57条：只落盘的四类不进展开全部和计数，也不打断消息分段',async()=>{
  const f=fixture();const a=f.latest();
  const first=f.tickets.event(a.id,'message_chunk',{content:{text:'我先'}});
  for(const kind of ['usage_update','available_commands_update','session_info_update','config_option_update'])f.tickets.event(a.id,kind,{});
  const second=f.tickets.event(a.id,'message_chunk',{content:{text:'看完'}});
  expect(f.tickets.view(f.ticket.id)).toMatchObject({event_entry_count:1});
  expect(f.tickets.eventsForTicket(f.ticket.id,0,500).events.map(e=>e.id)).toEqual([first.id,second.id]);
});

it('E2E的commit-review确实由ACP子进程提交审阅文件',async()=>{
  const f=fixture('commit-review');await f.execute('start_assignment');
  await vi.waitFor(()=>expect(f.tickets.get(f.ticket.id)?.status).toBe('ended'),{timeout:5000});
  expect(files.changes(f.tickets,f.ticket.id).review_files).toEqual([{path:'package.json',kind:'package_manifest'},{path:'test/review.test.ts',kind:'test'}]);
});
it('E2E的slow-cancel先记录请求，真ACP回执之后才结束',async()=>{
  const f=fixture('slow-cancel');await f.execute('start_assignment');
  await vi.waitFor(()=>expect(f.latest().status).toBe('running'),{timeout:5000});
  f.tickets.cancel('cancel',f.ticket.id);const cancelled=f.execute('send_cancel');
  expect(f.tickets.get(f.ticket.id)?.status).not.toBe('ended');
  expect(f.tickets.view(f.ticket.id)?.wording.confirmed).toBeNull();
  await cancelled;await vi.waitFor(()=>expect(f.tickets.get(f.ticket.id)?.status).toBe('ended'),{timeout:5000});
  expect(f.tickets.view(f.ticket.id)?.wording.confirmed).toBe('已确认停止');
});
it.each(['failed','cancelled'] as const)('%s结束票不能验收：拿不到nonce，直接提交也不记验收',async outcome=>{
  const f=fixture();f.ledger.db.prepare("UPDATE tickets SET status='ended',outcome=? WHERE id=?").run(outcome,f.ticket.id);await f.auth();
  const nonce=await f.req('/api/privileged/nonces',{card_kind:'accepted',card_id:f.ticket.id});
  expect(nonce.status).toBe(409);expect(await nonce.json()).toMatchObject({code:'card_not_actionable'});
  const response=await f.req(`/api/privileged/tasks/${f.ticket.id}/accepted`,{nonce:'x',confirm_method:'session_nonce'});
  expect(response.status).toBeGreaterThanOrEqual(400);expect(response.status).toBeLessThan(500);
  expect(f.tickets.get(f.ticket.id)).toMatchObject({outcome,accepted_at:null});
});

it.each([
  ['apps/a/test/unit.ts', 'test'], ['x/foo.spec.tsx', 'test'], ['tests/中文\n测试.ts', 'test'],
  ['vitest.config.ts', 'config'], ['.npmrc', 'config'], ['tsconfig.json', 'config'], ['.github/workflows/ci.yml', 'config'],
  ['scripts/check', 'script'], ['tools/run.py', 'script'], ['bin/run', 'script'], ['x/check.sh', 'script'],
  ['.claude/hooks/run', 'config'], ['.claude/hooks/run.sh', 'script'], ['.envrc', 'config'], ['.env.local', 'config'], ['.vscode/launch', 'config'], ['.devcontainer/Dockerfile', 'config'],
  ['pnpm-lock.yaml', 'lockfile'], ['package-lock.json', 'lockfile'], ['yarn.lock', 'lockfile'],
  ['apps/web/package.json', 'package_manifest'], ['src/main.ts', null], ['README.md', null],
])('diff清单规则 %s → %s', (path, kind) => { expect(files.reviewFileKind(path)).toBe(kind); });

it('清单包含提交后又回退的路径、未提交/未跟踪文件和NUL分隔的中文换行路径；读取失败不冒充空', () => {
  const f = fixture(); const a = f.latest(); const baseline = git(f.repo, ['rev-parse', 'HEAD']);
  f.ledger.db.prepare('UPDATE sessions SET cwd=?,baseline=? WHERE id=?').run(f.repo, baseline, a.session_id);
  mkdirSync(join(f.repo, 'test')); // Windows 的文件名里写不了换行和引号。
  const name = platform.info.os === 'windows' ? 'test/中文 空格.ts' : 'test/中文\n引号".ts';
  writeFileSync(join(f.repo, name), 'test'); writeFileSync(join(f.repo, 'package.json'), '{}');
  git(f.repo, ['add', '.']); git(f.repo, ['-c','user.name=Fake','-c','user.email=fake@localhost','commit','-m','work']);
  git(f.repo, ['rm', '--', 'package.json']); writeFileSync(join(f.repo, 'pnpm-lock.yaml'), 'lock');
  expect(files.changes(f.tickets, f.ticket.id).review_files).toEqual([
    { path: 'package.json', kind: 'package_manifest' }, { path: name, kind: 'test' }, { path: 'pnpm-lock.yaml', kind: 'lockfile' },
  ]);
  f.ledger.db.prepare("UPDATE sessions SET baseline='missing' WHERE id=?").run(a.session_id);
  expect(files.changes(f.tickets, f.ticket.id)).toMatchObject({ review_files: null, reason: expect.any(String) });
  f.ledger.db.prepare('UPDATE tickets SET branch_discarded_at=? WHERE id=?').run(new Date().toISOString(),f.ticket.id);
  expect(files.changes(f.tickets, f.ticket.id)).toMatchObject({ review_files: null, reason: '分支已丢弃，没有改动清单' });
});

it('测试与回归脚本复用唯一票TMPDIR路径函数，不再手拼；函数行为保持', () => {
  vi.stubEnv('YUAN_TEST_TICKET_TMP_ROOT', '');
  expect(sandbox.ticketTmpPath('tkt-ABCDef12')).toBe(join(platform.files.tmpRoot(), 'yuan-abcdef12'));
  vi.unstubAllEnvs();
  for (const file of ['test/m3-fixture.ts', 'test/m21-sandbox.test.ts', 'test/m21-done.test.ts', 'test/m2-ledger-recovery.test.ts', 'scripts/sandbox-regress.ts']) {
    const source = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
    expect(source).not.toMatch(/`\/tmp\/yuan-\$\{/);
    expect(source).toContain('ticketTmpPath');
  }
});

it('132 卡片任务上下文取最新一次派工；无法关联任务时不编造标题', () => {
  const f = fixture();
  const ticket = f.tickets.dispatch('ctx', { title: '上下文任务', goal: 'goal', repo: f.repo, worker: 'fake', threadId: 'thr-main', nodeId: 'mac', completion: [] });
  addApproval(f.ledger, ticket.id, 'worker_permission', { action: 'push' });
  const before = listInbox(f.ledger).find(item => item.kind === 'approval');
  expect(before?.context).toEqual({ ticket_id: ticket.id, task_title: '上下文任务', worker: 'fake', worktree: null, branch: null });
  const sid = (branch: string) => { const id = `ses-${branch}`; f.ledger.db.prepare("INSERT INTO sessions(id,worker,node_id,cwd,branch,created_at) VALUES(?,'fake','mac',?,?,'2026-01-01T00:00:00Z')").run(id, `/wt/${branch}`, branch); return id; };
  for (const branch of ['old', 'new']) f.ledger.db.prepare("INSERT INTO assignments(id,ticket_id,session_id,worker,node_id,status) VALUES(?,?,?,'fake','mac','running')").run(`asg-${branch}`, ticket.id, sid(branch));
  expect(listInbox(f.ledger).find(item => item.kind === 'approval')?.context).toEqual({ ticket_id: ticket.id, task_title: '上下文任务', worker: 'fake', worktree: '/wt/new', branch: 'new' });
  f.ledger.db.prepare("INSERT INTO inbox_items VALUES('q1','question',NULL,'{}','open',?)").run(new Date().toISOString());
  expect(listInbox(f.ledger).find(item => item.id === 'q1')).not.toHaveProperty('context');
  f.ledger.db.prepare("INSERT INTO approvals(id,ticket_id,action,detail,status) VALUES('a-none',NULL,'worker_permission','{}','pending')").run();
  f.ledger.db.prepare("INSERT INTO inbox_items VALUES('a1','approval','a-none','{}','open',?)").run(new Date().toISOString());
  expect(listInbox(f.ledger).find(item => item.id === 'a1')).not.toHaveProperty('context');
});

it('第27条①：票目录只在 vitest 里才能换根，产品路径不认这个变量', () => {
  vi.stubEnv('YUAN_TEST_TICKET_TMP_ROOT', '/tmp/yuan-parent');
  expect(sandbox.ticketTmpPath('tkt-ABCDef12')).toBe(join('/tmp/yuan-parent', 'yuan-abcdef12'));
  vi.stubEnv('VITEST', '');
  expect(sandbox.ticketTmpPath('tkt-ABCDef12')).toBe(join(platform.files.tmpRoot(), 'yuan-abcdef12'));
  vi.unstubAllEnvs();
});
