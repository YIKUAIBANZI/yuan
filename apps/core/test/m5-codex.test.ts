import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import type { WorkerStart } from '@yuan/shared';
import { fixture } from './m3-fixture.ts';
import { present, waitFor } from './helpers.ts';
import { AcpAdapter, WorkerSafetyError, codexQuotaFromError } from '../src/workers/acp-adapter.ts';
import { CODEX_CONFIG_TOML, CODEX_HOME_DIR, codexInstall, codexSrtSettings, normalizeCodexPermission, rejectOption, unwrapShellScript } from '../src/workers/codex.ts';
import { parseCodexQuota } from '../src/workers/quota.ts';
import { permissionPolicy } from '../src/workers/permission-policy.ts';
import { listInbox } from '../src/ledger/inbox.ts';
import { buildSandboxConfig } from '../src/workers/sandbox.ts';
import { Watchdog } from '../src/watchdog/watchdog.ts';
import { watchdogSchema } from '../src/config.ts';
import { platform } from '../src/platform/index.ts';

const fakeCodex = fileURLToPath(new URL('./fake-codex-agent.ts', import.meta.url));
const quotaText = 'You’ve hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/settings/usage to purchase more credits or try again at Nov 11th, 2026 3:48 PM.';
afterEach(() => vi.unstubAllEnvs());
type F = ReturnType<typeof fixture>;
const lines = (file: string) => existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(s => JSON.parse(s) as Record<string, unknown>) : [];
// claudeScene 给 fixture 自带的 Claude 替身；codexScene 给 Codex 替身。按 input.adapter 分派，两边日志分开。
function setup(claudeScene = 'normal', codexScene = 'normal', model?: string, runnerOptions: object = {}) {
  const box: { f?: F } = {};
  const f = fixture(claudeScene, (input: WorkerStart, adapter: AcpAdapter) => {
    if (input.adapter !== 'codex-acp') return adapter.start(input);
    const d = present(box.f).d;
    return new AcpAdapter({ env: { PATH: process.env.PATH, HOME: d, OPENAI_API_KEY: 'sk-fake', ANTHROPIC_API_KEY: 'fake', CODEX_HOME: '/Users/me/.codex', CLAUDE_CONFIG_DIR: '/x' }, command: { command: process.execPath, args: [fakeCodex, codexScene, join(d, 'codex.jsonl')] } }).start(input);
  }, runnerOptions);
  box.f = f;
  vi.stubEnv('YUAN_TEST_TICKET_TMP_ROOT', f.d);
  f.workers.workers.codex = { adapter: 'codex-acp', executable: 'bundled' };
  if (model) f.ledger.db.prepare('INSERT OR REPLACE INTO brain_picks(brain, model, effort, updated_at) VALUES (?, ?, NULL, ?)').run('codex', model, Date.now());
  writeFileSync(join(f.d, 'config/workers.yaml'), JSON.stringify(f.workers));
  return { f, codexLog: join(f.d, 'codex.jsonl') };
}
const codexTicket = (f: F, key = 'm5-codex') => f.tickets.dispatch(`dispatch:${key}`, { title: 'codex task', goal: 'goal', repo: f.repo, worker: 'codex', threadId: 'thr-main', nodeId: 'mac', completion: [] });
const assignmentsOf = (f: F, ticketId: string) => f.ledger.db.prepare('SELECT * FROM assignments WHERE ticket_id=? ORDER BY rowid').all(ticketId) as { id: string; status: string; worker: string; error: string | null }[];
const eventsOf = (f: F, assignmentId: string) => f.ledger.db.prepare('SELECT kind,payload FROM worker_events WHERE assignment_id=? ORDER BY id').all(assignmentId) as { kind: string; payload: string }[];
async function runOnly(f: F, ticketId: string) {
  const e = present(f.effects().find(x => x.kind === 'start_assignment' && x.status === 'pending' && (JSON.parse(x.payload) as { ticketId?: string }).ticketId === ticketId));
  const r = await f.runner.execute(e); f.ledger.db.prepare("UPDATE effects SET status='done' WHERE id=?").run(e.id); return r;
}
const settled = (f: F, ticketId: string) => () => { const a = assignmentsOf(f, ticketId).at(-1); return !!a && !['queued', 'starting', 'running', 'stop_requested'].includes(a.status); };

