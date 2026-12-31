import { spawn, spawnSync } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { renderPlist, plistEnv, launchdPath, LAUNCHD_LABEL } from '../src/platform/mac/launchd.ts';
import { stopCore, looksLikeCore } from '../src/stop.ts';
import { pruneLogs } from '../src/log.ts';
import { dbWritable } from '../src/health.ts';
import { localStatus } from '../src/status.ts';
import { createCore } from '../src/start.ts';
import { Ledger } from '../src/ledger/db.ts';
import { startFakeLLM } from './fakes/fake-llm.ts';
import { boardClient, present, saveConfig, testConfig, waitFor } from './helpers.ts';
import { platform } from '../src/platform/index.ts';
import { SLOW } from './slow.ts';

const closers: (() => unknown)[] = [];
afterEach(async () => { for (const close of closers.splice(0).reverse()) await close(); });
const cli = (args: string[], env: NodeJS.ProcessEnv = {}) => spawnSync(process.execPath, ['apps/core/bin/yuan.mjs', ...args],
  { encoding: 'utf8', timeout: 20000, env: { HOME: env.HOME ?? tmpdir(), PATH: process.env.PATH, LANG: 'zh_CN.UTF-8', ...env } });
// 停止命令要异步跑：同步等待会挡住本进程回收子进程，子进程退出后成僵尸，kill(pid,0) 仍然成功。
const cliAsync = (args: string[]) => new Promise<{ status: number | null; stdout: string }>((resolve) => {
  const child = spawn(process.execPath, ['apps/core/bin/yuan.mjs', ...args], { env: { HOME: tmpdir(), PATH: process.env.PATH, LANG: 'zh_CN.UTF-8' }, stdio: ['ignore', 'pipe', 'ignore'] });
  let stdout = ''; child.stdout.setEncoding('utf8').on('data', (c: string) => { stdout += c; });
  child.once('close', (status) => resolve({ status, stdout }));
});
const freePort = () => new Promise<number>((resolve) => { const s = createServer(); s.listen(0, '127.0.0.1', () => { const a = s.address(); s.close(() => resolve(typeof a === 'object' && a ? a.port : 0)); }); });
const plutilJson = (text: string) => {
  const dir = mkdtempSync(join(tmpdir(), 'yuan-plist-')); const file = join(dir, 'x.plist'); writeFileSync(file, text);
  const lint = spawnSync('plutil', ['-lint', file], { encoding: 'utf8' });
  const json = spawnSync('plutil', ['-convert', 'json', '-o', '-', file], { encoding: 'utf8' });
  return { lint: lint.status, value: JSON.parse(json.stdout) as Record<string, unknown> };
};

// 假进程也要按这个系统的办法听「停」。
const IMPORT_PLATFORM = `import { platform } from ${JSON.stringify(new URL('../src/platform/index.ts', import.meta.url).href)};`;
it.skipIf(platform.info.os === 'windows')('launchd plist：plutil 校验通过、全是绝对路径、不含 ~、不带任何 key，带账号密码的代理不写入', () => {
  const home = mkdtempSync(join(tmpdir(), 'yuan-launchd-home-'));
  const r = cli(['--data-dir', 'rel-data', 'launchd', 'plist'], { HOME: home, ANTHROPIC_API_KEY: 'sk-should-not-appear', YUAN_TEST_KEY: 'k-should-not-appear',
    HTTPS_PROXY: 'http://127.0.0.1:7897', HTTP_PROXY: 'http://user:pass@127.0.0.1:7897', PATH: `~/bin:relative:${process.env.PATH}` });
  expect(r.status).toBe(0);
  expect(r.stdout).not.toContain('~'); expect(r.stdout).not.toContain('should-not-appear'); expect(r.stdout).not.toContain('user:pass');
  expect(r.stderr).toContain('HTTP_PROXY');
  const { lint, value } = plutilJson(r.stdout);
  expect(lint).toBe(0);
  expect(value.Label).toBe(LAUNCHD_LABEL);
  const args = value.ProgramArguments as string[];
  expect(args.at(-1)).toBe('start'); expect(args[2]).toBe('--data-dir');
  for (const p of [args[0], args[1], args[3], value.WorkingDirectory, value.StandardOutPath, value.StandardErrorPath] as string[]) expect(p.startsWith('/')).toBe(true);
  expect(args[3]).toBe(join(process.cwd(), 'rel-data'));
  expect(value.KeepAlive).toEqual({ SuccessfulExit: false }); expect(value.RunAtLoad).toBe(true);
  const env = value.EnvironmentVariables as Record<string, string>;
  expect(Object.keys(env).sort()).toEqual(['HOME', 'HTTPS_PROXY', 'LANG', 'PATH']);
  const path = env.PATH ?? '';
  expect(env.HOME).toBe(home); expect(path.split(':').every(d => d.startsWith('/'))).toBe(true);
  expect(path.split(':')).toContain('/usr/bin');
});
it.skipIf(platform.info.os === 'windows')('launchd plist：--label 可改且校验；只能配 launchd plist；renderPlist 拒相对路径和 ~', () => {
  const ok = cli(['launchd', 'plist', '--label', 'com.banz.yuan-drill-1']); expect(ok.status).toBe(0); expect(plutilJson(ok.stdout).value.Label).toBe('com.banz.yuan-drill-1');
  expect(cli(['launchd', 'plist', '--label', 'bad label']).status).toBe(2);
  expect(cli(['status', '--label', 'x']).status).toBe(2);
  expect(cli(['launchd']).status).toBe(2); expect(cli(['launchd', 'install']).status).toBe(2);
  const env = { PATH: '/usr/bin', HOME: '/Users/x' };
  expect(() => renderPlist({ label: 'a', node: 'node', entry: '/a', dataDir: '/d', env })).toThrow();
  expect(() => renderPlist({ label: 'a', node: '/n', entry: '/a', dataDir: '~/d', env })).toThrow();
  expect(() => renderPlist({ label: 'a', node: '/n', entry: '/a', dataDir: '/d', env: { ...env, PATH: 'bin:/usr/bin' } })).toThrow();
  expect(renderPlist({ label: 'a', node: '/n', entry: '/a&b', dataDir: '/d', env })).toContain('/a&amp;b');
  expect(launchdPath('~/x:rel:/opt/homebrew/bin:/usr/bin')).toBe('/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin');
  expect(plistEnv({ ALL_PROXY: 'socks5://h:1', OPENAI_API_KEY: 'x', GITHUB_TOKEN: 'y' }, '/h').env).toEqual({ PATH: '/usr/bin:/bin:/usr/sbin:/sbin', HOME: '/h', ALL_PROXY: 'socks5://h:1' });
});

