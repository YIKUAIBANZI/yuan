import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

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
  const sh = (cmd: string) => spawnSync('/bin/sh', ['-c', cmd], { cwd: tmpdir(), env: { HOME: home, PATH: process.env.PATH, LANG: 'zh_CN.UTF-8' }, encoding: 'utf8', timeout: 28000 });
  const help = sh(yuanCommand(join(home, 'yuan data'), '--help'));
  expect(help.status).toBe(0); expect(help.stdout).toContain('open        在默认浏览器里打开看板');
  const doctorCmd = yuanCommand(join(home, 'd2'), 'doctor');
  expect(doctorCmd).toContain(' --data-dir ~/d2 doctor');
  expect(sh(doctorCmd).stdout).toContain(join(home, 'd2'));
});
