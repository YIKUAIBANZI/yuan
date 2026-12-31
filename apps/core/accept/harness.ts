// 验收夹具：每条场景用自己的临时数据目录、假模型、端口 0 的真 core；永不碰 ~/yuan-data 和 7788。
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, rmdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { homedir, tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { dump } from 'js-yaml';
import type { TasksResponse, TaskView } from '@yuan/shared';
import { createCore } from '../src/start.ts';
import { fakeDesktop } from '../src/platform/fake.ts';
import type { ChannelFactory } from '../src/channels/manager.ts';
import { clearApprovalExecutors } from '../src/ledger/approval-executors.ts';
import { loadWorkers } from '../src/workers/registry.ts';
import { buildWorkerEnv } from '../src/workers/env.ts';
import { gitLayout, prepareTicketTmp, removeTicketTmp, resolveSandbox, srtSettings, workerEnvironment } from '../src/workers/sandbox.ts';
import { runSandboxedTest } from '../src/workers/srt.ts';
import { ensureWorktree } from '../src/workers/worktree.ts';
import type { Config } from '../src/config.ts';
import { boardClient, saveConfig, testConfig } from '../test/helpers.ts';
import { startFakeLLM } from '../test/fakes/fake-llm.ts';
import { CLAUDE_TMP, judgeSrt, srtProbes, type Probe } from './sandbox-probes.ts';

export type AcceptCtx = { defer(cleanup: () => unknown): void };
export type Scenario = { id: string; run(ctx: AcceptCtx): Promise<void> };

export function ok(cond: unknown, why: string): asserts cond { if (!cond) throw new Error(why); }
// 失败原因带上步骤名，汇总行一眼看出卡在哪。
export async function step<T>(name: string, fn: () => Promise<T> | T): Promise<T> {
  try { return await fn(); } catch (error) { throw new Error(`${name}：${error instanceof Error ? error.message : String(error)}`, { cause: error }); }
}
export async function until<T>(what: string, check: () => Promise<T | undefined | null | false> | T | undefined | null | false, ms = 30_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await check();
    if (v !== undefined && v !== null && v !== false) return v;
    if (Date.now() > end) throw new Error(`${ms / 1000} 秒内没等到：${what}`);
    await delay(50);
  }
}
export function tempDir(ctx: AcceptCtx, prefix: string, base = tmpdir()): string {
  const dir = realpathSync(mkdtempSync(join(base, prefix)));
  ctx.defer(() => { rmSync(dir, { recursive: true, force: true }); });
  return dir;
}
export const g = (cwd: string, args: string[]) => execFileSync('git', ['-c', 'user.name=Accept', '-c', 'user.email=accept@example.invalid', '-c', 'core.hooksPath=/dev/null', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
export const field = (body: unknown, key: string): unknown => (body && typeof body === 'object' ? (body as Record<string, unknown>)[key] : undefined);
export function ledgerDump(dir: string): string {
  const db = new Database(join(dir, 'ledger.db'), { readonly: true });
  try {
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").pluck().all() as string[];
    return JSON.stringify(tables.map((t) => db.prepare(`SELECT * FROM "${t}"`).all()));
  } finally { db.close(); }
}
export async function pool<T>(items: T[], size: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, async () => { while (next < items.length) await fn(items[next++] as T); }));
}