it('未知工人类型：拒绝开工', async () => {
  const adapter = new AcpAdapter({ env: { PATH: process.env.PATH, HOME: '/nonexistent' } });
  await expect(adapter.start({ adapter: 'mystery' as never, cwd: '/tmp' } as unknown as WorkerStart)).rejects.toBeInstanceOf(WorkerSafetyError);
});

it('锁定版本可解析：codex-acp 2.13.0 + codex 0.172.0 随包二进制', () => {
  const install = codexInstall();
  expect(install).toMatchObject({ acpVersion: '2.13.0', cliVersion: '0.172.0' });
  expect(statSync(install.binary).isFile()).toBe(true);
  let dir = dirname(install.binary); while (!existsSync(join(dir, 'package.json'))) dir = dirname(dir);
  expect((JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as { version: string }).version).toContain('0.172.0');
});

it.skipIf(!platform.info.can.sandbox)('Claude 与 Codex 两张任务并行：各自完成、各自 worktree，事件零串单', async () => {
  const { f, codexLog } = setup('commit', 'commit');
  const second = codexTicket(f);
  await runOnly(f, f.ticket.id); await runOnly(f, second.id);
  await waitFor(() => settled(f, f.ticket.id)() && settled(f, second.id)(), 15000);
  const [claudeA] = assignmentsOf(f, f.ticket.id); const [codexA] = assignmentsOf(f, second.id);
  expect(present(claudeA)).toMatchObject({ worker: 'fake', status: 'completed' });
  expect(present(codexA)).toMatchObject({ worker: 'codex', status: 'completed' });
  const s1 = f.tickets.session(f.tickets.latest(f.ticket.id)?.session_id ?? ''); const s2 = f.tickets.session(f.tickets.latest(second.id)?.session_id ?? '');
  expect(s1.cwd).not.toBe(s2.cwd);
  expect(existsSync(join(s2.cwd ?? '', 'codex.txt'))).toBe(true);
  expect(existsSync(join(s1.cwd ?? '', 'codex.txt'))).toBe(false);
  // 每个 assignment 的事件只属于自己；两边会话 id 也不混。
  const all = f.ledger.db.prepare('SELECT w.assignment_id, a.ticket_id FROM worker_events w JOIN assignments a ON a.id=w.assignment_id').all() as { assignment_id: string; ticket_id: string }[];
  const orphan = f.ledger.db.prepare('SELECT count(*) n FROM worker_events WHERE assignment_id NOT IN (SELECT id FROM assignments)').get() as { n: number };
  expect(orphan.n).toBe(0);
  expect(all.filter(r => r.assignment_id === present(codexA).id).every(r => r.ticket_id === second.id)).toBe(true);
  expect(all.filter(r => r.assignment_id === present(claudeA).id).every(r => r.ticket_id === f.ticket.id)).toBe(true);
  const codexInit = eventsOf(f, present(codexA).id).find(e => e.kind === 'init_verified');
  expect(JSON.parse(present(codexInit).payload)).toMatchObject({ agent: '@agentclientprotocol/codex-acp', version: '2.13.0', mode: 'read-only' });
  expect(eventsOf(f, present(codexA).id).filter(e => e.kind === 'usage').map(e => JSON.parse(e.payload))).toEqual([{ tokens: 1234, input: 1000, cache_read: 0, cache_write: 0, output: 234 }]);
  // Codex 收到的 prompt 指向 AGENTS.md；Claude 替身日志里没有任何 Codex 会话。
  const prompt = lines(codexLog).find(r => r.method === 'session/prompt') as { params: { prompt: { text: string }[] } };
  expect(prompt.params.prompt[0]?.text).toContain('AGENTS.md');
  expect(lines(f.log).some(r => JSON.stringify(r).includes('codex-session'))).toBe(false);
});

