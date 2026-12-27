import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import type { ReportFact, ReportTask, ReportCategory, ReportMode } from '@yuan/shared';
import { fixture } from './m3-fixture.ts';
import { readArchive } from '../src/memory/archive.ts';
import { Yuan } from '../src/agent/yuan.ts';
import { testConfig } from './helpers.ts';
import { createHttpApp } from '../src/http/server.ts';
import { recordReport, stageReports, REPORT_INTERVAL_MS, REPORT_DEDUP_MS } from '../src/ledger/reports.ts';
import { REPORT_MODES } from '@yuan/shared';
import { startInProcessFakeLLM } from './fakes/in-process-llm.ts';

const coreLog = (dir: string) => readdirSync(join(dir, 'logs')).filter(n => n.startsWith('core-')).flatMap(n => readFileSync(join(dir, 'logs', n), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l) as { type: string }));
const task = (report_mode: ReportMode = 'phase', id = 'a'): ReportTask => ({ id, title: id.toUpperCase(), status: 'running', outcome: null, report_mode });
const fact = (category: ReportCategory = 'progress', ticket_id = 'a', id = 1): ReportFact => ({ id, ticket_id, category, at: 0 });
it.each([
  [{ source: 'event', kind: 'tool_call' }, 'progress'],
  [{ source: 'event', kind: 'message_chunk', payload: '我已完成' }, 'progress'],
  [{ source: 'event', kind: 'init_verified' }, 'milestone'],
  [{ source: 'event', kind: 'unknown' }, 'blocked'],
  [{ source: 'approval' }, 'needs_approval'],
  [{ source: 'ticket', status: 'ended', outcome: 'failed' }, 'failed'],
  [{ source: 'ticket', status: 'ended', outcome: 'done' }, 'done'],
  [{ source: 'ticket', status: 'waiting_user', outcome: null }, 'blocked'],
  [{ source: 'event', kind: 'stop', payload: { reason: 'end_turn', outcome: 'done' } }, null],
  [{ source: 'event', kind: 'done' }, null],
  [{ source: 'event', kind: 'usage_update' }, null],
])('账本分类 %j → %s', async (input, expected) => {
  const { classifyReport } = await import('../src/ledger/reports.ts');
  expect(classifyReport(input)).toBe(expected);
});
it('第40条：Mandate外且不影响核实的拒绝折叠；声明动作被拒必须打断', async () => {
  const { classifyReport } = await import('../src/ledger/reports.ts');
  expect(classifyReport({ source: 'event', kind: 'permission_denied' })).toBeNull();
  expect(classifyReport({ source: 'event', kind: 'permission_denied', declared_action: 'push' })).toBe('blocked');
  expect(classifyReport({ source: 'event', kind: 'permission_denied', affects_verification: true })).toBe('blocked');
  const f = fixture();
  const e = f.tickets.event(f.latest().id, 'permission_denied', { request: { toolCall: { name: 'Read', rawInput: { file_path: `${f.repo}/CLAUDE.md` } } } });
  expect(f.tickets.eventsAfter(0, 100).events).toContainEqual(e);
  expect(f.ledger.db.prepare('SELECT * FROM report_facts').all()).toHaveLength(0);
});
it.each(['phase', 'all_done', 'mute'] as const)('%s × progress/打断矩阵', async mode => {
  const { planReport, REPORT_INTERVAL_MS } = await import('../src/ledger/reports.ts');
  const tasks = [task(mode)];
  expect(!!planReport(tasks, [fact()], 0, REPORT_INTERVAL_MS)).toBe(mode === 'phase');
  for (const category of ['blocked', 'needs_approval', 'failed'] as const)
    expect(planReport(tasks, [fact(category)], 0, 1)?.ids).toEqual([1]);
  const ended = [{ ...task(mode), status: 'ended' as const, outcome: 'done' as const }];
  expect(planReport(ended, [fact('done')], 0, 1)?.text).toContain('完成了');
});
it('15分钟边界、无进展不发、milestone不单独开口只搭车、all_done等全部结束', async () => {
  const { planReport, REPORT_INTERVAL_MS: ms } = await import('../src/ledger/reports.ts');
  expect(planReport([task()], [fact()], 0, ms - 1)).toBeNull();
  expect(planReport([task()], [fact()], 0, ms)?.ids).toEqual([1]);
  expect(planReport([task()], [], 0, ms * 20)).toBeNull();
  expect(planReport([task()], [fact('milestone')], 0, 1)).toBeNull();
  expect(planReport([task()], [fact('milestone'), fact('blocked', 'a', 2)], 0, 1)?.ids).toEqual([1, 2]);
  const tasks = [{ ...task('all_done'), status: 'ended' as const, outcome: 'done' as const }, task('all_done', 'b')];
  expect(planReport(tasks, [fact('done')], 0, ms)).toBeNull();
  tasks[1] = { ...task('all_done', 'b'), status: 'ended', outcome: 'done' };
  expect(planReport(tasks, [fact('done'), fact('done', 'b', 2)], 0, ms)?.text).toBe('2 个任务：A 完成了，B 完成了。');
});
it('多任务合成一句，不引用自述；取消请求和end不能说完成/已停止', async () => {
  const { planReport } = await import('../src/ledger/reports.ts');
  const tasks: ReportTask[] = [task(), { ...task('phase', 'b'), approval: 'push' }, { ...task('phase', 'c'), status: 'ended', outcome: 'done' }];
  expect(planReport(tasks, [fact('needs_approval', 'b')], 0, 1)?.text).toBe('3 个任务：A 在执行，B 等你处理 推送代码（现在只能拒绝，批准还没开放），C 完成了。');
  expect(planReport([{ ...task(), stopping: true }], [fact('blocked')], 0, 1)?.text).toContain('停止请求已记录，尚未确认');
  expect(planReport([{ ...task(), status: 'ended', outcome: 'end' }], [fact('milestone')], 0, 1)?.text).not.toContain('完成');
});
it('混合模式合报时，别的票进展不能带出静音或all_done票的普通进展',async()=>{
  const {planReport,REPORT_INTERVAL_MS}=await import('../src/ledger/reports.ts');
  expect(planReport([task(),task('mute','b'),task('all_done','c')],[fact()],0,REPORT_INTERVAL_MS)?.text).toBe('1 个任务：A 在执行。');
});
it('汇报模式写库幂等、校验枚举、配对和CSRF', async () => {
  const f = fixture(); const path = `/api/tasks/${f.ticket.id}/report-mode`;
  expect((await f.req(path, { report_mode: 'mute' }, '')).status).toBe(401);
  await f.auth();
  for (const report_mode of ['phase', 'all_done', 'mute']) {
    expect((await f.req(path, { report_mode })).status).toBe(200);
    const before = f.tickets.get(f.ticket.id)?.updated_at;
    expect((await f.req(path, { report_mode })).status).toBe(200);
    expect(f.tickets.get(f.ticket.id)?.updated_at).toBe(before);
    expect(f.tickets.view(f.ticket.id)).toMatchObject({ report_mode });
  }
  expect((await f.req(path, { report_mode: 'final' })).status).toBe(400);
  expect((await f.app.request(`http://yuan.localhost:8765${path}`, { method: 'POST', headers: { Host: 'yuan.localhost:8765', Origin: 'http://evil.test', 'content-type': 'application/json' }, body: '{}' })).status).toBe(403);
});
it('重启前落盘但未发布不漏打断；发布后重启不重复；整个汇报不调模型', async () => {
  const { stageReports } = await import('../src/ledger/reports.ts');
  const f = fixture();
  f.tickets.event(f.latest().id, 'unknown', {});
  stageReports(f.ledger, 10);
  expect(f.ledger.pending().filter(p => p.source === 'report')).toHaveLength(1);
  await f.restart();
  const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('禁止真模型'));
  const router = new Yuan({ voiceModel: null, dataDir: f.d, ledger: f.ledger, writer: f.writer, config: testConfig(f.d, 'http://fake.invalid'), env: { YUAN_TEST_KEY: 'fake' }, emit: e => f.hub.publish(e) });
  try {
    stageReports(f.ledger, 11); router.kick(); await router.settled();
    expect(readArchive(f.d, 'mac').filter(e => e.type === 'assistant_message')).toHaveLength(1);
    stageReports(f.ledger, 99999999); router.kick(); await router.settled();
    expect(readArchive(f.d, 'mac').filter(e => e.type === 'assistant_message')).toHaveLength(1);
    expect(fetch).not.toHaveBeenCalled();
    expect(f.events.some(e => e.type === 'chat.done')).toBe(true);
  } finally { await router.close(); fetch.mockRestore(); }
});
it('用户聊天模型尚未返回时汇报排队；模型失败后仍发布，保留聊天失败和待处理消息', async () => {
  const f=fixture(); let release=()=>{}; let called=false;
  const held=new Promise<void>(resolve=>{release=resolve;});
  const fetch=vi.spyOn(globalThis,'fetch').mockImplementation(async()=>{
    called=true; await held;
    throw new Error('FakeLLM中断');
  });
  const router=new Yuan({voiceModel:null,dataDir:f.d,ledger:f.ledger,writer:f.writer,config:testConfig(f.d,'http://fake.invalid'),env:{YUAN_TEST_KEY:'fake'},retryDelaysMs:[0,0,0],activityModel:async()=>'{}',emit:e=>f.hub.publish(e)});
  try {
    f.ledger.recordUser(f.writer.user('正在聊天'));
    router.kick(); await vi.waitFor(()=>expect(called).toBe(true));
    f.tickets.event(f.latest().id,'unknown',{});
    router.report(Date.now());
    expect(readArchive(f.d,'mac').filter(e=>e.type==='assistant_message')).toHaveLength(0);
    expect(f.events.some(e=>e.type==='chat.done'&&e.data.ok)).toBe(false);
    expect(f.ledger.pending().filter(p=>p.source==='report')).toHaveLength(1);
    release(); await router.settled();
    expect(readArchive(f.d,'mac').filter(e=>e.type==='assistant_message')).toHaveLength(1);
    expect(f.events.some(e=>e.type==='chat.done'&&e.data.ok)).toBe(true);
    expect(f.ledger.pending().map(p=>p.source)).toEqual(['chat']);
    expect(router.status).toBe('failed');
    expect(router.failureText).toBe('暂时连不上模型');
    expect(fetch).toHaveBeenCalledTimes(4);
    f.tickets.event(f.latest().id,'unknown',{});
    // 同一句卡住汇报 5 分钟内只发一次（questions 224），第二次放到 5 分钟后。
    router.report(Date.now()+REPORT_DEDUP_MS+1000); await router.settled();
    expect(readArchive(f.d,'mac').filter(e=>e.type==='assistant_message')).toHaveLength(2);
    expect(fetch).toHaveBeenCalledTimes(4);
  } finally { release(); await router.close(); fetch.mockRestore(); }
});
it('报告先写流水后账本提交失败，重启复用原流水，不重复发布', async () => {
  const f=fixture(); f.tickets.event(f.latest().id,'unknown',{});
  const options=()=>({voiceModel:null,dataDir:f.d,ledger:f.ledger,writer:f.writer,config:testConfig(f.d,'http://fake.invalid'),env:{},emit:()=>{}});
  let router=new Yuan(options());
  const publish=vi.spyOn(f.ledger,'publish').mockImplementationOnce(()=>{throw new Error('模拟提交前崩溃');});
  router.report(Date.now());
  await vi.waitFor(()=>expect(readArchive(f.d,'mac').filter(e=>e.type==='assistant_message')).toHaveLength(1));
  expect(f.ledger.pending().some(p=>p.source==='report')).toBe(true);
  publish.mockRestore(); await router.close(); await f.restart(); router=new Yuan(options());
  try {router.report(Date.now()); await vi.waitFor(()=>expect(f.ledger.pending()).toHaveLength(0)); expect(readArchive(f.d,'mac').filter(e=>e.type==='assistant_message')).toHaveLength(1);}
  finally {await router.close();}
});
it('汇报批次和消费游标同事务，落盘失败不吞掉打断事实',async()=>{
  const {stageReports}=await import('../src/ledger/reports.ts'); const f=fixture();
  f.tickets.event(f.latest().id,'unknown',{});
  f.ledger.db.exec("CREATE TRIGGER fail_report BEFORE INSERT ON inbound WHEN NEW.source='report' BEGIN SELECT RAISE(ABORT,'disk full'); END;");
  expect(()=>stageReports(f.ledger,10)).toThrow('disk full');
  expect(f.ledger.db.prepare('SELECT reported_at FROM report_facts').get()).toEqual({reported_at:null});
  expect(f.ledger.db.prepare('SELECT * FROM report_batches').all()).toHaveLength(0);
  f.ledger.db.exec('DROP TRIGGER fail_report');stageReports(f.ledger,11);
  expect(f.ledger.pending()).toHaveLength(1);
});
it('汇报定时器不会重新触发旧worker数据的失败模型回合',async()=>{
  const f=fixture();
  f.ledger.db.prepare('INSERT INTO inbound(id,source,ticket_id,body,created_at) VALUES(?,?,?,?,?)').run('worker:legacy','worker',f.ticket.id,'旧版工人数据',new Date().toISOString());
  const fetch=vi.spyOn(globalThis,'fetch').mockRejectedValue(new Error('FakeLLM不可用'));
  const router=new Yuan({voiceModel:null,dataDir:f.d,ledger:f.ledger,writer:f.writer,config:testConfig(f.d,'http://fake.invalid'),env:{YUAN_TEST_KEY:'fake'},retryDelaysMs:[0,0,0],emit:()=>{}});
  try {router.kick();await router.settled();const calls=fetch.mock.calls.length;expect(calls).toBeGreaterThan(0);router.report(Date.now());await router.settled();expect(fetch).toHaveBeenCalledTimes(calls);}
  finally{await router.close();fetch.mockRestore();}
});
it('首次升级识别旧版Router已汇报的worker inbound，避免重报旧终态',async()=>{
  const f=fixture();const a=f.latest();
  f.ledger.db.prepare("UPDATE tickets SET status='ended',outcome='done' WHERE id=?").run(f.ticket.id);
  const id=`worker:${a.id}:final`;
  f.ledger.db.prepare('INSERT INTO inbound(id,source,thread_id,ticket_id,body,created_at) VALUES(?,?,?,?,?,?)').run(id,'worker','thr-main',f.ticket.id,JSON.stringify({ticket_id:f.ticket.id,assignment_id:a.id,outcome:'done'}),new Date().toISOString());
  const old=f.writer.assistant('旧版已核实完成',`turn-${id}`,[id]);f.ledger.publish(old);
  const router=new Yuan({voiceModel:null,dataDir:f.d,ledger:f.ledger,writer:f.writer,config:testConfig(f.d,'http://fake.invalid'),env:{},emit:()=>{}});
  try{router.kick();await router.settled();expect(readArchive(f.d,'mac').filter(e=>e.type==='assistant_message')).toHaveLength(1);expect(f.ledger.pending()).toHaveLength(0);}
  finally{await router.close();}
});

