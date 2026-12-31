// 元的子 agent：只有 API key 也能派工人。真子进程、真 srt、假模型服务；key 只在 core 的模型口里。
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, expect, it, vi } from 'vitest';
import type { WorkerStart } from '@yuan/shared';
import { fixture } from './m3-fixture.ts';
import { present, testWorkers, waitFor, commandLines } from './helpers.ts';
import { startFakeLLM, type FakeStep } from './fakes/fake-llm.ts';
import { AcpAdapter } from '../src/workers/acp-adapter.ts';
import { windowOf } from '../src/workers/yuan-agent/compact.ts';
import type { KeyedApiModel } from '../src/agent/brain/api-models.ts';
import { Ledger } from '../src/ledger/db.ts';
import { initDataDir } from '../src/init.ts';
import { pickWorker } from '../src/workers/pick.ts';
import { requestSteer } from '../src/ledger/steers.ts';
import { resolveSandbox, ticketTmpPath } from '../src/workers/sandbox.ts';
import { ensureWorktree, git } from '../src/workers/worktree.ts';
import { slashed } from '../src/platform/paths.ts';
import { platform } from '../src/platform/index.ts';

const KEY = 'sk-secret-test';
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => { for (const c of cleanups.splice(0).reverse()) await c(); });

async function fakeModel(steps: FakeStep[]) {
  const llm = await startFakeLLM(); llm.plan.push(...steps); cleanups.push(() => llm.close());
  const model: KeyedApiModel = { id: 'api-a', label: 'fake', apiKey: KEY, spec: { provider: 'api-a', api: 'openai-completions', baseUrl: `${llm.baseUrl}/v1`, model: 'fake-model' } };
  return { llm, apiModel: async () => model };
}
const tool = (name: string, args: Record<string, unknown>, id = `call-${name}-${Math.random().toString(36).slice(2, 8)}`): FakeStep => ({ text: '', toolCalls: [{ name, arguments: args, id }] });
const toolResults = (body: string) => (JSON.parse(body) as { messages: { role: string; content: unknown }[] }).messages.filter(m => m.role === 'tool').map(m => JSON.stringify(m.content));

type F = ReturnType<typeof fixture>;
const assignmentsOf = (f: F, ticketId: string) => f.ledger.db.prepare('SELECT * FROM assignments WHERE ticket_id=? ORDER BY rowid').all(ticketId) as { id: string; status: string; worker: string; error: string | null }[];
const eventsOf = (f: F, id: string) => f.ledger.db.prepare('SELECT kind,payload FROM worker_events WHERE assignment_id=? ORDER BY id').all(id) as { kind: string; payload: string }[];

