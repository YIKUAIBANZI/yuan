import { chmodSync, mkdtempSync, readFileSync, readdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildProbeEnv, doctor, runCommand } from '../src/doctor.ts';
import type { CommandResult, RunCommand } from '../src/doctor.ts';
import { initDataDir } from '../src/init.ts';
import { platform } from '../src/platform/index.ts';

/** 路径在 JSON 里的写法。 */
const inJson = (path: string) => JSON.stringify(path).slice(1, -1);

let home: string;
let dataDir: string;
const success: CommandResult = { status: 0, stdout: '' };
const normalRunner: RunCommand = (command, args) => {
  if (command === 'git') return { status: 0, stdout: 'git version 2.50.1 (Apple Git-155)' };
  if (command === 'gitleaks') return { status: 0, stdout: '8.30.1' };
  if (command === 'claude' && args[0] === 'auth') {
    return { status: 0, stdout: JSON.stringify({ loggedIn: true, authMethod: 'oauth', email: 'private@example.invalid' }) };
  }
  return success;
};

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'yuan-doctor-'));
  vi.stubEnv('HOME', home);
  dataDir = join(home, 'data');
  initDataDir(dataDir);
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

function check(overrides: Partial<Parameters<typeof doctor>[0]> = {}) {
  return doctor({ nodeVersion: '22.19.0', env: { HOME: home }, runCommand: normalRunner, dataDir, portHolders: () => [], ...overrides });
}