const reportTexts = (f: ReturnType<typeof fixture>) => (f.ledger.db.prepare('SELECT text FROM report_batches ORDER BY rowid').all() as { text: string }[]).map(row => row.text);
const bashRequest = (command: string) => ({ toolCall: { name: 'Bash', rawInput: { command }, title: 'worker-data-bait' } });

it('F1：phase票提前done后消费旧progress，15分钟不能重复报完成', () => {
  const f = fixture();
  recordReport(f.ledger, 'progress:early', f.ticket.id, 'progress', 0);
  f.ledger.db.prepare("UPDATE tickets SET status='ended',outcome='done',updated_at=? WHERE id=?").run(new Date(5 * 60_000).toISOString(), f.ticket.id);
  stageReports(f.ledger, 5 * 60_000);
  expect(reportTexts(f)).toEqual(['1 个任务：task 完成了。']);
  stageReports(f.ledger, REPORT_INTERVAL_MS);
  expect(reportTexts(f)).toHaveLength(1);
  expect(f.ledger.db.prepare("SELECT * FROM report_facts WHERE category='progress' AND reported_at IS NULL").all()).toEqual([]);
});

it.each(['mute', 'all_done'])('F2：%s进展立即消费，切回phase只从新progress开始计时', mode => {
  const f = fixture();
  f.ledger.db.prepare("UPDATE tickets SET status='running',report_mode=? WHERE id=?").run(mode, f.ticket.id);
  recordReport(f.ledger, 'progress:muted', f.ticket.id, 'progress', 0);
  stageReports(f.ledger, 1);
  expect(f.ledger.db.prepare("SELECT reported_at FROM report_facts WHERE op_id='progress:muted'").get()).toEqual({ reported_at: 1 });
  f.ledger.db.prepare("UPDATE tickets SET report_mode='phase' WHERE id=?").run(f.ticket.id);
  recordReport(f.ledger, 'progress:new', f.ticket.id, 'progress', REPORT_INTERVAL_MS);
  stageReports(f.ledger, REPORT_INTERVAL_MS);
  stageReports(f.ledger, 2 * REPORT_INTERVAL_MS - 1);
  expect(reportTexts(f)).toEqual([]);
  stageReports(f.ledger, 2 * REPORT_INTERVAL_MS);
  expect(reportTexts(f)).toEqual(['1 个任务：task 在执行。']);
});