it.skipIf(platform.info.os === 'windows')('经 runner 全链路：子 agent 在 worktree 里写文件、git 提交；越界写被拒后照样收尾；子进程 env 没有任何 key，真 key 只到模型服务', async () => {
  const box: { tmp?: string } = {};
  const outside = join(tmpdir(), `yuan-agent-outside-${process.pid}.txt`);
  const { llm, apiModel } = await fakeModel([
    tool('Write', { path: 'hello.txt', content: '你好\n' }),
    tool('Write', { path: outside, content: 'x' }),
    tool('Bash', { command: 'env' }),
    tool('Bash', { command: 'git add hello.txt' }),
    tool('Bash', { command: "git commit -m 'add hello'" }),
    { text: '写好了 hello.txt 并提交。' },
  ]);
  const f = fixture('normal', (input: WorkerStart, adapter: AcpAdapter) => {
    if (input.adapter !== 'yuan-agent') return adapter.start(input);
    box.tmp = input.env.TMPDIR;
    return new AcpAdapter({ env: { PATH: process.env.PATH, HOME: f.d, ANTHROPIC_API_KEY: 'leak-check', OPENAI_API_KEY: 'leak-check' }, dataDir: f.d, apiModel, startupTimeoutMs: 30000 }).start(input);
  });
  f.workers.workers.subagent = { adapter: 'yuan-agent', executable: 'bundled', model: null } as never;
  writeFileSync(join(f.d, 'config/workers.yaml'), JSON.stringify(f.workers));
  const t = f.tickets.dispatch('dispatch:yuan-agent', { title: 'sub task', goal: '写 hello.txt 并提交', repo: f.repo, worker: 'subagent', threadId: 'thr-main', nodeId: 'mac', completion: [] });
  cleanups.push(() => rmSync(ticketTmpPath(t.id), { recursive: true, force: true }));
  const e = present(f.effects().find(x => x.kind === 'start_assignment' && x.status === 'pending' && (JSON.parse(x.payload) as { ticketId?: string }).ticketId === t.id));
  await f.runner.execute(e); f.ledger.db.prepare("UPDATE effects SET status='done' WHERE id=?").run(e.id);
  await waitFor(() => !['queued', 'starting', 'running', 'stop_requested'].includes(assignmentsOf(f, t.id).at(-1)?.status ?? 'queued'), 60000);

  const [a] = assignmentsOf(f, t.id);
  expect(present(a), present(a).error ?? '').toMatchObject({ worker: 'subagent', status: 'completed' });
  const events = eventsOf(f, present(a).id);
  expect(JSON.parse(present(events.find(x => x.kind === 'init_verified')).payload)).toEqual({ agent: 'yuan-agent', model: 'fake-model', sandbox: true });
  expect(events.filter(x => x.kind === 'usage').length).toBe(6);
  const cwd = present(f.tickets.session(present(f.tickets.latest(t.id)).session_id ?? '').cwd);
  expect(readFileSync(join(cwd, 'hello.txt'), 'utf8')).toBe('你好\n');
  expect(execFileSync('git', ['log', '-1', '--format=%s'], { cwd, encoding: 'utf8' }).trim()).toBe('add hello');
  expect(execFileSync('git', ['status', '--porcelain'], { cwd, encoding: 'utf8' })).toBe('');
  // 越界写：core 拒了，文件没写出来，模型在下一次请求里看到被拒并接着干。
  expect(existsSync(outside)).toBe(false);
  expect(toolResults(present(llm.requests[2]).body).at(-1)).toContain('core 拒了这一次');
  // key：子 agent 的命令看到的 env 里没有，模型服务收到的是 core 换上的真 key，令牌不外传。
  const env = present(toolResults(present(llm.requests[3]).body).at(-1));
  expect(env).toContain('PATH=');
  expect(env).not.toContain(KEY); expect(env).not.toContain('leak-check'); expect(env).not.toMatch(/_API_KEY=/);
  expect(llm.requests.length).toBe(6);
  for (const r of llm.requests) {
    expect(r.url).toBe('/v1/chat/completions');
    expect(r.headers.authorization).toBe(`Bearer ${KEY}`);
    expect(r.headers['x-yuan-token']).toBeUndefined();
  }
  expect(existsSync(join(present(box.tmp), 'llm.sock'))).toBe(false);
}, 90000);

// 直接起适配器：取消和续跑只看子 agent 自己的行为，权限由测试回答。
function direct() {
  const d = realpathSync(mkdtempSync(join(tmpdir(), 'yuan-sa-'))); cleanups.push(() => rmSync(d, { recursive: true, force: true }));
  const repo = join(d, 'repo'); mkdirSync(repo); git(repo, ['init']); git(repo, ['-c', 'user.name=F', '-c', 'user.email=f@localhost', 'commit', '--allow-empty', '-m', 'base']);
  const w = ensureWorktree(d, 'tkt-subagent', 'sub', repo);
  const tmp = join(d, 'tmp'); mkdirSync(tmp, { mode: 0o700 });
  const sandbox = resolveSandbox({ repo, home: homedir(), dataDir: join(d, 'data'), worktree: w.cwd, tmp, branch: w.branch });
  const input = (extra: Partial<WorkerStart> & { onEvent?: WorkerStart['onEvent']; onSession?: WorkerStart['onSession'] }) => ({
    adapter: 'yuan-agent', ...(platform.info.can.sandbox && { sandbox }), env: { TMPDIR: tmp, HOME: tmp }, cwd: w.cwd, executable: 'bundled', prompt: '做个任务',
    onSpawn: () => {}, onSession: () => {}, onEvent: () => {}, onPermission: () => ({ allow: true, reason: 'test' }), ...extra,
  }) as WorkerStart;
  return { d, tmp, input };
}