describe('doctor', () => {
  it.each([['22.18.0', 'fail'], ['22.19.0', 'ok'], ['23.0.0', 'ok']])('Node %s 为 %s', (nodeVersion, level) => {
    const report = check({ nodeVersion });
    expect(report.results.find((r) => r.name === 'Node.js')?.level).toBe(level);
    expect(report.exitCode).toBe(level === 'fail' ? 1 : 0);
  });

  it.each([['git', 'fail'], ['rg', 'warn'], ['gitleaks', 'warn']])('缺失 %s 为 %s，不回显命令输出', (missing, level) => {
    const report = check({ runCommand: (command, args, env) => command === missing
      ? { status: null, stdout: 'sensitive command error' } : normalRunner(command, args, env) });
    expect(report.exitCode).toBe(level === 'fail' ? 1 : 0);
    expect(report.results.find((r) => r.name === (missing === 'rg' ? 'ripgrep' : missing))?.level).toBe(level);
    expect(JSON.stringify(report)).not.toContain('sensitive command error');
  });

  it.each([['2.4.9', 'fail'], ['2.5', 'ok'], ['2.50.0', 'ok'], ['unrecognized', 'fail']])('git %s 为 %s', (version, level) => {
    const report = check({ runCommand: (command, args, env) => command === 'git'
      ? { status: 0, stdout: `git version ${version}` } : normalRunner(command, args, env) });
    expect(report.results.find((r) => r.name === 'git')?.level).toBe(level);
  });

  it('gitleaks 输出读不出版本时告警', () => {
    const report = check({ runCommand: (command, args, env) => command === 'gitleaks' ? { status: 0, stdout: 'garbled' } : normalRunner(command, args, env) });
    expect(report.results.find((r) => r.name === 'gitleaks')).toMatchObject({ level: 'warn', detail: '无法解析 gitleaks 版本' });
    expect(report.exitCode).toBe(0);
  });

  it('数据目录缺失时不创建文件，hint 带实际路径及 yuan init', () => {
    rmSync(dataDir, { recursive: true });
    const report = check();
    expect(report.exitCode).toBe(1);
    const result = report.results.find((r) => r.name === '数据目录');
    expect(result?.level).toBe('fail');
    expect(result?.hint).toContain('yuan init');
    // 提示里是能粘进命令行的带引号写法。
    expect(result?.hint).toContain(platform.info.os === 'windows' ? JSON.stringify(dataDir) : dataDir);
    expect(readdirSync(home)).toEqual([]);
  });

  it('检查六个子目录和配置，doctor 自身不写入文件；没改过人设不算缺', () => {
    const before = readdirSync(dataDir, { recursive: true });
    check();
    expect(readdirSync(dataDir, { recursive: true })).toEqual(before);
    for (const dir of ['archive', 'memory', 'worktrees', 'backups', 'logs', 'run']) {
      rmSync(join(dataDir, dir), { recursive: true });
      const report = check();
      expect(report.exitCode).toBe(1);
      expect(JSON.stringify(report)).toContain(inJson(join(dataDir, dir)));
      expect(JSON.stringify(report)).toContain('yuan init');
      initDataDir(dataDir);
    }
    expect(check().results.find((r) => r.name === 'soul')).toMatchObject({ level: 'ok', detail: '跟出厂的走' });
    for (const name of ['config/yuan.yaml', 'config/workers.yaml']) {
      unlinkSync(join(dataDir, name));
      const report = check();
      expect(report.exitCode).toBe(1);
      expect(JSON.stringify(report)).toContain(inJson(join(dataDir, name)));
      expect(JSON.stringify(report)).toContain('yuan init');
      initDataDir(dataDir);
    }
  });

  it.skipIf(platform.info.os === 'windows')('数据目录不可写时失败', () => {
    chmodSync(dataDir, 0o500);
    try {
      expect(check().results.find((r) => r.name === '数据目录')?.level).toBe('fail');
    } finally {
      chmodSync(dataDir, 0o700);
    }
  });

  it('旧配置里残留 agent.persona 只警告，不影响退出码', () => {
    const file = join(dataDir, 'config', 'yuan.yaml');
    writeFileSync(file, readFileSync(file, 'utf8').replace('name: 元', 'name: 元\n  persona: persona.md'));
    const report = check();
    expect(report.results.find((r) => r.name === 'persona')?.level).toBe('warn');
    expect(report.exitCode).toBe(0);
  });

  it('配置非法时指出文件与字段，并跳过模型检查', () => {
    const file = join(dataDir, 'config', 'yuan.yaml');
    writeFileSync(file, `${readFileSync(file, 'utf8')}\ndata_dir: forbidden\n`);
    const report = check();
    expect(report.exitCode).toBe(1);
    expect(JSON.stringify(report)).toContain(inJson(file));
    expect(JSON.stringify(report)).toContain('data_dir');
    expect(report.results.some((r) => r.name === '模型配置')).toBe(false);
  });

  it('配置非法时不提示 yuan init（它不会覆盖已有文件），文件缺失时才提示', () => {
    const file = join(dataDir, 'config', 'yuan.yaml');
    writeFileSync(file, `${readFileSync(file, 'utf8')}\ndata_dir: forbidden\n`);
    expect(check().results.find((r) => r.name === '配置')?.hint).not.toContain('yuan init');
    unlinkSync(file);
    expect(check().results.find((r) => r.name === '配置')?.hint).toContain('yuan init');
  });

  it('数据目录本身缺失时只报一条，不逐个列子目录', () => {
    const missing = join(home, 'missing');
    const detail = check({ dataDir: missing }).results.find((r) => r.name === '数据目录')?.detail;
    expect(detail).toContain(missing);
    expect(detail).not.toContain('archive');
  });

  it('模型未配置及工人依赖告警均不影响退出码', () => {
    const report = check({ runCommand: (command, args, env) => ['claude', 'git-filter-repo'].includes(command)
      ? { status: null, stdout: '' } : normalRunner(command, args, env) });
    expect(report.exitCode).toBe(0);
    expect(report.results.filter((r) => r.level === 'warn').map((r) => r.name).sort()).toEqual(['Codex 工人登录', 'claude', 'git-filter-repo', '模型配置', '开机自启', '备份'].sort());
    const model = report.results.find((r) => r.name === '模型配置');
    for (const tier of ['router', 'fallback', 'consolidate']) expect(model?.detail).toContain(tier);
    expect(report.results.find((r) => r.name === 'git-filter-repo')?.hint).toBe({ mac: 'brew install git-filter-repo', windows: '装好 Python 后在终端里运行 pip install git-filter-repo' }[platform.info.os]);
  });

  it('残留 API key 只输出名字，工人环境只传白名单', () => {
    const runner = vi.fn(normalRunner);
    const env = { HOME: home, PATH: '/probe', ANTHROPIC_API_KEY: 'do-not-leak-secret', YUAN_GATEWAY_KEY: 'other-secret' };
    const report = check({ env, runCommand: runner });
    expect(JSON.stringify(report)).toContain('ANTHROPIC_API_KEY');
    expect(JSON.stringify(report)).not.toContain('do-not-leak-secret');
    expect(JSON.stringify(report)).not.toContain('other-secret');
    expect(report.exitCode).toBe(0);
    expect(runner).toHaveBeenCalled();
    for (const call of runner.mock.calls) expect(call[2]).toEqual({ HOME: home, PATH: '/probe' });
  });

  it('claude auth JSON 只取 loggedIn/authMethod，不泄露 email 或其他字段', () => {
    const report = check();
    const result = report.results.find((r) => r.name === 'claude 登录');
    expect(result?.level).toBe('ok');
    expect(result?.detail).toContain('oauth');
    expect(JSON.stringify(report)).not.toContain('private@example.invalid');
    expect(JSON.stringify(report)).not.toContain('email');
  });

  it.each(['not JSON private@example.invalid', '{}', '{"loggedIn":"yes"}', '{"loggedIn":true,"authMethod":{"email":"private@example.invalid"}}'])('claude 输出无法判断时告警且不回显 %s', (stdout) => {
    const report = check({ runCommand: (command, args, env) => command === 'claude' && args[0] === 'auth'
      ? { status: 0, stdout } : normalRunner(command, args, env) });
    const result = report.results.find((r) => r.name === 'claude 登录');
    expect(result?.level).toBe('warn');
    expect(result?.detail).toContain('无法判断');
    expect(JSON.stringify(report)).not.toContain('private@example.invalid');
  });

  it.each(['claude', 'custom-claude'])('%s 配置工人未登录/非零退出码只告警且不回显输出', (command) => {
    const file = join(dataDir, 'config/workers.yaml');
    writeFileSync(file, `${readFileSync(file, 'utf8')}\nclaude: ${command}\n`);
    for (const login of [{ status: 0, stdout: '{"loggedIn":false,"authMethod":null}' }, { status: 1, stdout: 'secret-login-output' }]) {
      const report = check({ runCommand: (c, args, env) => c === command && args[0] === 'auth' ? login : normalRunner(c, args, env) });
      expect(report.results.find((r) => r.name === `${command} 登录`)?.level).toBe('warn');
      expect(report.results.some((r) => r.name === 'codex')).toBe(false);
      expect(report.exitCode).toBe(0);
      expect(JSON.stringify(report)).not.toContain('secret-login-output');
    }
  });

  it.each(['git', 'rg', 'gitleaks', 'git-filter-repo', 'claude', 'custom-claude'])('%s 命令超时算未知，按依赖级别失败或告警', (slow) => {
    if (slow === 'custom-claude') {
      const file = join(dataDir, 'config/workers.yaml');
      writeFileSync(file, `${readFileSync(file, 'utf8')}\nclaude: custom-claude\n`);
    }
    const report = check({ runCommand: (command, args, env) => command === slow
      ? { status: null, stdout: 'secret timeout output', timedOut: true } : normalRunner(command, args, env) });
    const result = report.results.find((r) => r.name === (slow === 'rg' ? 'ripgrep' : slow));
    expect(result?.level).toBe(slow === 'git' ? 'fail' : 'warn');
    expect(result?.detail).toContain('未知');
    expect(JSON.stringify(report)).not.toContain('secret timeout output');
  });

  it.each(['claude', 'custom-claude'])('%s 登录命令超时给出未知告警', (slow) => {
    if (slow === 'custom-claude') {
      const file = join(dataDir, 'config/workers.yaml');
      writeFileSync(file, `${readFileSync(file, 'utf8')}\nclaude: custom-claude\n`);
    }
    const report = check({ runCommand: (command, args, env) => command === slow && args[0] !== '--version'
      ? { status: null, stdout: '', timedOut: true } : normalRunner(command, args, env) });
    expect(report.results.find((r) => r.name === `${slow} 登录`)?.detail).toContain('未知');
    expect(report.exitCode).toBe(0);
  });
});