async function startChild(ready: (out: string, dir: string) => boolean = (out) => out.includes('元监听'), before?: (dir: string) => void): Promise<{ dir: string; child: ChildProcess; exited: Promise<number | null> }> {
  const dir = mkdtempSync(join(tmpdir(), 'yuan-stop-')); const config = testConfig(dir, 'http://127.0.0.1:1');
  config.models.router = null; config.http.port = await freePort(); saveConfig(dir, config); before?.(dir);
  // VITEST=1：钥匙串全机共用，不带它子进程会拿真渠道的凭据连上去。
  const child = spawn(process.execPath, ['apps/core/bin/yuan.mjs', '--data-dir', dir, 'start'], { env: { HOME: dir, PATH: process.env.PATH, LANG: 'zh_CN.UTF-8', VITEST: '1' }, stdio: ['ignore', 'pipe', 'ignore'] });
  const exited = new Promise<number | null>(resolve => child.once('exit', code => resolve(code)));
  closers.push(() => { if (child.exitCode === null) child.kill('SIGKILL'); });
  // 等「元监听」而不是心跳：心跳在启动中途就写了，那时停止信号的处理还没挂上；yuan stop 加载快了会抢在这之前到。
  let out = ''; child.stdout?.setEncoding('utf8').on('data', (c: string) => { out += c; });
  await waitFor(() => ready(out, dir), 15000);
  return { dir, child, exited };
}
it('yuan stop：发停止信号、等进程退出且运行锁释放才报已停止；再停报没有在跑', async () => {
  const { dir, child, exited } = await startChild();
  expect(looksLikeCore(present(child.pid))).toBe(true);
  expect(localStatus(dir).exitCode).toBe(0);
  const r = await cliAsync(['--data-dir', dir, 'stop']);
  expect(r.status).toBe(0); expect(r.stdout).toContain('元已停止');
  expect(await exited).toBe(0); expect(existsSync(join(dir, 'run/core.lock'))).toBe(false);
  const again = cli(['--data-dir', dir, 'stop']); expect(again.status).toBe(1); expect(again.stdout).toContain('没有在跑');
});
it('yuan stop：刚拿到运行锁、还在装配时就停，装配完照常停下并放掉锁', async () => {
  const { dir, exited } = await startChild((_out, d) => existsSync(join(d, 'run/core.lock')));
  const r = await cliAsync(['--data-dir', dir, 'stop']);
  expect(r.stdout).toContain('元已停止'); expect(r.status).toBe(0);
  expect(await exited).toBe(0); expect(existsSync(join(dir, 'run/core.lock'))).toBe(false);
});
it('装配卡住时连按两次停：第二下直接退出（143）并放掉锁', async () => {
  const { dir, child, exited } = await startChild((_out, d) => existsSync(join(d, 'run/core.lock')),
    (d) => writeFileSync(join(d, 'config/mcp.yaml'), `servers:\n  hang:\n    command: ${JSON.stringify(process.execPath)}\n    args: ['-e', 'setTimeout(()=>{},60000)']\n`));
  await platform.service.requestStop(dir, present(child.pid));
  await new Promise(resolve => setTimeout(resolve, 500));
  await platform.service.requestStop(dir, present(child.pid));
  const code = await Promise.race([exited, new Promise<string>(resolve => setTimeout(() => resolve('超时'), 5000 * SLOW))]);
  expect(code).toBe(143);
  expect(existsSync(join(dir, 'run/core.lock'))).toBe(false);
});
it('yuan stop：命令行里是 restart 的进程（没装自启时 restart 就地前台起的 core）也认，并能停掉', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'yuan-stop-restart-')); mkdirSync(join(dir, 'run'));
  const script = join(dir, 'yuan.mjs'); const lock = join(dir, 'run/core.lock');
  writeFileSync(script, `import { unlinkSync } from 'node:fs'; ${IMPORT_PLATFORM} const stop = () => { unlinkSync(${JSON.stringify(lock)}); process.exit(0); }; process.on('SIGTERM', stop); platform.service.onStopRequest(${JSON.stringify(dir)}, stop); setInterval(() => {}, 1000); console.log('ready');`);
  const child = spawn(process.execPath, [script, '--data-dir', dir, 'restart'], { stdio: ['ignore', 'pipe', 'ignore'] }); closers.push(() => { if (child.exitCode === null) child.kill('SIGKILL'); });
  const exited = new Promise<number | null>(resolve => child.once('exit', code => resolve(code)));
  await new Promise(resolve => child.stdout.once('data', resolve));
  writeFileSync(lock, String(child.pid));
  expect(looksLikeCore(present(child.pid))).toBe(true);
  const r = await stopCore(dir, { timeoutMs: 5000 });
  expect(r.exitCode).toBe(0); expect(r.text).toContain('元已停止'); expect(await exited).toBe(0);
});
it('yuan --help 列出 restart；--label 只能配 launchd plist 和 restart', () => {
  const help = cli(['--help']); expect(help.status).toBe(0); expect(help.stdout).toContain('restart');
  for (const args of [['stop', '--label', 'x'], ['start', '--label', 'x'], ['doctor', '--label', 'x']]) expect(cli(args).status).toBe(2);
  expect(cli(['restart', '--label', 'bad label']).status).toBe(2);
});
it('yuan stop：陈旧锁、无效锁、锁里是别的进程，一律不发信号且非 0', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'yuan-stop-lock-')); mkdirSync(join(dir, 'run'));
  writeFileSync(join(dir, 'run/core.lock'), '2147483647'); let r = await stopCore(dir); expect(r).toMatchObject({ exitCode: 1 }); expect(r.text).toContain('没有在跑');
  writeFileSync(join(dir, 'run/core.lock'), 'abc'); r = await stopCore(dir); expect(r.exitCode).toBe(1); expect(r.text).toContain('无效');
  // 锁里写的是测试进程自己：不像元，不能发 SIGTERM（否则测试进程会被杀）。
  writeFileSync(join(dir, 'run/core.lock'), String(process.pid)); r = await stopCore(dir); expect(r.exitCode).toBe(1); expect(r.text).toContain('不像是元');
  expect(looksLikeCore(process.pid)).toBe(false);
});
it('yuan stop：进程不肯退出时超时报没有确认停下，非 0', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'yuan-stop-stubborn-')); mkdirSync(join(dir, 'run'));
  const child = spawn(process.execPath, ['--input-type=module', '-e', `${IMPORT_PLATFORM} process.on('SIGTERM',()=>{}); platform.service.onStopRequest(${JSON.stringify(dir)}, () => {}); setInterval(()=>{},1000); console.log('ready')`], { stdio: ['ignore', 'pipe', 'ignore'] }); closers.push(() => child.kill('SIGKILL'));
  await new Promise(resolve => child.stdout.once('data', resolve));
  writeFileSync(join(dir, 'run/core.lock'), String(child.pid));
  const r = await stopCore(dir, { timeoutMs: 500, identify: () => true });
  expect(r.exitCode).toBe(1); expect(r.text).toContain('没有确认停下'); expect(r.text).not.toContain('已停止');
});

