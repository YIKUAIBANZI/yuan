import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { dump } from 'js-yaml';
import { expect, it } from 'vitest';
import { createCore } from '../src/start.ts';
import { loadWorkers } from '../src/workers/registry.ts';
import { readArchive } from '../src/memory/archive.ts';
import { git } from '../src/workers/worktree.ts';
import { startFakeLLM } from './fakes/fake-llm.ts';
import { boardClient, jsonLines, present, testConfig, waitFor } from './helpers.ts';
import { fixture } from './m3-fixture.ts';
import { startInProcessFakeLLM } from './fakes/in-process-llm.ts';
import { Yuan } from '../src/agent/yuan.ts';
import type { ArchiveEvent } from '@yuan/shared';
import { contextText } from '../src/agent/view.ts';
import { platform } from '../src/platform/index.ts';
it.skipIf(!platform.info.can.sandbox)('chat → transactional dispatch → worktree/ACP → ledger/SSE → factual Router report', async () => {
  const dir = mkdtempSync(join(tmpdir(),'yuan-m2-full-')); const fake = await startFakeLLM(); const abort = new AbortController(); let core: Awaited<ReturnType<typeof createCore>> | undefined;
  const log = join(dir,'rpc.jsonl');
  try {
    testConfig(dir, fake.baseUrl); const repo = join(dir,'repo'); mkdirSync(repo); git(repo,['init']); git(repo,['-c','user.name=Fake','-c','user.email=fake@example.invalid','commit','--allow-empty','-m','base']);
    const workers = loadWorkers(join(dir,'config/workers.yaml')); workers.sandbox = true; workers.claude = process.execPath;
    // 模型传空已不能减项；要走 end 只能在配置里把默认标准置空。
    workers.completion.default_code_criteria = [];
    writeFileSync(join(dir,'config/workers.yaml'),dump(workers));
    fake.plan.push({ text: '我来记下。', toolCalls: [{ name: 'dispatch_task', arguments: { completion: [], worker: 'claude-code', title: '加一个单测', goal: '在临时仓库加一个单测', repo } }] }, { text: '任务已记下。' }, { text: '加一个单测已结束，还没核实。' }, { text: '根据工人事实，这是本地分支，尚未 push。' });
    core = await createCore({ dataDir: dir, env: { HOME: dir, PATH: process.env.PATH, YUAN_TEST_KEY: 'fake-only', ANTHROPIC_API_KEY: 'fake-parent-bait' }, port: 0, output: () => {}, workerCommand: { command: process.execPath, args: [fileURLToPath(new URL('./fake-acp-agent.ts',import.meta.url)), 'permission', log] } });
    const client = await boardClient(dir, core.port); const stream = await client('/api/stream',{ signal: abort.signal }); const reader = present(stream.body).getReader(); let sse = '';
    const receiving = (async () => { try { for (;;) { const chunk = await reader.read(); if (chunk.done) break; sse += new TextDecoder().decode(chunk.value); } } catch { /* 测试结束 abort。 */ } })();
    let leanSse = ''; const leanReader = present((await client('/api/stream?lean=1',{ signal: abort.signal })).body).getReader();
    const leanReceiving = (async () => { try { for (;;) { const chunk = await leanReader.read(); if (chunk.done) break; leanSse += new TextDecoder().decode(chunk.value); } } catch { /* 测试结束 abort。 */ } })();
    const response = await client('/api/messages',{ method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: '在临时仓库加一个单测' }) }); expect(response.status).toBe(202);
    await waitFor(() => readArchive(dir,'mac').filter((e) => e.type === 'assistant_message').length === 2);
    const tasks = await (await client('/api/tasks')).json() as { tasks: { status: string; branch: string; baseline: string; outcome: string; wording: { confirmed: string }; events: { kind: string }[] }[] };
    // 手机那份一件不少，只是不带事件明细；什么时候收尾的本来要从事件认，替它认好。
    const lean = await (await client('/api/tasks?lean=1')).json() as { tasks: { events: unknown[] }[] };
    expect(lean.tasks).toEqual(tasks.tasks.map(t => ({ ...t, events: [], ended_at: expect.any(String) as string })));
    expect(tasks.tasks).toHaveLength(1); expect(tasks.tasks[0]).toMatchObject({ status: 'completed', branch: expect.stringMatching(/^yuan\//), baseline: expect.any(String), outcome: 'end', wording: { confirmed: '工人已结束；核实没跑测试（仓库没有测试命令）' } });
    const chat = await (await client('/api/messages')).json() as { messages: { type: string }[] };
    expect(new Set(chat.messages.map((m) => m.type))).toEqual(new Set(['user_message','assistant_message']));
    await waitFor(() => sse.includes('worker.event') && sse.includes('task.updated') && sse.includes('加一个单测已结束，还没核实。')); expect(sse).not.toContain('已确认完成');
    await waitFor(() => leanSse.includes('加一个单测已结束，还没核实。')); expect(leanSse).toContain('task.updated'); expect(leanSse).not.toContain('worker.event');
    const db = new Database(join(dir,'ledger.db'),{ readonly: true }); try {
      expect(db.prepare('SELECT status FROM effects').all()).toEqual([{ status: 'done' }]);
      expect(db.prepare('SELECT source,processed FROM inbound ORDER BY rowid').all()).toEqual([{ source: 'chat',processed: 1 },{ source: 'worker',processed: 1 },{ source: 'report',processed: 1 }]);
      expect(db.prepare("SELECT status FROM approvals").all()).toEqual([{ status: 'denied' }]);
    } finally { db.close(); }
    // 票刚结束：汇报由元自己说，说的话进主聊天，原来的模板句不出现。
    expect(fake.requests).toHaveLength(3);
    expect(readArchive(dir, 'mac').filter((e) => e.type === 'assistant_message').at(-1)?.text).toBe('加一个单测已结束，还没核实。');
    expect((await client('/api/messages', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: '说说工人结果和工作区状态' }) })).status).toBe(202);
    await waitFor(() => readArchive(dir, 'mac').filter(e => e.type === 'assistant_message').length === 3);
    expect(fake.requests).toHaveLength(4);
    expectEndedTaskContext(fake.requests[3]?.body ?? '', '加一个单测', readArchive(dir, 'mac'));
    abort.abort(); await receiving; await leanReceiving;
  } finally {
    abort.abort(); await core?.close(); await fake.close();
    for (const row of jsonLines(log)) if (row.kind === 'env') expect(() => process.kill(row.pid as number,0)).toThrow();
    rmSync(dir,{ recursive: true,force: true });
  }
},20000);