it('F2：all_done消费progress后仍由终态事实合报全部任务，之后无进展不发', () => {
  const f = fixture();
  const other = f.tickets.dispatch('dispatch:all-done', { title: 'other', goal: 'goal', repo: f.repo, worker: 'fake', threadId: 'thr-main', nodeId: 'mac', completion: [] });
  f.ledger.db.prepare("UPDATE tickets SET status='running',report_mode='all_done'").run();
  recordReport(f.ledger, 'progress:a', f.ticket.id, 'progress', 0);
  recordReport(f.ledger, 'progress:b', other.id, 'progress', 0);
  stageReports(f.ledger, REPORT_INTERVAL_MS);
  expect(reportTexts(f)).toEqual([]);
  expect(f.ledger.db.prepare("SELECT * FROM report_facts WHERE category='progress' AND reported_at IS NULL").all()).toEqual([]);
  f.ledger.db.prepare("UPDATE tickets SET status='ended',outcome='done',updated_at=? WHERE id=?").run(new Date(REPORT_INTERVAL_MS).toISOString(), f.ticket.id);
  stageReports(f.ledger, REPORT_INTERVAL_MS);
  expect(reportTexts(f)).toEqual([]);
  f.ledger.db.prepare("UPDATE tickets SET status='ended',outcome='done',updated_at=? WHERE id=?").run(new Date(2 * REPORT_INTERVAL_MS).toISOString(), other.id);
  stageReports(f.ledger, 2 * REPORT_INTERVAL_MS);
  expect(reportTexts(f)).toEqual(['2 个任务：task 完成了，other 完成了。']);
  stageReports(f.ledger, 3 * REPORT_INTERVAL_MS);
  expect(reportTexts(f)).toHaveLength(1);
});

