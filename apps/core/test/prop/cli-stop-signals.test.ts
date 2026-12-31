import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, expect, it } from 'vitest';
import { saveConfig, testConfig, waitFor } from '../helpers.ts';
import { forAll } from './kit.ts';

const dirs: string[] = []; const children: ChildProcess[] = [];
afterAll(() => { for (const c of children) if (c.exitCode === null) c.kill('SIGKILL'); for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

const freePort = () => new Promise<number>((resolve) => { const s = createServer(); s.listen(0, '127.0.0.1', () => { const a = s.address(); s.close(() => resolve(typeof a === 'object' && a ? a.port : 0)); }); });

/** 起一个真 core；hang 让装配卡在连 MCP 上这么多秒。 */
async function start(hang: number) {
  const dir = mkdtempSync(join(tmpdir(), 'yuan-prop-stop-')); dirs.push(dir);
  const config = testConfig(dir, 'http://127.0.0.1:1'); config.models.router = null; config.http.port = await freePort(); saveConfig(dir, config);
  if (hang) writeFileSync(join(dir, 'config/mcp.yaml'), `servers:\n  hang:\n    command: /bin/sleep\n    args: ['${hang}']\n`);
  // VITEST=1：钥匙串全机共用，不带它子进程会拿真渠道的凭据连上去。
  const child = spawn(process.execPath, [join(process.cwd(), 'apps/core/bin/yuan.mjs'), '--data-dir', dir, 'start'], { env: { HOME: dir, PATH: process.env.PATH, LANG: 'zh_CN.UTF-8', VITEST: '1' }, stdio: 'ignore' });
  children.push(child);
  const lock = join(dir, 'run/core.lock');
  const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
  const holds = () => existsSync(lock) && readFileSync(lock, 'utf8').trim() === String(child.pid);
  return { child, exited, holds };
}
const within = (exited: Promise<void>, ms: number) => Promise.race([exited.then(() => true), sleep(ms, false, { ref: false })]);
const samples = async <T>(gen: Parameters<typeof forAll<T>>[0], runs: number) => { const out: T[] = []; await forAll(gen, (v) => { out.push(v); }, { runs, seed: 7 }); return out; };
const signal = ['SIGINT', 'SIGTERM'] as const;
// GitHub 的机器上六个一起起，光起来就要好几秒。第二条的装配卡 60 秒，等满它才退的仍然会红。
const SLOW = 30_000;

// Windows 上 SIGTERM 就是强杀，停止走管道，另有用例。
it.skipIf(process.platform === 'win32')('启动过程中任意时刻收到停止信号，进程退出后运行锁不留着它的进程号', async () => {
  // 从进程起来到装配完，锁出现之后再过随机毫秒发信号；偶数号的装配一直卡在 MCP 上直到 MCP 自己退出。
  const cases = await samples((d) => ({ signal: d.pick(signal), after: d.int(0, 250), hang: d.bool() }), 6);
  const results = await Promise.all(cases.map(async (c) => {
    const run = await start(c.hang ? 4 : 0);
    await waitFor(run.holds, SLOW);
    await sleep(c.after);
    const during = run.holds() && run.child.exitCode === null;
    run.child.kill(c.signal);
    const gone = await within(run.exited, SLOW);
    return { ...c, during, gone, left: run.holds() };
  }));
  for (const r of results) expect({ gone: r.gone, left: r.left }, JSON.stringify(r)).toEqual({ gone: true, left: false });
  expect(results.filter((r) => r.during).length).toBe(6);
}, 100_000);

// Windows 上 SIGTERM 就是强杀，停止走管道，另有用例。
it.skipIf(process.platform === 'win32')('装配卡住时任意间隔连发两次停止信号，进程马上退出并删掉自己的锁', async () => {
  const cases = await samples((d) => ({ first: d.pick(signal), second: d.pick(signal), after: d.int(0, 300), gap: d.int(50, 400) }), 4);
  const results = await Promise.all(cases.map(async (c) => {
    const run = await start(60);
    await waitFor(run.holds, SLOW);
    await sleep(c.after);
    run.child.kill(c.first);
    await sleep(c.gap);
    const stillAssembling = run.child.exitCode === null && run.child.signalCode === null;
    run.child.kill(c.second);
    const gone = await within(run.exited, SLOW);
    return { ...c, stillAssembling, gone, left: run.holds() };
  }));
  for (const r of results) expect({ gone: r.gone, left: r.left }, JSON.stringify(r)).toEqual({ gone: true, left: false });
  expect(results.filter((r) => r.stillAssembling).length).toBe(4);
}, 100_000);