// pgrep 没找到时退出码 1。
const sleeping = () => commandLines().some((line) => /sleep(\.exe)?"? 47\.3/.test(line));
it('取消：正在跑的命令被杀、回 cancelled、子进程退出', async () => {
  const { d, input } = direct();
  const { apiModel } = await fakeModel([tool('Bash', { command: 'sleep 47.3' }), { text: '不该走到这' }]);
  const adapter = new AcpAdapter({ env: { PATH: process.env.PATH, HOME: d }, dataDir: d, apiModel, startupTimeoutMs: 30000 });
  let running = false;
  const h = await adapter.start(input({ onEvent: (kind) => { if (kind === 'tool_call') running = true; } }));
  await waitFor(() => running && sleeping(), 30000);
  await h.cancel();
  expect((await h.result).stopReason).toBe('cancelled');
  expect(() => process.kill(h.pid, 0)).toThrow();
  await waitFor(() => !sleeping(), 5000);
}, 60000);

it('续跑：同一会话第二回合，模型收到的上下文里有第一回合', async () => {
  const { d, input } = direct();
  const { llm, apiModel } = await fakeModel([{ text: '第一回合的答复' }, { text: '第二回合的答复' }]);
  const adapter = new AcpAdapter({ env: { PATH: process.env.PATH, HOME: d }, dataDir: d, apiModel, startupTimeoutMs: 30000 });
  let session = '';
  const first = await adapter.start(input({ prompt: '先做第一步', onSession: (id) => { session = id; } }));
  expect(await first.result).toMatchObject({ stopReason: 'end_turn', lastMessage: '第一回合的答复' });
  const second = await adapter.start(input({ prompt: '接着做', externalId: session }));
  expect(await second.result).toMatchObject({ stopReason: 'end_turn', lastMessage: '第二回合的答复' });
  const body = present(llm.requests[1]).body;
  expect(body).toContain('先做第一步'); expect(body).toContain('第一回合的答复'); expect(body).toContain('接着做');
}, 60000);

it('开放档（不带 sandbox）：命令走 /bin/sh，不写 srt 配置，也不限写目录；握手模式 bypassPermissions', async () => {
  const { d, tmp, input } = direct();
  const outside = join(tmpdir(), `yuan-agent-open-${process.pid}.txt`); cleanups.push(() => rmSync(outside, { force: true }));
  const { apiModel } = await fakeModel([tool('Bash', { command: `echo open > '${slashed(outside)}'` }), { text: '写好了' }]);
  const adapter = new AcpAdapter({ env: { PATH: process.env.PATH, HOME: d }, dataDir: d, apiModel, startupTimeoutMs: 30000 });
  const events: [string, unknown][] = [];
  const h = await adapter.start({ ...input({ onEvent: (kind, payload) => { events.push([kind, payload]); } }), sandbox: undefined } as WorkerStart);
  expect(await h.result).toMatchObject({ stopReason: 'end_turn' });
  expect(readFileSync(outside, 'utf8')).toBe('open\n');
  expect(existsSync(join(d, 'sandbox'))).toBe(false);
  expect(events.find(([k]) => k === 'init_verified')?.[1]).toMatchObject({ agent: 'yuan-agent', sandbox: false });
  void tmp;
}, 60000);

it('没有可用的模型：不起进程，直接拒', async () => {
  const { d, input } = direct();
  const adapter = new AcpAdapter({ env: { PATH: process.env.PATH, HOME: d }, dataDir: d, apiModel: async () => null });
  const spawned = vi.fn();
  await expect(adapter.start(input({ onSpawn: spawned }))).rejects.toThrow('没有可用的模型');
  expect(spawned).not.toHaveBeenCalled();
});

it('只有 API key 的主人：Claude Code 没装、Codex 没登录时元挑子 agent；一家都没连就报错', () => {
  const d = mkdtempSync(join(tmpdir(), 'yuan-sa-pick-')); cleanups.push(() => rmSync(d, { recursive: true, force: true }));
  initDataDir(d);
  const workers = testWorkers({ 'claude-code': { adapter: 'claude-agent-acp', executable: join(d, 'no-claude') }, codex: { adapter: 'codex-acp', executable: 'bundled' }, 'api-a': { adapter: 'yuan-agent', executable: 'bundled', model: 'api-a' } });
  const ledger = new Ledger(d); cleanups.push(() => ledger.close());
  const model = { id: 'api-a', label: 'fake', spec: { provider: 'api-a', api: 'openai-completions' as const, baseUrl: 'http://127.0.0.1:9/v1', model: 'm' } };
  const now = new Date();
  expect(pickWorker({ ledger, env: { HOME: d, PATH: '' }, apiModels: () => [model] }, workers, now)).toEqual({ worker: 'api-a' });
  expect(() => pickWorker({ ledger, env: { HOME: d, PATH: '' }, apiModels: () => [] }, testWorkers({}), now)).toThrow('模型页没有开着的提供方');
});

it('做完的单让它接着做：票结束时本票临时目录已清，子 agent 仍接得上原来的会话', async () => {
  const { llm, apiModel } = await fakeModel([{ text: '第一轮做完了' }, { text: '第二轮也做完了' }]);
  const f = fixture('normal', (input: WorkerStart) => new AcpAdapter({ env: { PATH: process.env.PATH, HOME: f.d }, dataDir: f.d, apiModel, startupTimeoutMs: 30000 }).start(input));
  f.workers.workers.subagent = { adapter: 'yuan-agent', executable: 'bundled', model: null } as never;
  const taskDir = join(f.d, 'tasks/续聊'); mkdirSync(taskDir, { recursive: true });
  const t = f.tickets.dispatch('dispatch:reopen', { title: '续聊', goal: '先做第一步', taskDir, worker: 'subagent', threadId: 'thr-main', nodeId: 'mac' });
  cleanups.push(() => rmSync(ticketTmpPath(t.id), { recursive: true, force: true }));
  const pending = (kind: string) => f.effects().find(x => x.kind === kind && x.status === 'pending' && (JSON.parse(x.payload) as { ticketId?: string }).ticketId === t.id);
  const run = async (kind: string) => { const e = present(pending(kind)); await f.runner.execute(e); f.ledger.db.prepare("UPDATE effects SET status='done' WHERE id=?").run(e.id); };
  const ended = () => waitFor(() => f.tickets.get(t.id)?.status === 'ended', 30000);
  await run('start_assignment'); await ended();
  expect(f.tickets.get(t.id)?.outcome).toBe('done');
  f.tickets.releaseTmp(t.id);
  expect(existsSync(ticketTmpPath(t.id))).toBe(false);

  requestSteer(f.ledger, { ticketId: t.id, text: '别开新的，接着做第二步', source: 'router', op: 'reopen:1', reopen: true });
  await run('send_steer');
  while (f.tickets.get(t.id)?.status !== 'ended') { if (pending('resume')) await run('resume'); else await delay(20); }
  expect(assignmentsOf(f, t.id).map(a => [a.status, a.error])).toEqual([['completed', null], ['completed', null]]);
  const body = present(llm.requests[1]).body;
  expect(body).toContain('第一轮做完了'); expect(body).toContain('别开新的，接着做第二步');
}, 90000);

const usageOf = (total: number) => ({ prompt_tokens: total - 10, completion_tokens: 10, total_tokens: total });
const messagesOf = (body: string) => (JSON.parse(body) as { messages: { role: string; content: unknown }[] }).messages;

// 每份约 45 KB（ASCII 约 11k token），两份才超过保留窗口。用真实 Read 工具，
// 不依赖 macOS/Linux 的 seq、xargs 或 shell 输出截断行为。
function longResults(cwd: string) {
  for (const [path, marker] of [['old.txt', '老结果'], ['new.txt', '新结果']] as const) {
    writeFileSync(join(cwd, path), marker + '\n' + ('x'.repeat(99) + '\n').repeat(450));
  }
  return [tool('Read', { path: 'old.txt' }), tool('Read', { path: 'new.txt' })] as const;
}

it('长活：历史快满时折成摘要接着做，交代的话原样还在，折过以后不会每次都再折', async () => {
  const { d, input } = direct();
  const [old, recent] = longResults(input({}).cwd);
  const { llm, apiModel } = await fakeModel([
    old, { ...recent, usage: usageOf(110_000) },
    { text: '摘要：第一步做完了，还差第二步' },
    { ...tool('Bash', { command: 'echo 再做一步' }), usage: usageOf(30_000) },
    { text: '都做完了', usage: usageOf(31_000) },
  ]);
  const adapter = new AcpAdapter({ env: { PATH: process.env.PATH, HOME: d }, dataDir: d, apiModel, startupTimeoutMs: 30000 });
  let used = 0;
  const h = await adapter.start(input({ prompt: '交代的原话：做两步', onEvent: (kind) => { if (kind === 'usage') used++; } }));
  expect(await h.result).toMatchObject({ stopReason: 'end_turn', lastMessage: '都做完了' });
  expect(llm.requests.length).toBe(5);
  const after = JSON.stringify(messagesOf(present(llm.requests[3]).body));
  expect(after).toContain('交代的原话：做两步');
  expect(after).toContain('摘要：第一步做完了，还差第二步');
  expect(after).not.toContain('老结果');
  expect(after).toContain('新结果');
  // 摘要那次的花费也要记账。
  expect(used).toBe(5);
}, 60000);

it('服务商说超长：折一次接着做，不当成做不下去', async () => {
  const { d, input } = direct();
  const tooLong = 'data: {"error":{"message":"This model\'s maximum context length is 32000 tokens. However, your messages resulted in 40000 tokens."}}\n\n';
  const { llm, apiModel } = await fakeModel([
    ...longResults(input({}).cwd),
    { rawSSE: tooLong }, { text: '摘要：第一步做完了' }, { text: '接上了' },
  ]);
  const adapter = new AcpAdapter({ env: { PATH: process.env.PATH, HOME: d }, dataDir: d, apiModel, startupTimeoutMs: 30000 });
  const h = await adapter.start(input({ prompt: '做两步' }));
  expect(await h.result).toMatchObject({ stopReason: 'end_turn', lastMessage: '接上了' });
  expect(JSON.stringify(messagesOf(present(llm.requests.at(-1)).body))).toContain('摘要：第一步做完了');
}, 60000);

it('说到一半撞上输出上限：接着说，交回的是完整的一段', async () => {
  const { d, input } = direct();
  const { apiModel } = await fakeModel([{ text: '前半段，', finishReason: 'length' }, { text: '后半段。' }]);
  const adapter = new AcpAdapter({ env: { PATH: process.env.PATH, HOME: d }, dataDir: d, apiModel, startupTimeoutMs: 30000 });
  const h = await adapter.start(input({}));
  expect(await h.result).toMatchObject({ stopReason: 'end_turn', lastMessage: '前半段，后半段。' });
}, 60000);

it('仓库里有 AGENTS.md 就先读它，没有就不提', async () => {
  const { d, input } = direct();
  const { llm, apiModel } = await fakeModel([{ text: '好' }, { text: '好' }]);
  const adapter = new AcpAdapter({ env: { PATH: process.env.PATH, HOME: d }, dataDir: d, apiModel, startupTimeoutMs: 30000 });
  await (await adapter.start(input({}))).result;
  writeFileSync(join(input({}).cwd, 'AGENTS.md'), '规矩');
  await (await adapter.start(input({}))).result;
  const [without, withRules] = llm.requests.map(r => JSON.stringify(messagesOf(r.body)[0]));
  expect(without).not.toContain('AGENTS.md');
  expect(withRules).toContain('动手前先读 AGENTS.md');
}, 60000);

it('窗口从模型目录查：认服务地址，查不到的按 128k', () => {
  const spec = { provider: 'x', api: 'openai-completions' as const, baseUrl: 'https://api.deepseek.com', model: 'deepseek-flash' };
  expect(windowOf(spec)).toBe(1_000_000);
  expect(windowOf({ ...spec, model: '没有这个' })).toBe(128_000);
});

it('通义欠费（400 Arrearage）：停在额度上，当余额不足', async () => {
  const { d, input } = direct();
  const { apiModel } = await fakeModel([{ status: 400, code: 'Arrearage', error: 'Access denied, please make sure your account is in good standing.' }]);
  const adapter = new AcpAdapter({ env: { PATH: process.env.PATH, HOME: d }, dataDir: d, apiModel, startupTimeoutMs: 30000 });
  await expect((await adapter.start(input({}))).result).rejects.toMatchObject({ quota: { raw: 'Arrearage Access denied, please make sure your account is in good standing.', reset_text: null, message: '模型账户余额不足，充值后可以继续' } });
});

it('模型账户余额不足（402）：停在额度上，不当断线重连', async () => {
  const { d, input } = direct();
  const { apiModel } = await fakeModel([{ status: 402, error: 'Insufficient Balance' }]);
  const adapter = new AcpAdapter({ env: { PATH: process.env.PATH, HOME: d }, dataDir: d, apiModel, startupTimeoutMs: 30000 });
  await expect((await adapter.start(input({}))).result).rejects.toMatchObject({ quota: { raw: '402 Insufficient Balance', message: '模型账户余额不足，充值后可以继续' } });
});