it('F2：等待全跑完的终态不提前另一票progress的15分钟边界', () => {
  const f = fixture();
  f.ledger.db.prepare("UPDATE tickets SET status='ended',outcome='done',report_mode='all_done',updated_at=? WHERE id=?").run(new Date(0).toISOString(), f.ticket.id);
  const running = f.tickets.dispatch('dispatch:other', { title: 'other', goal: 'goal', repo: f.repo, worker: 'fake', threadId: 'thr-main', nodeId: 'mac', completion: [] });
  f.ledger.db.prepare("UPDATE tickets SET status='running' WHERE id=?").run(running.id);
  stageReports(f.ledger, 0);
  recordReport(f.ledger, 'progress:later', running.id, 'progress', 10 * 60_000);
  stageReports(f.ledger, REPORT_INTERVAL_MS);
  expect(reportTexts(f)).toEqual([]);
  stageReports(f.ledger, 25 * 60_000);
  expect(reportTexts(f)).toEqual(['1 个任务：other 在执行。']);
});

it.each(['denied', 'pending'])('F3a：waiting_user区分已尝试被拒和未尝试，%s审批不遮掉动作说明', status => {
  const f = fixture();
  const mandate = { ...JSON.parse(f.ticket.mandate), declared_actions: ['push', 'deploy'], needs_approval: ['push', 'deploy'] };
  f.ledger.db.prepare("UPDATE tickets SET status='waiting_user',mandate=? WHERE id=?").run(JSON.stringify(mandate), f.ticket.id);
  f.ledger.db.prepare("INSERT INTO approvals(id,ticket_id,action,detail,status) VALUES('denied-push',?,'worker_permission',?,?)").run(f.ticket.id, JSON.stringify({ action: 'push', request: bashRequest('git push origin worker-data-bait') }), status);
  stageReports(f.ledger, Date.now());
  expect(reportTexts(f)).toEqual(['1 个任务：task 卡在 推送代码（工人已尝试，被拒）、部署（工人未尝试），等你处理。']);
});