it('日志保留 14 天：今天算第 1 天，第 15 天的 core 日志删除，第 14 天保留，其它文件不动', () => {
  const dir = mkdtempSync(join(tmpdir(), 'yuan-logs-')); mkdirSync(join(dir, 'logs'));
  const names = ['core-2026-11-09.log', 'core-2026-10-27.log', 'core-2026-10-26.log', 'core-2025-01-01.log', 'core-2026-11-10.log', 'launchd.err.log', 'core-bad.log', 'notes.txt'];
  for (const n of names) writeFileSync(join(dir, 'logs', n), 'x\n');
  const r = pruneLogs(dir, 'Asia/Shanghai', new Date('2026-11-09T02:00:00Z'));
  expect(r.removed.sort()).toEqual(['core-2025-01-01.log', 'core-2026-10-26.log']); expect(r.errors).toEqual([]);
  expect(readdirSync(join(dir, 'logs')).sort()).toEqual(['core-2026-10-27.log', 'core-2026-11-09.log', 'core-2026-11-10.log', 'core-bad.log', 'launchd.err.log', 'notes.txt']);
  // 时区边界：UTC 11-08 17:00 在上海已是 11-09。
  writeFileSync(join(dir, 'logs', 'core-2026-10-26.log'), 'x\n');
  expect(pruneLogs(dir, 'Asia/Shanghai', new Date('2026-11-08T17:00:00Z')).removed).toEqual(['core-2026-10-26.log']);
  expect(pruneLogs(join(dir, 'missing'), 'UTC')).toEqual({ removed: [], errors: [] });
});
it('启动时清理过期日志并记一行 log_cleanup；心跳带 db_writable', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'yuan-logs-start-')); const config = testConfig(dir, 'http://127.0.0.1:1'); config.models.router = null; saveConfig(dir, config);
  writeFileSync(join(dir, 'logs', 'core-2000-01-01.log'), 'old\n');
  const core = await createCore({ dataDir: dir, env: { HOME: dir, PATH: process.env.PATH }, port: 0, output: () => {} }); closers.push(core.close);
  expect(existsSync(join(dir, 'logs', 'core-2000-01-01.log'))).toBe(false);
  const lines = readdirSync(join(dir, 'logs')).filter(n => n.startsWith('core-')).flatMap(n => readFileSync(join(dir, 'logs', n), 'utf8').trim().split('\n'));
  expect(lines.some(l => l.includes('"log_cleanup"') && l.includes('core-2000-01-01.log'))).toBe(true);
  expect(JSON.parse(readFileSync(join(dir, 'run/heartbeat'), 'utf8'))).toMatchObject({ pid: process.pid, db_writable: true });
});