it.skipIf(!platform.info.can.sandbox)('F6/129：进程内FakeLLM/FakeAcpAgent确认终态只给摘要，原始事实留在数据流水', async () => {
  const f = fixture('permission');
  const fake = startInProcessFakeLLM();
  const router = new Yuan({ voiceModel: null, dataDir: f.d, ledger: f.ledger, writer: f.writer, config: testConfig(f.d, fake.baseUrl), workers: f.workers, env: { YUAN_TEST_KEY: 'fake-only', ANTHROPIC_API_KEY: 'fake-parent-bait' }, emit: () => {} });
  try {
    fake.plan.push({ text: '先核对账本。', toolCalls: [{ name: 'list_tasks', arguments: {} }] }, { text: '任务已记下。' }, { text: '任务已结束，还没核实。' }, { text: '这是本地分支，尚未 push。' });
    f.ledger.recordUser(f.writer.user('核对任务'));
    router.kick(); await router.settled();
    expect(fake.requests).toHaveLength(2);
    await f.execute('start_assignment');
    await waitFor(() => f.tickets.get(f.ticket.id)?.status === 'ended');
    router.kick(); await router.settled();
    expect(f.ledger.db.prepare('SELECT source,processed FROM inbound ORDER BY rowid').all()).toEqual([{ source: 'chat', processed: 1 }, { source: 'worker', processed: 1 }, { source: 'report', processed: 1 }]);
    expect(fake.requests).toHaveLength(3);
    expect(readArchive(f.d, 'mac').filter((e) => e.type === 'assistant_message').at(-1)?.text).toBe('任务已结束，还没核实。');
    f.ledger.recordUser(f.writer.user('说说工人结果和工作区状态'));
    router.kick(); await router.settled();
    expect(fake.requests).toHaveLength(4);
    expectEndedTaskContext(fake.requests[3]?.body ?? '', f.ticket.title, readArchive(f.d, 'mac'));
  } finally { await router.close(); await fake.close(); }
});

function expectEndedTaskContext(body: string, title: string, archive: ArchiveEvent[]): void {
  const request = JSON.parse(body) as { messages: { content?: unknown }[] };
  expect(request.messages.at(-1)?.content).toContain(`${title}：已结束，未核实完成`);
  expect(body).not.toContain('uncommitted_files'); expect(body).not.toContain('/outside/forbidden'); expect(body).not.toContain('fake-parent-bait');
  const blocks = request.messages.flatMap(message => typeof message.content === 'string' ? [...message.content.matchAll(/<yuan_data kind="worker_result">\n([\s\S]*?)\n<\/yuan_data>/g)].map(match => match[1]) : []);
  // 第 141 条：汇报由元开口时，结束位置只留一段结果摘要，不带原始事实。
  expect(blocks).toHaveLength(1); expect(blocks[0]).toMatch(new RegExp(`^任务 \\S+「${title}」：已结束，未核实完成`)); expect(blocks[0]).toContain('被拒的动作：权限请求（');
  const facts = present(archive.find(e => e.type === 'task_event' && !e.event_id.startsWith('report:')));
  for (const fact of ['outcome','uncommitted_files','branch','baseline','git_log','diff_stat','denied_actions','worker_claim','工人自述，未核实']) expect(facts.text).toContain(fact);
  expect(facts.text).toContain('/outside/forbidden'); expect(contextText(facts)).toMatch(/^<yuan_data kind="task_event">/);
}