it.each(['declared_actions', 'needs_approval'])('F3b：运行中从最新assignment取%s的实际被拒动作', field => {
  const f = fixture();
  const mandate = { ...JSON.parse(f.ticket.mandate), declared_actions: [], needs_approval: [], [field]: ['push', 'deploy'] };
  f.ledger.db.prepare("UPDATE tickets SET status='running',mandate=? WHERE id=?").run(JSON.stringify(mandate), f.ticket.id);
  f.tickets.event(f.latest().id, 'permission_denied', { request: bashRequest('pnpm deploy'), text: 'worker-data-bait' });
  f.ledger.db.prepare("INSERT INTO assignments(id,ticket_id,session_id,worker,node_id,status) VALUES('asg-current',?,?,'fake','mac','running')").run(f.ticket.id, f.latest().session_id);
  f.tickets.event('asg-current', 'permission_denied', { request: bashRequest('git push origin worker-data-bait'), text: 'worker-data-bait' });
  f.tickets.event('asg-current', 'permission_denied', { request: bashRequest('npm publish'), action: 'deploy', text: 'worker-data-bait' });
  f.tickets.event('asg-current', 'permission_denied', { request: { toolCall: { name: 'Read', rawInput: { file_path: '/outside/worker-data-bait' } } }, action: 'deploy' });
  stageReports(f.ledger, Date.now());
  expect(reportTexts(f)).toEqual(['1 个任务：task 的 推送代码 被拒，工人还在执行。']);
});