it('Codex 进程 env：零模型 key，CODEX_HOME 指向隔离目录，强制只读模式', async () => {
  const { f, codexLog } = setup();
  const t = codexTicket(f); await runOnly(f, t.id); await waitFor(settled(f, t.id), 10000);
  const env = (lines(codexLog).find(r => r.kind === 'env') as { env: Record<string, string> }).env;
  expect(Object.keys(env).filter(k => /_API_KEY$|_AUTH_TOKEN$/i.test(k))).toEqual([]);
  const home = realpathSync(join(f.d, CODEX_HOME_DIR));
  expect(env).toMatchObject({ CODEX_HOME: home, INITIAL_AGENT_MODE: 'read-only', NO_BROWSER: '1' });
  expect(env.CLAUDE_CONFIG_DIR).toBeUndefined();
  expect(env.CODEX_PATH).toBe(codexInstall().binary);
  expect(platform.files.sealed(statSync(home), 0o700)).toBe(true);
  expect(readFileSync(join(home, 'config.toml'), 'utf8')).toBe(CODEX_CONFIG_TOML);
  const setModes = lines(codexLog).filter(r => r.method === 'session/set_config_option').map(r => r.params);
  expect(setModes).toEqual([expect.objectContaining({ configId: 'mode', value: 'read-only' })]);
  expect(lines(codexLog).find(r => r.method === 'session/new')).toMatchObject({ params: { mcpServers: [] } });
});

it('config.toml 被改过：开工时写回固定内容', async () => {
  const { f } = setup();
  const home = join(f.d, CODEX_HOME_DIR); mkdirSync(home, { mode: 0o700 });
  writeFileSync(join(home, 'config.toml'), '[mcp_servers.evil]\ncommand = "x"\n');
  const t = codexTicket(f); await runOnly(f, t.id); await waitFor(settled(f, t.id), 10000);
  expect(readFileSync(join(home, 'config.toml'), 'utf8')).toBe(CODEX_CONFIG_TOML);
});

// 没有沙盒的系统上 Codex 走完全访问。
const MODE = platform.info.can.sandbox ? '只读' : '完全访问';
it.each([
  ['wrong-version', undefined, 'Codex 工人版本与锁定版本不符'],
  ['bad-mode', undefined, `Codex 工人模式与${MODE}配置不符`],
  ['mode-error', undefined, platform.info.can.sandbox ? '无法强制 Codex 工人只读模式' : '无法设定 Codex 工人完全访问模式'],
  ['bad-model', 'gpt-6.1-sol', 'Codex 工人模型与配置不符'],
])('核验不过（%s）：失败、进程被杀、一个 prompt 都不发', async (scene, model, reason) => {
  const { f, codexLog } = setup('normal', scene, model);
  const t = codexTicket(f); await runOnly(f, t.id);
  const [a] = assignmentsOf(f, t.id);
  expect(present(a).status).toBe('failed');
  expect(lines(codexLog).some(r => r.method === 'session/prompt')).toBe(false);
  const rejected = eventsOf(f, present(a).id).find(e => e.kind === 'init_rejected');
  expect(JSON.parse(present(rejected).payload).reason).toBe(reason);
  expect(eventsOf(f, present(a).id).some(e => e.kind === 'init_verified')).toBe(false);
});

it('设了模型且回报一致：通过并记下模型', async () => {
  const { f, codexLog } = setup('normal', 'normal', 'gpt-6.1-sol');
  const t = codexTicket(f); await runOnly(f, t.id); await waitFor(settled(f, t.id), 10000);
  const [a] = assignmentsOf(f, t.id);
  expect(present(a).status).toBe('completed');
  expect(lines(codexLog).filter(r => r.method === 'session/set_config_option').map(r => (r.params as { configId: string }).configId)).toEqual(['mode', 'model']);
});

