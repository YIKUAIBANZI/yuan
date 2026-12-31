import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeAll, expect, it } from 'vitest';
import { runDirect } from '../../src/agent/hands/sandbox.ts';
import { confirmProcessExit } from '../../src/ledger/reconcile.ts';
import { present, waitFor, warmed } from '../helpers.ts';
import { product } from './kit.ts';
import { platform } from '../../src/platform/index.ts';
import { SLOW } from '../slow.ts';
import { pooled } from './workers3-shim-rig.ts';
import { procRig } from './workers2-proc-rig.ts';

beforeAll(warmed);
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const WAYS = ['stop', 'error', 'exit', 'cancel', 'cancel-ignored', 'core-close', 'restart', 'restart-leader-gone'] as const;

it('不管这一轮怎么结束，工人派生的子孙进程一个不剩', async () => {
  // 两层（子和孙）一起查，单层是它的一部分。不理 SIGTERM 的每种结束都查，听话的只查三条杀进程的路。
  const cases = [...product(WAYS, [true]), ...product(['stop', 'cancel', 'restart'] as const, [false])];
  const spawned: number[] = [];
  const failures = await Promise.all(cases.map(async ([way, ignoreTerm]) => {
    const depth = 2;
    let pids = '';
    const ends = way === 'stop' || way === 'error' || way === 'exit' ? way : 'hang';
    const { f, settled } = procRig((dir) => ({ pids: (pids = join(dir, 'pids')), ignoreTerm, depth, end: ends, cancel: way === 'cancel-ignored' ? 'ignore' : 'answer' }), way === 'cancel-ignored' ? 'ignore-cancel' : 'normal');
    const read = () => existsSync(pids) ? readFileSync(pids, 'utf8').split('\n').filter(Boolean).map(Number) : [];
    await f.execute('start_assignment');
    if (ends === 'hang') await waitFor(() => read().length >= depth);
    if (way === 'cancel' || way === 'cancel-ignored') { f.tickets.cancel('stop', f.ticket.id); await f.execute('send_cancel'); }
    if (way === 'core-close') await f.runner.close();
    if (way === 'restart' || way === 'restart-leader-gone') {
      const a = f.latest();
      if (way === 'restart-leader-gone') { process.kill(present(a.pid), 'SIGKILL'); await waitFor(() => !alive(present(a.pid))); }
      expect(confirmProcessExit(a, true)).toBe(true);
    } else await settled();
    const mine = read(); spawned.push(...mine);
    // 被杀的孤儿要等 launchd 收尸。
    await waitFor(() => !mine.some(alive), 2000).catch(() => {});
    const left = mine.filter(alive);
    for (const pid of left) process.kill(pid, 'SIGKILL');
    return left.length ? `${way} 忽略SIGTERM=${ignoreTerm}：还活着 ${left.length} 个` : null;
  }));
  expect(failures.filter(Boolean).join('\n')).toBe('');
  expect(spawned).toHaveLength((WAYS.length + 3) * 2);
});

it('管道命令超时，超时前写出的字都交得回来，后面的命令不再跑', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'yuan-pipe-'));
  // 生产端写完就挂住；过滤器攒着不吐的也在内。
  const producers = [
    'echo MARK-A; echo MARK-B; exec sleep 20',
    'echo MARK-A; sleep 20 & echo MARK-B; wait',
    "trap '' TERM; echo MARK-A; echo MARK-B; exec sleep 20",
    'echo MARK-A; echo MARK-B; sleep 20; echo LATE',
    'echo MARK-A; (echo MARK-B; exec sleep 20)',
  ];
  const filters = ['', '| tail -40', '| head -100', '| grep MARK', "| sed 's/^/> /'", '| sort', "| awk '{print}'", '| cat | tail -5', '2>&1 | tee /dev/null | tail -9', '| uniq | cut -c1-80 | tr a-z a-z'];
  const nexts = ['; touch', '&& touch', '|| touch'];
  const cases = [...product(producers, filters, [0, 1, 2])].filter((_, i) => i % 3 === 0);
  try {
    const failures: string[] = [];
    // Windows 上起一个 bash 要几百毫秒，五十个一起起，还没写出字就到点了。
    await pooled(cases, async ([producer, filter, next], i) => {
      let out = ''; const cwd = join(dir, String(i)); mkdirSync(cwd);
      const command = `(${producer}) ${filter} ${nexts[next]} after`;
      const err = await runDirect({ command, cwd, env: { PATH: '/bin:/usr/bin' }, timeoutMs: 700 * SLOW, onData: (d) => { out += d; } }).then(() => '没超时', (e: Error) => e.message);
      const bad = [!err.startsWith('timeout:') && err, !out.includes('MARK-A') && '丢了 A', !out.includes('MARK-B') && '丢了 B', existsSync(join(cwd, 'after')) && '后面的命令跑了', out.includes('LATE') && '超时后还在写'].filter(Boolean);
      if (bad.length) failures.push(`${command} → ${bad.join('、')}`);
    }, platform.info.os === 'windows' ? 6 : cases.length);
    expect(failures.join('\n')).toBe('');
    expect(cases).toHaveLength(50);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it('超时的命令是 tail -f f.log | tail -40 时，已经写出的字也交得回来', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'yuan-follow-'));
  try {
    writeFileSync(join(dir, 'f.log'), 'MARK-A\n');
    let out = '';
    await runDirect({ command: 'tail -f f.log | tail -40', cwd: dir, env: { PATH: '/bin:/usr/bin' }, timeoutMs: 700 * SLOW, onData: (d) => { out += d; } }).catch(() => {});
    expect(out).toContain('MARK-A');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