it('F4：真实凭据拒绝路径的open alert触发自己授权措辞，resolved后不沿用', async () => {
  const f = fixture('ask-credentials');
  await f.execute('start_assignment');
  await vi.waitFor(() => expect(f.ledger.db.prepare("SELECT id FROM inbox_items WHERE id LIKE 'credentials:%' AND status='open'").get()).toBeDefined());
  expect(f.ledger.db.prepare("SELECT status FROM approvals WHERE ticket_id=?").all(f.ticket.id)).toEqual([{ status: 'denied' }]);
  stageReports(f.ledger, Date.now());
  expect(reportTexts(f).join('\n')).toContain('请你自己去授权，不能批准工人操作凭据');
  f.ledger.db.prepare("UPDATE inbox_items SET status='resolved' WHERE id LIKE 'credentials:%'").run();
  recordReport(f.ledger, 'blocked:after-resolution', f.ticket.id, 'blocked');
  stageReports(f.ledger, Date.now());
  expect(reportTexts(f).at(-1)).not.toContain('自己去授权');
});

it.each(['stageReports', 'publishReport'])('F5：%s失败不让已落盘聊天返回500，pump继续', async failure => {
  const f = fixture();
  const fake = startInProcessFakeLLM();
  fake.plan.push({ text: '聊天照常' });
  const config = testConfig(f.d, fake.baseUrl);
  const router = new Yuan({ voiceModel: null, dataDir: f.d, ledger: f.ledger, writer: f.writer, config, env: { YUAN_TEST_KEY: 'fake' }, emit: e => f.hub.publish(e) });
  const app = createHttpApp({ dataDir: f.d, config, ledger: f.ledger, writer: f.writer, yuan: router, hub: f.hub, port: () => 8765 });
  if (failure === 'stageReports') {
    f.tickets.event(f.latest().id, 'unknown', {});
    f.ledger.db.exec("CREATE TRIGGER fail_report BEFORE INSERT ON report_batches BEGIN SELECT RAISE(ABORT,'report disk full'); END;");
  } else {
    f.tickets.event(f.latest().id, 'unknown', {});
    vi.spyOn(f.ledger, 'publish').mockImplementationOnce(() => { throw new Error('report publish failed'); });
  }
  try {
    const response = await app.request('http://yuan.localhost:8765/api/messages', { method: 'POST', headers: { Host: 'yuan.localhost:8765', Origin: 'http://yuan.localhost:8765', 'content-type': 'application/json', Cookie: await f.pair() }, body: JSON.stringify({ text: '继续聊天' }) });
    expect(response.status).toBe(202);
    await router.settled();
    expect(f.events).toContainEqual(expect.objectContaining({ type: 'chat.done', data: { turn_id: 'report', event_id: null, text: '汇报没存下：出错了，原因在日志里', ok: false } }));
    expect(f.ledger.db.prepare("SELECT processed FROM inbound WHERE source='chat'").get()).toEqual({ processed: 1 });
    expect(fake.requests).toHaveLength(1);
    expect(readArchive(f.d, 'mac')).toContainEqual(expect.objectContaining({ type: 'assistant_message', text: '聊天照常' }));
    // 主人只看到那一句，原因在日志里。
    if (failure === 'publishReport') expect(coreLog(f.d)).toContainEqual(expect.objectContaining({ type: 'report_failed', message: 'report publish failed' }));
  } finally { await router.close(); await fake.close(); }
});