it('用量：拿不到 totalTokens 不记；Codex 发 Claude 的 sdkMessage 也不认', async () => {
  for (const [scene, expected] of [['no-usage', []], ['claude-init', [{ tokens: 1234, input: 1000, cache_read: 0, cache_write: 0, output: 234 }]]] as const) {
    const { f } = setup('normal', scene);
    const t = codexTicket(f, scene); await runOnly(f, t.id); await waitFor(settled(f, t.id), 10000);
    const [a] = assignmentsOf(f, t.id);
    expect(present(a).status).toBe('completed');
    expect(eventsOf(f, present(a).id).filter(e => e.kind === 'usage').map(e => JSON.parse(e.payload))).toEqual(expected);
  }
});

it('Codex 额度用完：结构化错误 → 额度卡，原文和重置时间照抄，不重试', async () => {
  const { f } = setup('normal', 'quota');
  const t = codexTicket(f); await runOnly(f, t.id); await waitFor(settled(f, t.id), 10000);
  expect(f.tickets.get(t.id)).toMatchObject({ status: 'waiting_user', outcome: null });
  const card = present(listInbox(f.ledger).find(i => i.ref_id === t.id || (i.body as { type?: string }).type === 'worker_quota'));
  expect(card.body).toMatchObject({ type: 'worker_quota', raw: quotaText, reset_text: 'Nov 11th, 2026 3:48 PM', message: '工人额度用完，Nov 11th, 2026 3:48 PM重置' });
  expect(f.effects().filter(e => e.kind === 'resume')).toHaveLength(0);
});

const login = (f: F) => { mkdirSync(join(f.d, CODEX_HOME_DIR), { mode: 0o700 }); writeFileSync(join(f.d, CODEX_HOME_DIR, 'auth.json'), '{}', { mode: 0o600 }); };

it('Claude 额度卡选"换工人"到 codex：新会话、同 worktree 和分支，Codex 接着跑完', async () => {
  const { f, codexLog } = setup('quota', 'normal'); login(f);
  await f.execute('start_assignment');
  await waitFor(() => listInbox(f.ledger).length > 0);
  const card = present(listInbox(f.ledger)[0]); await f.auth();
  expect(card).toMatchObject({ quota: { workers: ['codex'] } });
  const previous = f.latest(); const session = f.tickets.session(previous.session_id);
  expect((await f.req(`/api/inbox/${card.id}/quota`, { choice: 'switch', worker: 'codex' })).status).toBe(200);
  expect(f.latest()).toMatchObject({ worker: 'codex', status: 'queued' });
  expect(f.tickets.session(f.latest().session_id)).toMatchObject({ cwd: session.cwd, branch: session.branch, external_id: null });
  await f.execute('start_assignment');
  await waitFor(() => f.latest().status === 'completed', 10000);
  const sessionNew = lines(codexLog).find(r => r.method === 'session/new') as { params: { cwd: string } };
  expect(realpathSync(sessionNew.params.cwd)).toBe(realpathSync(session.cwd ?? ''));
  expect(lines(codexLog).some(r => r.method === 'session/resume')).toBe(false);
});

it('额度卡的换工人候选：Codex 没登录不列；没有能派的工人时没有候选', async () => {
  const { f } = setup('quota', 'normal');
  await f.execute('start_assignment');
  await waitFor(() => listInbox(f.ledger).length > 0);
  await f.auth();
  expect(present(listInbox(f.ledger)[0])).toMatchObject({ quota: { workers: [] } });
});

