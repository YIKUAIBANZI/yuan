import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { saveConfig, testConfig, waitFor } from './helpers.ts';
import { platform } from '../src/platform/index.ts';

const entry = fileURLToPath(new URL('../bin/yuan.mjs', import.meta.url));
let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'yuan-cli-'));
  vi.stubEnv('HOME', home);
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

function run(args: string[], env: NodeJS.ProcessEnv = {}) {
  const result = spawnSync(process.execPath, [entry, ...args], {
    cwd: home,
    env: { HOME: home, PATH: process.env.PATH, LANG: 'zh_CN.UTF-8', ...env },
    encoding: 'utf8', timeout: 28000,
  });
  expect(result.error).toBeUndefined();
  return result;
}

it('未 init 时 doctor 失败并提示 yuan init，且不创建数据目录', () => {
  const report = run(['doctor']);
  expect(report.status).toBe(1);
  expect(report.stdout).toContain('yuan init');
  expect(report.stdout).toContain(join(home, 'yuan-data'));
  expect(report.stdout).toContain('✗');
  expect(report.stdout.trim().split('\n').at(-1)).toContain('汇总');
  expect(existsSync(join(home, 'yuan-data'))).toBe(false);
}, 30000);

it('--data-dir 为空字符串时拒绝，不把当前目录当数据目录', () => {
  const report = run(['init', '--data-dir', '']);
  expect(report.status).toBe(2);
  expect(report.stderr).toContain('--data-dir');
  expect(existsSync(join(home, 'config'))).toBe(false);
}, 30000);

it('init 后正常 PATH 下 doctor 数据检查通过，告警不依赖本机工人安装情况', () => {
  const initialized = run(['init']);
  expect(initialized.status).toBe(0);
  expect(initialized.stdout).toContain('✓');
  expect(initialized.stdout).toContain('新建');
  expect(initialized.stdout.trim().split('\n').at(-1)).toContain('汇总');
  expect(run(['init']).stdout).toContain('已存在');
  const report = run(['doctor']);
  expect(report.stdout).toMatch(/✓ 数据目录/);
  expect(report.stdout).toMatch(/✓ 配置/);
  expect(report.stdout).toMatch(/✓ soul/);
  expect(report.stdout).toContain('! 模型配置');
  expect(report.stdout).not.toMatch(/✗ (数据目录|配置|soul)/);
}, 30000);

it('PATH=/nonexistent 时 git、ripgrep、gitleaks 缺失，退出 1 且不泄露环境值', () => {
  run(['init']);
  const report = run(['doctor'], { PATH: '/nonexistent', ANTHROPIC_API_KEY: 'never-print-this' });
  expect(report.status).toBe(1);
  expect(report.stdout).toMatch(/✗ git.*缺失/);
  expect(report.stdout).toMatch(/! ripgrep.*缺失/);
  expect(report.stdout).toMatch(/! gitleaks.*缺失/);
  expect(report.stdout).toContain('ANTHROPIC_API_KEY');
  expect(report.stdout).not.toContain('never-print-this');
});

it.each([['unknown'], ['launchd'], ['launchd', 'install'], ['backup', 'extra'], ['restore', 'x'], ['init', '--unknown'], ['doctor', 'extra'], ['--data-dir'], ['--help', '--unknown']])('未知命令/选项或缺少参数 %j 退出 2，中文用法写 stderr', (...args) => {
  const report = run(args);
  expect(report.status).toBe(2);
  expect(report.stderr).toContain('用法');
  expect(report.stdout).toBe('');
});

it('帮助成功，不执行初始化', () => {
  const report = run(['init', '--help']);
  expect(report.status).toBe(0);
  expect(report.stdout).toContain('用法');
  expect(existsSync(join(home, 'yuan-data'))).toBe(false);
});

it('YUAN_DATA_DIR 生效，--data-dir 优先且支持中文和空格，doctor 使用同一路径', { timeout: 30_000 }, () => {
  const fromEnv = join(home, '环境 数据');
  const fromFlag = join(home, '参数 数据');
  expect(run(['init'], { YUAN_DATA_DIR: fromEnv }).status).toBe(0);
  expect(existsSync(join(fromEnv, 'config', 'yuan.yaml'))).toBe(true);
  expect(run(['--data-dir', fromFlag, 'init'], { YUAN_DATA_DIR: fromEnv }).status).toBe(0);
  expect(existsSync(join(fromFlag, 'config', 'yuan.yaml'))).toBe(true);
  const report = run(['doctor', '--data-dir', fromFlag], { YUAN_DATA_DIR: join(home, 'missing'), PATH: '/nonexistent' });
  expect(report.stdout).toMatch(/✓ 数据目录/);
  expect(report.stdout).toContain(fromFlag);
  const envReport = run(['doctor'], { YUAN_DATA_DIR: fromEnv, PATH: '/nonexistent' });
  expect(envReport.stdout).toMatch(/✓ 数据目录/);
  expect(envReport.stdout).toContain(fromEnv);
  expect(existsSync(join(home, 'yuan-data'))).toBe(false);
});