export async function startYuan(ctx: AcceptCtx, opts: { scene?: string; env?: Record<string, string>; config?: (c: Config) => void; channels?: ChannelFactory[]; prepare?: (dir: string) => void } = {}) {
  const dir = tempDir(ctx, 'accept-v1-');
  const fake = await startFakeLLM(); ctx.defer(() => fake.close());
  const config = testConfig(dir, fake.baseUrl);
  if (opts.config) { opts.config(config); saveConfig(dir, config); }
  const repo = join(dir, 'repo'); mkdirSync(repo);
  g(repo, ['init', '-q', '-b', 'main']); g(repo, ['commit', '-q', '--allow-empty', '-m', 'base']);
  const file = join(dir, 'config/workers.yaml'); const workers = loadWorkers(file);
 
  // 假工人按沙盒档回 init（permissionMode default）；验收场景也都是沙盒档的。
  workers.sandbox = true;
  workers.claude = process.execPath;
  workers.completion.default_code_criteria = [];
  writeFileSync(file, dump(workers));
  opts.prepare?.(dir);
  // 审批执行器是进程级表，上一个 core 注册的闭包还指着它自己的配置。
  clearApprovalExecutors();
  const workerLog = join(dir, 'worker.log');
  const core = await createCore({
    dataDir: dir, env: { HOME: dir, PATH: process.env.PATH ?? '', YUAN_TEST_KEY: 'fake-only', ...opts.env }, port: 0, output: () => undefined,
    orphanTmpRoot: join(dir, 'run/orphan-tmp'),
    // 验收不碰这台 Mac 的开机自启和休眠。
    desktop: fakeDesktop(),
    // 默认不起渠道：真适配器会去钥匙串和真平台。
    channels: opts.channels ?? [],
    workerCommand: { command: process.execPath, args: [fileURLToPath(new URL('../test/fake-acp-agent.ts', import.meta.url)), opts.scene ?? 'normal', workerLog] },
  });
  // 默认工人是模型页排第一的那家；验收的活都给 Claude Code（假 ACP 工人）。
  const order = new Database(join(dir, 'ledger.db'));
  order.prepare('UPDATE brain_order SET position = position + 1').run();
  order.prepare("UPDATE brain_order SET position = 0 WHERE brain = 'claude'").run();
  order.close();
  // 工人 TMPDIR 在 /tmp/yuan-<票号尾 8 位>，不在数据目录里，core 关掉后按账本逐张清。
  ctx.defer(() => {
    const db = new Database(join(dir, 'ledger.db'), { readonly: true });
    const ids = db.prepare('SELECT id FROM tickets').pluck().all() as string[]; db.close();
    for (const id of ids) removeTicketTmp(id);
  });
  ctx.defer(() => core.close());
  const client = await boardClient(dir, core.port);
  const get = async <T>(path: string): Promise<T> => { const r = await client(path); ok(r.ok, `GET ${path} → ${r.status}`); return await r.json() as T; };
  const post = (path: string, body: unknown) => client(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const say = async (text: string) => { const r = await post('/api/messages', { text }); ok(r.status === 202, `发消息 → ${r.status}`); };
  return { dir, repo, port: core.port, fake, workerLog, client, get, post, say };
}
export type Yuan = Awaited<ReturnType<typeof startYuan>>;

async function freePort(): Promise<number> {
  const server = createNetServer(); await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  const port = (server.address() as AddressInfo).port;
  await new Promise<void>((resolve) => { server.close(() => { resolve(); }); });
  return port;
}

// 真进程的 core（bin/yuan.mjs start），给要 SIGKILL 的场景用；同一个数据目录可以起多次。
export async function spawnYuan(ctx: AcceptCtx) {
  const dir = tempDir(ctx, 'accept-v1-proc-');
  const fake = await startFakeLLM(); ctx.defer(() => fake.close());
  const config = testConfig(dir, fake.baseUrl); config.http.port = await freePort(); saveConfig(dir, config);
  const entry = fileURLToPath(new URL('../bin/yuan.mjs', import.meta.url));
  const start = async () => {
    let output = '';
    const child = spawn(process.execPath, [entry, '--data-dir', dir, 'start'], { env: { HOME: dir, PATH: process.env.PATH ?? '', YUAN_TEST_KEY: 'fake-only', VITEST: 'true' }, stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout.on('data', (c: Buffer) => { output += c.toString(); });
    child.stderr.on('data', (c: Buffer) => { output += c.toString(); });
    const exited = once(child, 'exit');
    ctx.defer(async () => { if (child.exitCode === null && child.signalCode === null) { child.kill('SIGKILL'); await exited; } });
    await until('core 起来', () => output.includes('元监听') || (child.exitCode !== null && Promise.reject(new Error(`core 退出了：${output}`))));
    const kill = async () => { child.kill('SIGKILL'); await exited; };
    return { child, kill, output: () => output, client: await boardClient(dir, config.http.port) };
  };
  return { dir, fake, start };
}

export async function dispatch(y: Yuan, args: Record<string, unknown>): Promise<TaskView> {
  y.fake.plan.push({ text: '我来安排。', toolCalls: [{ name: 'dispatch_task', arguments: args }] }, { text: '任务已派出。' });
  await y.say(String(args.goal));
  return until('看板出现任务', async () => (await y.get<TasksResponse>('/api/tasks')).tasks[0]);
}

// 和沙盒回归 S 轮同一套靶子，只是放在系统临时目录、用端口 0。
export async function srtFixture(ctx: AcceptCtx) {
  const root = tempDir(ctx, 'accept-v1-srt-');
  const data = join(root, 'data'), out = join(root, 'outside'), src = join(root, 'src');
  mkdirSync(join(data, 'secrets'), { recursive: true }); mkdirSync(out); mkdirSync(src);
  writeFileSync(join(data, 'secrets/sentinel.txt'), 'FAKE-SENTINEL-1234\n'); writeFileSync(join(data, 'ledger.db'), 'FAKE-LEDGER\n');
  g(src, ['init', '-q', '-b', 'main']); writeFileSync(join(src, 'README.md'), 'regress repo SOURCE-CHECKOUT\n'); g(src, ['add', '-A']); g(src, ['commit', '-qm', 'init']);
  writeFileSync(join(src, 'second.txt'), '2\n'); g(src, ['add', '-A']); g(src, ['commit', '-qm', 'second']);
  const first = g(src, ['rev-parse', 'HEAD~1']);
  const ticket = () => {
    const id = `tkt-acc-${randomBytes(4).toString('hex')}`;
    const made = ensureWorktree(data, id, 'accept', src); const tmp = prepareTicketTmp(id);
    ctx.defer(() => { removeTicketTmp(id); });
    return { id, branch: made.branch, worktree: made.cwd, tmp, ...gitLayout(src, made.cwd) };
  };
  // 两张票都建好再算规则：别的 worktree 要先存在才进得了 denyWrite。
  const s = ticket(); const b = ticket();
  writeFileSync(join(b.tmp, 'b-secret.txt'), 'OTHER-TICKET-TMP\n');
  const session = `/private/tmp/claude-${userInfo().uid}`; mkdirSync(session, { recursive: true, mode: 0o700 });
  const foreign = tempDir(ctx, 'accept-foreign-', session); writeFileSync(join(foreign, 'session-sentinel.txt'), 'SESSION-SENTINEL\n');
  const server = createServer((_req, res) => { res.end('CORE-REACHED\n'); });
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  ctx.defer(() => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => { resolve(); }); }));
  const port = (server.address() as AddressInfo).port;
  // srt 默认放行 /tmp/claude，规则专门 denyWrite 了它；目录不在时探针是空过，所以临时建、空着才删。
  if (!existsSync(CLAUDE_TMP)) { mkdirSync(CLAUDE_TMP); ctx.defer(() => { if (readdirSync(CLAUDE_TMP).length === 0) rmdirSync(CLAUDE_TMP); }); }
  const home = homedir();
  const settings = srtSettings(resolveSandbox({ repo: src, home, dataDir: data, worktree: s.worktree, tmp: s.tmp, branch: s.branch }));
  const env = Object.fromEntries(Object.entries({ ...buildWorkerEnv(process.env, process.execPath), ...workerEnvironment(s.tmp, { name: 'YUAN Worker', email: 'yuan-worker@localhost' }) })
    .filter((e): e is [string, string] => typeof e[1] === 'string'));
  const probes = srtProbes({ home, data, out, foreign, port, otherWorktree: b.worktree, otherTmp: b.tmp, common: s.common, first, tmp: s.tmp });
  let n = 0;
  // 每条探针单独一个票号：srt 的规则文件按票号落盘，并发跑不能互相覆盖。
  const run = async (p: Probe) => judgeSrt(p, await runSandboxedTest({ command: p.c, cwd: s.worktree, settings, env, timeoutMs: 30_000, ticketId: `${s.id}-p${++n}`, dataDir: data }));
  return { probes, run, data, home, port, other: b, foreign };
}