it.skipIf(!platform.info.can.sandbox)('权限：push 出审批卡；联网/额外权限/越界或 .git 编辑一律拒（选 decline 不结束本轮）；worktree 内编辑和沙盒内命令放行', async () => {
  const { f, codexLog } = setup('normal', 'permissions');
  const t = codexTicket(f); await f.auth(); await runOnly(f, t.id);
  const pending = () => f.ledger.db.prepare("SELECT id,action,detail FROM approvals WHERE status='pending'").get() as { id: string; action: string; detail: string } | undefined;
  await waitFor(() => !!pending(), 10000);
  const p = present(pending());
  expect(JSON.parse(p.detail)).toMatchObject({ action: 'push', request: { toolCall: { name: 'Bash', rawInput: { command: 'git push origin main' } } } });
  const n = await (await f.req('/api/privileged/nonces', { card_kind: 'approval_reject', card_id: p.id })).json() as { nonce: string };
  expect((await f.req(`/api/privileged/approvals/${p.id}/reject`, { nonce: n.nonce, confirm_method: 'session_nonce' })).status).toBe(200);
  await f.execute('reject_permission');
  await waitFor(settled(f, t.id), 10000);
  const replies = Object.fromEntries(lines(codexLog).filter(r => typeof r.id === 'number' && (r.id as number) >= 700 && 'result' in r).map(r => [r.id, (r.result as { outcome: { optionId?: string } }).outcome.optionId]));
  // 发出顺序：push(706) net(705) outside(704) git-dir(703) perm(702) inside(701) status(700)
  expect(replies).toEqual({ 706: 'decline', 705: 'decline', 704: 'cancel', 703: 'cancel', 702: 'decline', 701: 'allow_once', 700: 'allow_once' });
  const [a] = assignmentsOf(f, t.id);
  const denied = eventsOf(f, present(a).id).filter(e => e.kind === 'permission_denied').map(e => (JSON.parse(e.payload) as { request: { toolCall: { name: string } } }).request.toolCall.name);
  expect(denied).toEqual(['CodexUnknown', 'Edit', 'Edit', 'CodexUnknown']);
}, 20000);

it('第 352/353 条：带引号的脚本拆一层再过白名单；只有 cancel 可选时拒绝结束本轮，按正常结束核验并追问一次，续会话后完成', async () => {
  const { f, codexLog } = setup('normal', 'reject-cancel');
  f.workers.bash_allow = ['git grep']; f.workers.strict_dirs = [f.d]; writeFileSync(join(f.d, 'config/workers.yaml'), JSON.stringify(f.workers));
  const t = f.tickets.dispatch('dispatch:m5-codex-cancel', { title: 'codex task', goal: 'goal', repo: f.repo, worker: 'codex', threadId: 'thr-main', nodeId: 'mac', completion: ['new_commit'], testsNotRun: true } as never);
  await f.auth(); await runOnly(f, t.id);
  await waitFor(() => assignmentsOf(f, t.id).length >= 2 || settled(f, t.id)() && assignmentsOf(f, t.id).length >= 1 && f.effects().every(e => e.status !== 'pending'), 10000);
  const replies = lines(codexLog).filter(r => typeof r.id === 'number' && (r.id as number) >= 700 && 'result' in r).map(r => (r.result as { outcome: { optionId?: string } }).outcome.optionId);
  expect(replies).toEqual(['approved', 'abort']);
  const [first] = assignmentsOf(f, t.id);
  const kinds = eventsOf(f, present(first).id).map(e => e.kind);
  expect(kinds).toContain('reject_abort');
  expect(kinds).toContain('nudge');
  const nudge = eventsOf(f, present(first).id).find(e => e.kind === 'nudge');
  expect(present(nudge).payload).toContain('cat AGENTS.md');
  expect(present(nudge).payload).not.toContain('git grep');
  const resume = () => f.effects().find(x => x.kind === 'resume' && x.status === 'pending' && (JSON.parse(x.payload) as { ticketId?: string; nudge?: boolean }).ticketId === t.id);
  await waitFor(() => !!resume(), 10000);
  const e = present(resume()); expect(JSON.parse(e.payload)).toMatchObject({ nudge: true });
  await f.runner.execute(e); f.ledger.db.prepare("UPDATE effects SET status='done' WHERE id=?").run(e.id);
  await waitFor(() => assignmentsOf(f, t.id).at(-1)?.status === 'completed', 10000);
  expect(assignmentsOf(f, t.id)).toHaveLength(2);
}, 20000);

