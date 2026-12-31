// 设置 → 规则：表格增删改、地板只读，主人的规则送进元自己、工人任务书、代答三处提示词。
// 只验送到，不验模型照做。
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Hono } from 'hono';
import { afterEach, expect, it } from 'vitest';
import type { RulesResponse, Via, WorkerResult, WorkerStart } from '@yuan/shared';
import { ClaudeCodeBrain } from '../src/agent/brain/claude.ts';
import { acceptInput } from '../src/agent/input.ts';
import { taskTools } from '../src/agent/tools/tasks.ts';
import { initDataDir } from '../src/init.ts';
import { Ledger } from '../src/ledger/db.ts';
import { MemoryWriter } from '../src/memory/writer.ts';
import type { SettingsDeps } from '../src/settings/http.ts';
import { mountRules, rulesBlock } from '../src/settings/rules.ts';
import { setSetting, type Live } from '../src/settings/store.ts';
import { WorkerRunner } from '../src/workers/runner.ts';
import { snapshotRefs } from '../src/workers/refs-snapshot.ts';
import { ticketTmpPath } from '../src/workers/sandbox.ts';
import { git } from '../src/workers/worktree.ts';
import { yuanFixture } from './agent-helpers.ts';
import { startInProcessFakeLLM } from './fakes/in-process-llm.ts';
import { fixture as m3Fixture } from './m3-fixture.ts';
import { present, testConfig, testWorkers, waitFor } from './helpers.ts';

const cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn(); });
const RULE = '改 main 分支之前';

function api(ledger: Ledger, config = testConfig(tmpdir(), 'http://fake.invalid')) {
  const live = { config, workers: { workers: {} }, watchdog: {} } as unknown as Live;
  const app = new Hono(); mountRules(app, { ledger, live, emit: () => undefined } as unknown as SettingsDeps);
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await app.request(path, { method, headers: { 'content-type': 'application/json' }, ...(body !== undefined && { body: JSON.stringify(body) }) });
    return { status: res.status, json: await res.json() as RulesResponse & { error?: string } };
  };
  return {
    get: () => call('GET', '/api/settings/rules'),
    add: (text: unknown) => call('POST', '/api/settings/rules', { text }),
    put: (id: string, text: unknown) => call('PUT', `/api/settings/rules/${id}`, { text }),
    del: (id: string) => call('DELETE', `/api/settings/rules/${id}`),
  };
}

it('GET：地板三条在上、提示语，一开始没有主人的规则', async () => {
  const d = mkdtempSync(join(tmpdir(), 'yuan-rules-')); const ledger = new Ledger(d);
  cleanup.push(() => { ledger.close(); rmSync(d, { recursive: true, force: true }); });
  const { status, json } = await api(ledger).get();
  expect(status).toBe(200);
  expect(json.floor.map((r) => r.id)).toEqual(['floor-1', 'floor-2', 'floor-3']);
  const floor = json.floor.map((r) => r.text).join('\n');
  for (const word of ['推送', '合并', '发布', '部署', '对外发帖与评论', '付款', '永久删除', '看板确认', '密钥', '凭据']) expect(floor).toContain(word);
  expect(json.rules).toEqual([]);
  expect(json.hint).toBe('例如：修改 main 分支前先确认');
});

it('增改删按添加顺序，重启后还在；安全底线不能修改也删不了；空的和超长的拒收', async () => {
  const d = mkdtempSync(join(tmpdir(), 'yuan-rules-')); let ledger = new Ledger(d);
  cleanup.push(() => { ledger.close(); rmSync(d, { recursive: true, force: true }); });
  let r = api(ledger);
  const first = await r.add(`  ${RULE}  `);
  expect(first.status).toBe(200); expect(first.json.rules).toEqual([{ id: expect.any(String), text: RULE }]);
  const second = await r.add('删数据库表之前');
  expect(second.json.rules.map((x) => x.text)).toEqual([RULE, '删数据库表之前']);
  const [a, b] = second.json.rules.map((x) => x.id) as [string, string];

  expect((await r.put(a, '改 main 或 release 分支之前')).json.rules.map((x) => x.text)).toEqual(['改 main 或 release 分支之前', '删数据库表之前']);
  expect(await r.put('rule-none', '随便')).toMatchObject({ status: 404 });
  expect((await r.del(b)).json.rules.map((x) => x.id)).toEqual([a]);
  expect(await r.del('rule-none')).toMatchObject({ status: 200, json: { rules: [{ id: a }] } });

  for (const id of ['floor-1', 'floor-2', 'floor-3']) {
    expect(await r.put(id, '改掉')).toMatchObject({ status: 400, json: { error: '安全底线不能修改' } });
    expect(await r.del(id)).toMatchObject({ status: 400, json: { error: '安全底线不能修改' } });
  }
  for (const bad of ['', '   ', 'x'.repeat(201), 3, null]) {
    expect((await r.add(bad)).status).toBe(400);
    expect((await r.put(a, bad)).status).toBe(400);
  }
  expect((await r.add('x'.repeat(200))).status).toBe(200);

  ledger.close(); ledger = new Ledger(d); r = api(ledger);
  const after = await r.get();
  expect(after.json.rules.map((x) => x.text)).toEqual(['改 main 或 release 分支之前', 'x'.repeat(200)]);
  expect(after.json.floor).toHaveLength(3);
});