it('构造探测环境时仅允许指定的十项变量，阻断所有 API key', () => {
  const allowed = ['PATH', 'HOME', 'USER', 'LOGNAME', 'LANG', 'LC_ALL', 'TMPDIR', 'SHELL', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR'];
  const env: NodeJS.ProcessEnv = Object.fromEntries(allowed.map((name) => [name, name]));
  Object.assign(env, { ANTHROPIC_API_KEY: 'secret', YUAN_KEY: 'secret', YUAN_DATA_DIR: 'secret', NODE_OPTIONS: '--inspect', OTHER: 'secret' });
  expect(buildProbeEnv(env)).toEqual(Object.fromEntries(allowed.map((name) => [name, name])));
  expect(env.ANTHROPIC_API_KEY).toBe('secret');
});

it('实际 spawnSync 执行器不经 shell，只传白名单', () => {
  const result = runCommand(process.execPath, ['-e', 'process.stdout.write(JSON.stringify(process.env))'], {
    HOME: home, PATH: '/nonexistent', ANTHROPIC_API_KEY: 'secret', YUAN_KEY: 'secret', NODE_OPTIONS: 'invalid',
  });
  expect(result.status).toBe(0);
  // macOS 的 Node 自行注入 __CF_USER_TEXT_ENCODING；业务白名单在上一条测试严格断言。
  const childEnv: NodeJS.ProcessEnv = JSON.parse(result.stdout);
  expect(childEnv).toMatchObject({ HOME: home, PATH: '/nonexistent' });
  for (const forbidden of ['ANTHROPIC_API_KEY', 'YUAN_KEY', 'NODE_OPTIONS']) {
    expect(childEnv).not.toHaveProperty(forbidden);
  }
  // Windows 上 libuv 起进程总会补这几样系统变量。
  const added = platform.info.os === 'windows' ? ['HOMEDRIVE', 'HOMEPATH', 'LOGONSERVER', 'SYSTEMDRIVE', 'SYSTEMROOT', 'TEMP', 'USERDOMAIN', 'USERNAME', 'USERPROFILE', 'WINDIR'] : ['__CF_USER_TEXT_ENCODING'];
  expect(Object.keys(childEnv).filter((key) => !added.includes(key.toUpperCase())).sort()).toEqual(['HOME', 'PATH']);
  const missing = runCommand(join(home, 'no-command'), [], { HOME: home, PATH: '/nonexistent' });
  expect(missing.status).toBeNull();
  expect(missing.timedOut).toBe(false);
});

it('实际外部命令在五秒后超时，不依赖注入替身', () => {
  const start = Date.now();
  const result = runCommand(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { HOME: home, PATH: '/nonexistent' });
  expect(result.timedOut).toBe(true);
  expect(result.status).toBeNull();
  expect(Date.now() - start).toBeGreaterThanOrEqual(4900);
  expect(Date.now() - start).toBeLessThan(9000);
}, 10000);

const keyCheck = (source: 'env' | 'keychain') => {
  const file = join(dataDir, 'config', 'yuan.yaml');
  const original = readFileSync(file, 'utf8');
  const key = source === 'env' ? '{ source: env, name: YUAN_TEST_KEY }' : '{ source: keychain, service: yuan, account: fake-account }';
  writeFileSync(file, original.replace('providers: {}', `providers:\n  test:\n    base_url: http://127.0.0.1\n    api: openai-completions\n    key: ${key}\n  unused:\n    base_url: http://127.0.0.1\n    api: openai-completions\n    key: { source: keychain, service: unused, account: unused }`).replace('router: null', 'router: { provider: test, model: fake }'));
  for (const value of [undefined, '', ' \n', 'do-not-leak-key']) {
    const runner = vi.fn<RunCommand>((command, args, env) => command === 'security'
      ? { status: value === undefined ? 1 : 0, stdout: value ?? '' } : normalRunner(command, args, env));
    const report = check({ env: { HOME: home, YUAN_TEST_KEY: value }, runCommand: runner });
    const result = report.results.find((r) => r.name === '模型 key');
    expect(result?.level).toBe(value?.trim() ? 'ok' : 'warn');
    if (!value?.trim()) {
      expect(result?.detail).toContain('模型 key 缺失');
      expect(result?.detail).toContain(source === 'env' ? 'YUAN_TEST_KEY' : 'test');
      if (source === 'keychain') expect(result?.detail).toContain('yuan/fake-account');
    }
    expect(JSON.stringify(report)).not.toContain('do-not-leak-key');
    expect(report.exitCode).toBe(0);
    const securityCalls = runner.mock.calls.filter(([c]) => c === 'security');
    expect(securityCalls).toHaveLength(source === 'env' ? 0 : 1);
    if (source === 'keychain') expect(securityCalls[0]).toEqual(['security', ['find-generic-password', '-s', 'yuan', '-a', 'fake-account', '-w'], { HOME: home }]);
  }
  if (source === 'keychain') {
    const result = check({ runCommand: (c, a, e) => c === 'security'
      ? { status: null, stdout: 'secret', timedOut: true } : normalRunner(c, a, e) });
    expect(result.results.find((r) => r.name === '模型 key')?.detail).toContain('状态未知');
    expect(JSON.stringify(result)).not.toContain('secret');
  }
};
const KEY_TITLE = '模型 key 检查 %s：仅检查被引用 provider，缺失、空值、超时告警且不泄露';
it.each(['env'] as const)(KEY_TITLE, keyCheck);
// 这一条看的是钥匙串命令怎么调。
it.skipIf(platform.info.os === 'windows').each(['keychain'] as const)(KEY_TITLE, keyCheck);

it('没配置任何模型时不探测 key', () => {
  const runner = vi.fn(normalRunner);
  expect(check({ runCommand: runner }).results.some((r) => r.name === '模型 key')).toBe(false);
  expect(runner.mock.calls.some(([command]) => command === 'security')).toBe(false);
});

it('Codex 工人：查锁定版本和 ~/.yuan-codex 登录文件，只看在不在、不调 codex 命令', async () => {
  const { mkdirSync } = await import('node:fs');
  const runner = vi.fn(normalRunner);
  let report = check({ runCommand: runner });
  expect(report.results.find((r) => r.name === 'Codex 工人')).toMatchObject({ level: 'ok' });
  expect(report.results.find((r) => r.name === 'Codex 工人登录')).toMatchObject({ level: 'warn', detail: expect.stringContaining('没有登录记录') });
  expect(runner.mock.calls.some(([command]) => command === 'bundled' || /codex/.test(command))).toBe(false);
  mkdirSync(join(home, '.yuan-codex'), { mode: 0o700 }); writeFileSync(join(home, '.yuan-codex/auth.json'), 'private-codex-token');
  report = check({ runCommand: runner });
  expect(report.results.find((r) => r.name === 'Codex 工人登录')).toMatchObject({ level: 'ok' });
  expect(JSON.stringify(report)).not.toContain('private-codex-token');
  expect(report.exitCode).toBe(0);
});