it('汇报事实缺失：主人看到那句话，日志留下 report_failed 和它的 turn_id', async () => {
  const f = fixture();
  const fake = startInProcessFakeLLM();
  fake.plan.push({ text: '聊天照常' });
  const config = testConfig(f.d, fake.baseUrl);
  const router = new Yuan({ voiceModel: null, dataDir: f.d, ledger: f.ledger, writer: f.writer, config, env: { YUAN_TEST_KEY: 'fake' }, emit: e => f.hub.publish(e) });
  const app = createHttpApp({ dataDir: f.d, config, ledger: f.ledger, writer: f.writer, yuan: router, hub: f.hub, port: () => 8765 });
  f.tickets.event(f.latest().id, 'unknown', {});
  stageReports(f.ledger, Date.now());
  const inboundId = (f.ledger.db.prepare("SELECT id FROM inbound WHERE source='report'").get() as { id: string }).id;
  f.ledger.db.prepare('DELETE FROM report_batches').run();
  try {
    await app.request('http://yuan.localhost:8765/api/messages', { method: 'POST', headers: { Host: 'yuan.localhost:8765', Origin: 'http://yuan.localhost:8765', 'content-type': 'application/json', Cookie: await f.pair() }, body: JSON.stringify({ text: '继续聊天' }) });
    await router.settled();
    expect(f.events).toContainEqual(expect.objectContaining({ type: 'chat.done', data: expect.objectContaining({ ok: false, text: '汇报没存下：出错了，原因在日志里' }) }));
    expect(coreLog(f.d)).toContainEqual(expect.objectContaining({ type: 'report_failed', turn_id: `turn-${inboundId}`, message: '汇报事实缺失', stack: expect.stringContaining('汇报事实缺失') }));
  } finally { await router.close(); await fake.close(); }
});