it('给模型看的那段：没规则是空串；有规则只列主人的，不列地板', () => {
  const d = mkdtempSync(join(tmpdir(), 'yuan-rules-')); const ledger = new Ledger(d);
  cleanup.push(() => { ledger.close(); rmSync(d, { recursive: true, force: true }); });
  expect(rulesBlock(ledger)).toBe('');
  setSetting(ledger, 'rules', [{ id: 'r1', text: RULE }]);
  const block = rulesBlock(ledger);
  expect(block).toContain('动手之前先问主人'); expect(block).toContain(`- ${RULE}`); expect(block).not.toContain('部署');
});

const systemOf = (body: { messages: { role: string; content: unknown }[] }) => String(body.messages.find((m) => m.role === 'system')?.content ?? '');

it('API 前台：加了规则，下一轮的系统提示里就有；没规则时没有这段', async () => {
  const f = yuanFixture(); const r = api(f.ledger, f.config);
  f.fake.plan.push({ text: '好' }); f.say('第一句'); await f.yuan.settled();
  expect(systemOf(f.body(0))).not.toContain('主人定的规矩');
  await r.add(RULE);
  f.fake.plan.push({ text: '好' }); f.say('第二句'); await f.yuan.settled();
  expect(systemOf(f.body(1))).toContain('主人定的规矩'); expect(systemOf(f.body(1))).toContain(RULE);
});

it('订阅前台（Claude CLI）：改了规则，下一轮起新会话，系统提示带上新规则', async () => {
  const f = yuanFixture({ brains: {} }); const r = api(f.ledger, f.config);
  const fake = fileURLToPath(new URL('./fakes/fake-claude.mjs', import.meta.url));
  const y = f.open({ brains: { claude: new ClaudeCodeBrain({ dataDir: f.dataDir, db: f.ledger.db, env: { PATH: process.env.PATH }, bin: [process.execPath, fake, '--scenario=normal', `--log-dir=${f.dataDir}`] }) } });
  y.chain.setPick('claude', { model: 'fake-model', effort: 'low' }); y.chain.setChain(['claude', 'codex', 'deepseek']);
  const say = (text: string, via: Via = 'web') => acceptInput({ writer: f.writer, ledger: f.ledger, yuan: y }, { source: 'chat', via, text });
  const boots = () => readFileSync(join(f.dataDir, 'brain', 'claude', 'web', 'fake-log.jsonl'), 'utf8').trim().split('\n')
    .map((l) => JSON.parse(l) as { argv?: string[] }).flatMap((l) => l.argv ? [l.argv[l.argv.indexOf('--system-prompt') + 1] ?? ''] : []);
  say('第一句'); await y.settled();
  expect(boots()).toHaveLength(1); expect(boots()[0]).not.toContain(RULE);
  await r.add(RULE);
  say('第二句'); await y.settled();
  expect(boots()).toHaveLength(2); expect(boots()[1]).toContain('主人定的规矩'); expect(boots()[1]).toContain(RULE);
});

