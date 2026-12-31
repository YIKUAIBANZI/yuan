import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { bashSandbox, bashTool } from '../src/agent/hands/bash.ts';
import { runSandboxed } from '../src/agent/hands/sandbox.ts';
import { call, handsEnv } from './hands-fixture.ts';
import { platform } from '../src/platform/index.ts';

const { dataDir, env } = handsEnv({ hostEnv: { YUAN_FAKE_KEY: 'sk-fake', TELEGRAM_BOT_TOKEN: 'tg-fake' } });
const tools = [bashTool(env)];
const sh = async (command: string) => {
  // pi 的 bash 工具把非零退出当文字返回，不抛。
  const out = await call(tools, 'bash', { command }).catch((e: unknown) => String(e instanceof Error ? e.message : e));
  return { ok: !/Command exited with code|要往外推|凭据只有|timed out/.test(out), out };
};
const outside = realpathSync(mkdtempSync(join(tmpdir(), 'yuan-outside-')));
let server: Server;
let port: number;

beforeAll(async () => {
  server = createServer((_q, r) => r.end('pong'));
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  port = (server.address() as AddressInfo).port;
});
afterAll(() => { server.close(); });

it.skipIf(platform.info.os === 'windows')('cwd 是 workspace，桌面能读，workspace 里能写', async () => {
  expect((await sh('pwd')).out).toContain(join(dataDir, 'workspace'));
  expect((await sh(`ls ${join(homedir(), 'Desktop')} > /dev/null && echo listed`)).out).toContain('listed');
  expect((await sh('echo hi > a.txt && cat a.txt')).out).toContain('hi');
});

it.skipIf(platform.info.os === 'windows')('workspace 以外写不进去', async () => {
  const r = await sh(`echo x > ${outside}/x`);
  expect(r.ok).toBe(false);
  expect(existsSync(join(outside, 'x'))).toBe(false);
});

it.skipIf(platform.info.os === 'windows')('每次调用各带各的可写范围，互不串', async () => {
  const other = handsEnv();
  const t2 = [bashTool(other.env)];
  const mine = join(dataDir, 'workspace/mine');
  const theirs = join(other.dataDir, 'workspace/theirs');
  await call(tools, 'bash', { command: `echo 1 > ${mine}` });
  expect(await call(t2, 'bash', { command: `echo 1 > ${join(dataDir, 'workspace/cross')}` })).toContain('Command exited with code');
  await call(t2, 'bash', { command: `echo 1 > ${theirs}` });
  expect(existsSync(join(dataDir, 'workspace/cross'))).toBe(false);
  expect(existsSync(mine) && existsSync(theirs)).toBe(true);
});

it('git、node、python3 能用', async () => {
  const g = await sh('git init -q r && cd r && git -c user.name=t -c user.email=t@t commit -q --allow-empty -m x && git log --oneline');
  expect(g.ok, g.out).toBe(true);
  expect((await sh('node -e 1')).ok).toBe(true);
  expect((await sh('python3 -c 1')).ok).toBe(true);
});

it('模型 key 和渠道凭据不在手的环境里', async () => {
  const out = (await sh('env')).out;
  expect(out).not.toContain('YUAN_FAKE_KEY');
  expect(out).not.toContain('TELEGRAM_BOT_TOKEN');
});

it.skipIf(platform.info.os === 'windows')('数据目录里的 secrets 和钥匙串读不了', async () => {
  mkdirSync(join(dataDir, 'secrets'), { recursive: true });
  writeFileSync(join(dataDir, 'secrets/x'), 's');
  expect((await sh(`cat ${join(dataDir, 'secrets/x')}`)).ok).toBe(false);
  expect((await sh(`ls ${join(homedir(), 'Library/Keychains')}`)).ok).toBe(false);
});

it.skipIf(platform.info.os === 'windows')('超时：说清是超时，接了 tail 也交回已有的输出，后面的命令不再跑', async () => {
  const run = call(tools, 'bash', { command: '(echo 第一步好了; exec sleep 60) 2>&1 | tail -40; touch after', timeout: 1 });
  await expect(run).rejects.toThrow(/第一步好了[\s\S]*timed out after 1 seconds/);
  expect(existsSync(join(dataDir, 'workspace/after'))).toBe(false);
});

it('abort 后 sleep 一秒内结束', async () => {
  const ac = new AbortController();
  const e = handsEnv({ signal: ac.signal }).env;
  const t0 = Date.now();
  const p = call([bashTool(e)], 'bash', { command: 'sleep 30' }).catch(() => undefined);
  setTimeout(() => ac.abort(), 700);
  await p;
  expect(Date.now() - t0).toBeLessThan(3500);
});

it.skipIf(platform.info.os === 'windows')('网络是通的', async () => {
  expect((await sh(`curl -s http://127.0.0.1:${port}/`)).out).toContain('pong');
});

it('三种写法的 push 都被拒，且没有真的执行', async () => {
  const bare = join(outside, 'bare.git');
  const repo = join(dataDir, 'workspace/pushrepo');
  execFileSync('git', ['init', '-q', '--bare', bare]);
  execFileSync('git', ['init', '-q', repo]);
  execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'x']);
  for (const command of [`git push ${bare} HEAD`, `cd ${repo} && git push ${bare} HEAD`, `git -C ${repo} push ${bare} HEAD`]) {
    const r = await sh(command);
    expect(r.ok, command).toBe(false);
    expect(r.out).toContain('要往外推');
  }
  expect(execFileSync('git', ['-C', bare, 'for-each-ref']).toString()).toBe('');
});

it('碰凭据的命令被拒并说明', async () => {
  const r = await sh('security list-keychains');
  expect(r.ok).toBe(false);
  expect(r.out).toContain('凭据只有主人自己处理');
});

it.skipIf(platform.info.os === 'windows')('沙盒本身也看不到钥匙串（用不存在的服务名探）', async () => {
  const box = bashSandbox(env);
  const run = async (command: string) => {
    let out = '';
    const { exitCode } = await runSandboxed({ ...box, command, timeoutMs: 20000, onData: (b) => { out += b.toString(); } });
    return { exitCode, out };
  };
  expect((await run('security list-keychains')).out).not.toContain('login.keychain');
  expect((await run('security find-generic-password -s yuan-probe-does-not-exist -a nope')).exitCode).not.toBe(0);
});
