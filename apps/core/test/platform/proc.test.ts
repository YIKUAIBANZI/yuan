import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, beforeAll, expect, it } from 'vitest';
import { runDirect } from '../../src/agent/hands/sandbox.ts';
import { platform } from '../../src/platform/index.ts';
import { waitFor, warmed } from '../helpers.ts';

// 停一件活要把它起的进程全停掉，组长先退了也一样。
const groups: number[] = [];
beforeAll(warmed);
afterEach(() => { for (const group of groups.splice(0)) platform.proc.kill(group); });

const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

/** 组长起一个子进程，子进程再起一个孙进程；leaderExits 时组长见到 go 文件就自己退。 */
async function tree(leaderExits: boolean) {
  const dir = mkdtempSync(join(tmpdir(), 'yuan-tree-'));
  const pids = join(dir, 'pids'); const go = join(dir, 'go');
  const grandchild = 'setInterval(() => {}, 1000)';
  const child = `const g = require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(grandchild)}], { stdio: 'ignore' });
require('node:fs').writeFileSync(${JSON.stringify(pids)}, process.pid + ' ' + g.pid); setInterval(() => {}, 1000);`;
  // Windows 上 node 退出时会带走没 detached 的子进程，留不下后代；Mac 上 detached 会另起一组，就不归这一组了。
  const leader = `require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(child)}], { stdio: 'ignore', windowsHide: true, detached: ${platform.info.os === 'windows'} }).unref();
setInterval(() => { if (${leaderExits} && require('node:fs').existsSync(${JSON.stringify(go)})) process.exit(0); }, 20);`;
  const started = platform.proc.startGroup(process.execPath, ['-e', leader], { stdio: ['ignore', 'pipe', 'pipe'] });
  const group = started.pid as number; groups.push(group);
  await waitFor(() => existsSync(pids) && readFileSync(pids, 'utf8').includes(' '));
  const all = readFileSync(pids, 'utf8').split(' ').map(Number);
  if (leaderExits) {
    await delay(500);
    const exited = new Promise((done) => { started.once('exit', done); });
    writeFileSync(go, '');
    await exited;
  }
  return { group, all };
}

it.each([['组长还在', false], ['组长先退了', true]] as const)('terminate 之后整棵进程一个不剩：%s', async (_name, leaderExits) => {
  const { group, all } = await tree(leaderExits);
  expect(all.map(alive)).toEqual([true, true]);
  expect(platform.proc.exists(group)).toBe(true);
  await platform.proc.terminate(group);
  await waitFor(() => !all.some(alive));
  expect(alive(group)).toBe(false);
});

const bash = () => ({ file: platform.shell.bash(), env: platform.shell.env({ ...process.env }) });

it('killWorking 只杀在干活的，管道下游的 tail 把攒着的输出吐完', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'yuan-tail-')); const { file, env } = bash();
  const child = platform.proc.startGroup(file, ['-c', '{ echo 第一步好了; : > ready; sleep 30; } | tail -40'], { cwd: dir, env, stdio: ['ignore', 'pipe', 'pipe'] });
  groups.push(child.pid as number);
  let out = ''; child.stdout.setEncoding('utf8').on('data', (chunk: string) => { out += chunk; });
  const closed = new Promise((done) => { child.once('close', done); });
  await waitFor(() => existsSync(join(dir, 'ready')));
  await delay(300);
  platform.proc.killWorking(child.pid as number);
  await closed;
  expect(out).toBe('第一步好了\n');
});

it('命令超时：报超时，已经出的输出交回来，后面的命令不再跑', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'yuan-timeout-'));
  let out = '';
  await expect(runDirect({ command: '{ echo 第一步好了; sleep 30; } | tail -40; : > after', cwd: dir, env: { ...process.env }, timeoutMs: 3000, onData: (data) => { out += data.toString(); } }))
    .rejects.toThrow('timeout:3');
  expect(out).toContain('第一步好了');
  expect(existsSync(join(dir, 'after'))).toBe(false);
});