it('start 时账本在、配置不见了：退出 1 并提示配置缺失，不拿模板顶上；帮助列出 start', () => {
  const dir = join(home, 'yuan-data'); mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, 'ledger.db'), '');
  const result = run(['start']);
  expect(result.status).toBe(1);
  expect(result.stderr).toContain('配置文件不存在');
  expect(run(['--help']).stdout).toContain('start');
});

it('没有 pair 子命令；帮助列出 open', () => {
  const help = run(['--help']).stdout;
  expect(help).toContain('open'); expect(help).not.toMatch(/\bpair\b/);
  const result = run(['pair']); expect(result.status).not.toBe(0); expect(result.stdout).toBe('');
});

it('看板给的命令换个目录用 sh 跑也通，并且指向那个数据目录', async () => {
  const { yuanCommand } = await import('../src/command.ts');
  // Windows 上给的是贴进 PowerShell 的写法。
  const [shell, flags] = platform.info.os === 'windows' ? ['powershell.exe', ['-NoProfile', '-NonInteractive', '-Command']] : ['/bin/sh', ['-c']];
  const sh = (cmd: string) => spawnSync(shell as string, [...flags as string[], cmd], { cwd: tmpdir(), env: platform.info.os === 'windows' ? { ...process.env, HOME: home, USERPROFILE: home } : { HOME: home, PATH: process.env.PATH, LANG: 'zh_CN.UTF-8' }, encoding: 'utf8', timeout: 28000 });
  const help = sh(yuanCommand(join(home, 'yuan data'), '--help'));
  expect(help.status).toBe(0); expect(help.stdout).toContain('open        在默认浏览器里打开看板');
  const doctorCmd = yuanCommand(join(home, 'd2'), 'doctor');
  expect(doctorCmd).toContain(` --data-dir ${platform.info.os === 'windows' ? platform.service.typed([join(home, 'd2')], home) : '~/d2'} doctor`);
  expect(sh(doctorCmd).stdout).toContain(join(home, 'd2'));
});

// 配置里不许写 0，挑一个此刻空着的，免得撞上主人在跑的 core。
async function freePort() {
  const server = createServer(); await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve())); return port;
}

it('start 把编译缓存存在数据目录的 run/ 里', { timeout: 60_000 }, async () => {
  const dir = join(home, 'data');
  const config = testConfig(dir, 'http://127.0.0.1:1'); config.models.router = null; config.http.port = await freePort(); saveConfig(dir, config);
  mkdirSync(join(dir, 'run'), { recursive: true });
  // VITEST：临时 core 不碰这台机器的钥匙串、真渠道和系统设置。
  const child = spawn(process.execPath, [entry, '--data-dir', dir, 'start'], { cwd: home, env: { HOME: home, PATH: process.env.PATH, VITEST: 'true' }, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout.on('data', (chunk: Buffer) => { output += chunk.toString(); });
  child.stderr.on('data', (chunk: Buffer) => { output += chunk.toString(); });
  const exited = once(child, 'exit');
  try {
    await waitFor(() => output.includes('元监听') || child.exitCode !== null, 30_000);
    expect(output).toContain('元监听');
    await platform.service.requestStop(dir, child.pid as number);
    expect(await exited, output).toEqual([0, null]);
    expect(readdirSync(join(dir, 'run/compile-cache'))).not.toEqual([]);
  } finally { child.kill('SIGKILL'); }
});

it('status、--help 不往数据目录写编译缓存，也不把没有的数据目录建出来', () => {
  const missing = join(home, 'missing');
  run(['--data-dir', missing, 'status']);
  expect(run(['--data-dir', missing, '--help']).status).toBe(0);
  expect(existsSync(missing)).toBe(false);
  const dir = join(home, 'data');
  expect(run(['--data-dir', dir, 'init']).status).toBe(0);
  mkdirSync(join(dir, 'run'), { recursive: true });
  run(['--data-dir', dir, 'status']);
  run(['--data-dir', dir, '--help']);
  expect(existsSync(join(dir, 'run/compile-cache'))).toBe(false);
});