it('一轮对话处理失败：主人看到那句话，日志留下原因和对应的 turn_id', async () => {
  const f = fixture();
  const fake = startInProcessFakeLLM();
  fake.plan.push({ text: '这句存不下来' });
  const config = testConfig(f.d, fake.baseUrl);
  const router = new Yuan({ voiceModel: null, dataDir: f.d, ledger: f.ledger, writer: f.writer, config, env: { YUAN_TEST_KEY: 'fake' }, emit: e => f.hub.publish(e) });
  const app = createHttpApp({ dataDir: f.d, config, ledger: f.ledger, writer: f.writer, yuan: router, hub: f.hub, port: () => 8765 });
  vi.spyOn(f.ledger, 'publish').mockImplementationOnce(() => { throw new Error('chat publish failed'); });
  try {
    const response = await app.request('http://yuan.localhost:8765/api/messages', { method: 'POST', headers: { Host: 'yuan.localhost:8765', Origin: 'http://yuan.localhost:8765', 'content-type': 'application/json', Cookie: await f.pair() }, body: JSON.stringify({ text: '你好' }) });
    expect(response.status).toBe(202);
    await router.settled();
    const done = f.events.findLast(e => e.type === 'chat.done');
    expect(done).toMatchObject({ data: { ok: false, text: '这句没处理成：出错了，原因在日志里' } });
    const turnId = (done?.data as { turn_id: string }).turn_id;
    expect(coreLog(f.d)).toContainEqual(expect.objectContaining({ type: 'turn_failed', turn_id: turnId, message: 'chat publish failed', stack: expect.stringContaining('chat publish failed') }));
  } finally { await router.close(); await fake.close(); }
});

it('F7：共享汇报模式必须与SPEC一致', () => {
  expect(REPORT_MODES).toEqual(['phase', 'all_done', 'mute']);
});
it('没仓库的票做完，汇报只说「交付了」，不说完成', async () => {
  const { planReport } = await import('../src/ledger/reports.ts');
  const plain = [{ ...task('phase'), status: 'ended' as const, outcome: 'done' as const, plain: true }];
  const text = planReport(plain, [fact('done')], 0, 1)?.text;
  expect(text).toContain('交付了'); expect(text).not.toContain('完成了');
});
it('同一拍记下的汇报事实，先后跟票的创建顺序走（不随状态索引变成先结束后等你）', () => {
  const f = fixture();
  const db = f.ledger.db;
  db.prepare('DELETE FROM report_facts').run();
  db.prepare('DELETE FROM tickets').run();
  const ids = ['t1', 't2', 't3', 't4', 't5', 't6'];
  ids.forEach((id, i) => db.prepare('INSERT INTO tickets (id,title,goal,status,outcome,mandate,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)')
    .run(id, `任务${id}`, '目标', i % 2 === 0 ? 'ended' : 'waiting_user', i % 2 === 0 ? 'done' : null, '{}', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'));
  stageReports(f.ledger, Date.now());
  const rows = db.prepare('SELECT ticket_id FROM report_facts ORDER BY id').all() as { ticket_id: string }[];
  expect(rows.map(r => r.ticket_id)).toEqual(ids);
});