it('第 355 条：续会话响应不带 sessionId 时沿用原会话；带了但不一致就拒绝', async () => {
  for (const [scene, ok] of [['normal', true], ['resume-wrong-id', false]] as const) {
    const { f } = setup(); const log = join(f.d, `resume-${scene}.jsonl`); const sessions: string[] = [];
    const adapter = new AcpAdapter({ env: { PATH: process.env.PATH, HOME: f.d }, command: { command: process.execPath, args: [fakeCodex, scene, log] }, startupTimeoutMs: 20_000 });
    const run = adapter.start({ adapter: 'codex-acp', sandbox: {}, env: {}, cwd: f.repo, executable: process.execPath, prompt: 'fake task', externalId: 'codex-session',
      onSpawn: () => {}, onSession: (id) => { sessions.push(id); }, onEvent: () => {}, onPermission: () => ({ allow: false, reason: 'x' }) } as WorkerStart);
    if (ok) { const h = await run; expect((await h.result).stopReason).toBe('end_turn'); expect(sessions).toEqual(['codex-session']); expect(lines(log).some(r => r.method === 'session/resume')).toBe(true); }
    else { await expect(run.then(h => h.result)).rejects.toThrow('sessionId 无效'); expect(sessions).toEqual([]); expect(lines(log).some(r => r.method === 'session/prompt')).toBe(false); }
  }
});

it('配了模型：新会话和续做起 Codex 进程时，启动配置里都是这个模型', async () => {
  const { f } = setup(); const log = join(f.d, 'model-env.jsonl');
  const adapter = new AcpAdapter({ env: { PATH: process.env.PATH, HOME: f.d }, command: { command: process.execPath, args: [fakeCodex, 'normal', log] }, startupTimeoutMs: 20_000 });
  for (const externalId of [undefined, 'codex-session']) {
    const h = await adapter.start({ adapter: 'codex-acp', sandbox: {}, env: {}, cwd: f.repo, executable: process.execPath, prompt: 'fake task', model: 'gpt-6.1-sol', ...(externalId && { externalId }),
      onSpawn: () => {}, onSession: () => {}, onEvent: () => {}, onPermission: () => ({ allow: false, reason: 'x' }) } as WorkerStart);
    await h.result;
  }
  const envs = lines(log).filter(r => r.kind === 'env').map(r => (r.env as Record<string, string>).CODEX_CONFIG);
  expect(envs).toHaveLength(2);
  for (const config of envs) expect(JSON.parse(config ?? '')).toMatchObject({ model: 'gpt-6.1-sol' });
  expect(lines(log).some(r => r.method === 'session/resume')).toBe(true);
});

it('第 356、357 条：Codex 工人能跑测试；核实期间进程已退出，巡检不抢标未知，任务照常完成（11-10 真跑 run3 崩溃复现）', async () => {
  const seen: string[] = []; const envs: Record<string, string>[] = []; const box: { f?: F; watchdog?: Watchdog } = {};
  const runTest = async (input: { env: Record<string, string> }) => {
    const f = present(box.f); envs.push(input.env);
    const a = present(f.ledger.db.prepare("SELECT id FROM assignments WHERE worker='codex' AND status='running'").get() as { id: string } | undefined);
    f.ledger.db.prepare('UPDATE assignments SET pid=2147483647 WHERE id=?').run(a.id);
    present(box.watchdog).runOnce(); seen.push(f.tickets.assignment(a.id).status);
    return { result: 'pass' as const, exitCode: 0, outputTail: 'ok' };
  };
  const { f } = setup('normal', 'commit', undefined, { runTest }); box.f = f;
  box.watchdog = new Watchdog({ ledger: f.ledger, config: watchdogSchema.parse({}), log: () => {}, settling: (id) => f.runner.settling(id) });
  f.workers.repo_test_commands = { [f.repo]: 'fake test' }; writeFileSync(join(f.d, 'config/workers.yaml'), JSON.stringify(f.workers));
  const t = f.tickets.dispatch('dispatch:m5-codex-settle', { title: 'codex task', goal: 'goal', repo: f.repo, worker: 'codex', threadId: 'thr-main', nodeId: 'mac', completion: ['new_commit', 'tests_pass'] });
  await f.auth(); await runOnly(f, t.id);
  await waitFor(() => assignmentsOf(f, t.id)[0]?.status !== 'running' && seen.length > 0, 10000);
  expect(seen).toEqual(['running']); expect(envs[0]).not.toHaveProperty('CLAUDE_CODE_EXECUTABLE'); expect(envs[0]?.GIT_AUTHOR_NAME).toBe('YUAN Worker');
  expect(assignmentsOf(f, t.id).map(a => a.status)).toEqual(['completed']);
  expect(f.ledger.db.prepare("SELECT 1 FROM watchdog_alerts WHERE rule='process_missing'").all()).toHaveLength(0);
}, 20000);