it('没仓库的工人：任务书带上规则，碰到就用提问那一行停下来问', async () => {
  const d = realpathSync(mkdtempSync(join(tmpdir(), 'yuan-rules-plain-'))); initDataDir(d);
  const ledger = new Ledger(d); setSetting(ledger, 'rules', [{ id: 'r1', text: RULE }]);
  const writer = new MemoryWriter({ dataDir: d, deviceId: 'mac', timezone: 'Asia/Shanghai' });
  const workers = testWorkers({ 'claude-code': { adapter: 'claude-agent-acp', executable: process.execPath } });
  const inputs: WorkerStart[] = [];
  const runner = new WorkerRunner({ ledger, dataDir: d, workers, env: { PATH: process.env.PATH, HOME: d }, emit: () => {}, wakeEffects: () => {}, wakeRouter: () => {}, adapter: { start: async (input) => {
    inputs.push(input); input.onSpawn(0, 'fake'); input.onSession('fake-session'); input.onEvent('init_verified', {});
    return { pid: 0, command: 'fake', result: new Promise<WorkerResult>(() => {}), cancel: async () => {}, kill: async () => {} };
  } } });
  const tool = present(taskTools({ status: { env: {}, apiModels: () => [] }, ledger, writer, workers, dataDir: d, deviceId: 'mac', turnId: 'turn-1', threadId: 'thr-main', via: () => 'telegram', wake() {}, updated() {} }).find((t) => t.name === 'dispatch_task'));
  const { ticket_id: id } = (await tool.execute('call', { title: '调研', goal: '写成文档' })).details as { ticket_id: string };
  cleanup.push(async () => { await runner.close(); rmSync(ticketTmpPath(id), { recursive: true, force: true }); ledger.close(); rmSync(d, { recursive: true, force: true }); });
  await runner.execute(ledger.db.prepare('SELECT * FROM effects ORDER BY rowid DESC LIMIT 1').get() as Parameters<WorkerRunner['execute']>[0]);
  const prompt = present(inputs.at(-1)).prompt;
  expect(prompt).toContain(`- ${RULE}`); expect(prompt).toContain('碰到这些事就停下来问'); expect(prompt).toContain('YUAN_QUESTION');
});

it('有仓库的工人：任务书带上规则；没规则时不带', async () => {
  const prompts: string[] = [];
  const f = m3Fixture('commit', async (input, adapter) => { prompts.push(input.prompt); return adapter.start(input); });
  setSetting(f.ledger, 'rules', [{ id: 'r1', text: RULE }]);
  await f.execute('start_assignment'); await waitFor(() => f.latest().status === 'completed');
  expect(prompts[0]).toContain(`- ${RULE}`); expect(prompts[0]).toContain('碰到这些事就停下来问');
  const g = m3Fixture('commit', async (input, adapter) => { prompts.push(input.prompt); return adapter.start(input); });
  await g.execute('start_assignment'); await waitFor(() => g.latest().status === 'completed');
  expect(prompts[1]).not.toContain('主人定的规矩');
});

it('代答：系统提示带上规则，并说碰到就上报', async () => {
  const fake = startInProcessFakeLLM(); cleanup.push(() => fake.close());
  const f = m3Fixture('cancel');
  f.config.providers = testConfig(f.d, fake.baseUrl).providers;
  f.config.models.router = { provider: 'local', model: 'deepseek-flash', thinking: 'off' };
  setSetting(f.ledger, 'rules', [{ id: 'r1', text: RULE }]);
  const a = f.latest();
  f.ledger.db.prepare('UPDATE sessions SET cwd=?,branch=?,baseline=?,external_id=? WHERE id=?').run(f.repo, git(f.repo, ['branch', '--show-current']), git(f.repo, ['rev-parse', 'HEAD']), 'fake-session', a.session_id);
  f.tickets.event(a.id, 'refs_snapshot', snapshotRefs(f.repo));
  f.ledger.db.prepare("UPDATE assignments SET status='completed' WHERE id=?").run(a.id);
  f.ledger.db.prepare("UPDATE tickets SET status='running' WHERE id=?").run(f.ticket.id);
  f.runner.report(a.id, 'fake result', '已完成部分已提交\nYUAN_QUESTION: 要不要顺手把 main 上的旧接口删了？');
  fake.plan.push({ text: JSON.stringify({ decision: 'escalate', answer: '要主人定改不改 main', basis: '碰到主人的规则' }) });
  await f.execute('delegate_question');
  const system = systemOf(JSON.parse(present(fake.requests[0]).body) as { messages: { role: string; content: unknown }[] });
  expect(system).toContain(`- ${RULE}`); expect(system).toContain('一律上报');
});