it('GET /api/health：未配对 401；正常 200 含心跳、工人数、最近模型调用；数据库改只读后 503 且 status 非 0', async () => {
  const fake = await startFakeLLM(); closers.push(() => fake.close());
  const dir = mkdtempSync(join(tmpdir(), 'yuan-health-')); testConfig(dir, fake.baseUrl);
  const core = await createCore({ dataDir: dir, env: { YUAN_TEST_KEY: 'fake-health-key', HOME: dir, PATH: process.env.PATH }, port: 0, output: () => {} }); closers.push(core.close);
  const anon = await fetch(`http://yuan.localhost:${core.port}/api/health`, { headers: { Host: `yuan.localhost:${core.port}` } });
  expect(anon.status).toBe(401);
  const client = await boardClient(dir, core.port);
  let res = await client('/api/health'); expect(res.status).toBe(200);
  let body = await res.json() as Record<string, unknown>;
  expect(body).toMatchObject({ healthy: true, db_writable: true, running_workers: 0, last_model_call: null, heartbeat: { ok: true } });
  await client('/api/messages', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: '你好' }) });
  await waitFor(async () => ((await (await client('/api/health')).json()) as { last_model_call: unknown }).last_model_call !== null, 10000);
  body = await (await client('/api/health')).json() as Record<string, unknown>;
  expect(body.last_model_call).toMatchObject({ provider: 'local', model: 'deepseek-flash', ok: true });
  writeFileSync(join(dir, 'run/core.lock'), String(process.pid));
  chmodSync(join(dir, 'ledger.db'), 0o444); closers.push(() => chmodSync(join(dir, 'ledger.db'), 0o644));
  res = await client('/api/health'); expect(res.status).toBe(503);
  body = await res.json() as Record<string, unknown>; expect(body).toMatchObject({ healthy: false, db_writable: false });
  const status = localStatus(dir); expect(status.exitCode).toBe(1); expect(status.text).toContain('数据库不可写');
});
it('dbWritable：query_only 的连接判不可写，探针不留表', () => {
  const dir = mkdtempSync(join(tmpdir(), 'yuan-dbw-')); testConfig(dir, 'http://127.0.0.1:1');
  const ledger = new Ledger(dir); closers.push(() => ledger.close());
  expect(dbWritable(ledger, dir)).toBe(true);
  expect(ledger.db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name='yuan_health_probe'").get()).toEqual({ n: 0 });
  ledger.db.pragma('query_only = ON'); expect(dbWritable(ledger, dir)).toBe(false); ledger.db.pragma('query_only = OFF');
  expect(dbWritable(ledger, join(dir, 'nope'))).toBe(false);
});