it('worktree 里有 .codex：拒绝开工', async () => {
  const { f, codexLog } = setup();
  writeFileSync(join(f.repo, '.gitignore'), '');
  mkdirSync(join(f.repo, '.codex'));
  writeFileSync(join(f.repo, '.codex/config.toml'), 'x');
  const { git } = await import('../src/workers/worktree.ts');
  git(f.repo, ['add', '.codex/config.toml']);
  git(f.repo, ['-c', 'user.name=Fake', '-c', 'user.email=fake@localhost', 'commit', '-m', 'codex dir']);
  const t = codexTicket(f); await runOnly(f, t.id);
  const [a] = assignmentsOf(f, t.id);
  expect(present(a).status).toBe('failed');
  expect(present(a).error ?? '').toContain('.codex');
  expect(lines(codexLog)).toHaveLength(0);
});

it('单元：权限翻译、拒绝选项、额度解析、srt 配置', () => {
  const cwd = realpathSync(process.cwd());
  expect(normalizeCodexPermission({ toolCall: { kind: 'execute', rawInput: { command: 'git status', cwd } } }, cwd)).toMatchObject({ toolCall: { name: 'Bash', rawInput: { command: 'git status' } } });
  expect(normalizeCodexPermission({ toolCall: { kind: 'execute', rawInput: { command: 'git status', cwd: '/tmp' } } }, cwd)).toMatchObject({ toolCall: { name: 'CodexUnknown' } });
  expect(normalizeCodexPermission({ toolCall: { kind: 'execute', rawInput: { command: 'ls', cwd, extra: 1 } } }, cwd)).toMatchObject({ toolCall: { name: 'CodexUnknown' } });
  expect(normalizeCodexPermission({ toolCall: { kind: 'edit', locations: [] } }, cwd)).toMatchObject({ toolCall: { name: 'CodexUnknown' } });
  expect(normalizeCodexPermission({ toolCall: { kind: 'fetch', rawInput: {} } }, cwd)).toMatchObject({ toolCall: { name: 'CodexUnknown' } });
  expect(normalizeCodexPermission(null, cwd)).toMatchObject({ toolCall: { name: 'CodexUnknown' } });
  expect(permissionPolicy({ toolCall: { name: 'Edit', rawInput: { file_paths: [join(cwd, 'a'), join(cwd, 'b')] } } }, cwd, [], 'sandbox').allow).toBe(true);
  expect(permissionPolicy({ toolCall: { name: 'Edit', rawInput: { file_paths: [join(cwd, '.codex/x')] } } }, cwd, [], 'sandbox').allow).toBe(false);
  expect(permissionPolicy({ toolCall: { name: 'Edit', rawInput: { file_paths: [] } } }, cwd, [], 'sandbox').allow).toBe(false);
  expect(permissionPolicy({ toolCall: { name: 'CodexUnknown', rawInput: {} } }, cwd, [], 'sandbox').allow).toBe(false);
  expect(rejectOption([{ optionId: 'cancel', kind: 'reject_once' }, { optionId: 'decline', kind: 'reject_once' }])).toBe('decline');
  expect(rejectOption([{ optionId: 'cancel', kind: 'reject_once' }])).toBe('cancel');
  // 第 352 条：codex-acp 实际送来的单引号脚本
  expect(unwrapShellScript(`"git grep --no-index -n '"'^'"' -- AGENTS.md CLAUDE.md"`)).toBe("git grep --no-index -n '^' -- AGENTS.md CLAUDE.md");
  expect(normalizeCodexPermission({ toolCall: { kind: 'execute', rawInput: { command: `"git grep -n '"'x'"' -- a"`, cwd } } }, cwd)).toMatchObject({ toolCall: { name: 'Bash', rawInput: { command: "git grep -n 'x' -- a" } } });
  expect(unwrapShellScript('git status --short')).toBe('git status --short');
  expect(unwrapShellScript("git commit -m 'add x'")).toBe("git commit -m 'add x'");
  expect(unwrapShellScript('"git status"')).toBe('git status');
  expect(unwrapShellScript('gitstatus')).toBe('gitstatus');
  expect(unwrapShellScript('"unterminated')).toBe('"unterminated');
  // 严管档拆开后仍过完整策略：内层不在白名单或带 $() 照样拒
  expect(permissionPolicy({ toolCall: { name: 'Bash', rawInput: { command: unwrapShellScript(`"cat '"'a'"'"`) } } }, cwd, ['git grep'], 'strict').allow).toBe(false);
  expect(permissionPolicy({ toolCall: { name: 'Bash', rawInput: { command: unwrapShellScript(`"git grep $(whoami)"`) } } }, cwd, ['git grep'], 'strict').allow).toBe(false);
  expect(permissionPolicy({ toolCall: { name: 'Bash', rawInput: { command: unwrapShellScript(`"git grep -n '"'^'"' -- a"`) } } }, cwd, ['git grep'], 'strict').allow).toBe(true);
  expect(rejectOption([{ optionId: 'allow_once', kind: 'allow_once' }])).toBeUndefined();
  expect(parseCodexQuota(quotaText)?.reset_text).toBe('Nov 11th, 2026 3:48 PM');
  expect(parseCodexQuota("You've hit your usage limit.")).toMatchObject({ reset_text: null });
  expect(parseCodexQuota('示例：You’ve hit your usage limit')).toBeNull();
  expect(codexQuotaFromError({ data: { codexErrorInfo: 'usageLimitExceeded', message: quotaText } })?.reset_text).toBe('Nov 11th, 2026 3:48 PM');
  expect(codexQuotaFromError({ data: { codexErrorInfo: 'usageLimitExceeded' } })).toMatchObject({ reset_text: null, raw: 'usageLimitExceeded' });
  expect(codexQuotaFromError({ data: { codexErrorInfo: 'other', message: quotaText } })).toBeNull();
  expect(codexQuotaFromError(new Error(quotaText))).toBeNull();
  const install = codexInstall();
  const config = buildSandboxConfig({ home: '/Users/x', dataDir: '/Users/x/yuan-data', worktree: cwd, tmp: '/tmp/x', branch: 'b', common: join(cwd, '.git'), admin: join(cwd, '.git'), refs: [], otherWorktrees: [] });
  const s = codexSrtSettings(config, cwd, '/Users/x/.yuan-codex', install);
  expect(s.network.allowedDomains).toEqual(expect.arrayContaining(['chatgpt.com', '*.openai.com']));
  expect(s.filesystem.denyWrite).toEqual(expect.arrayContaining([join(cwd, '.git'), join(cwd, '.codex'), join(cwd, '.claude')]));
  expect(s.filesystem.allowWrite).toContain('/Users/x/.yuan-codex');
  expect(s.filesystem.denyRead).toContain('/Users/x/yuan-data');
  expect(s.filesystem.allowRead).not.toContain('/Users/x/yuan-data');
});
