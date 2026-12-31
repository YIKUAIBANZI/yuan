import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { describe, expect, it } from 'vitest';
import { platform } from '../../src/platform/index.ts';
import { host } from '../../src/platform/windows/host.ts';
import { installFloorShims } from '../../src/workers/floor-shims.ts';
import { waitFor, warmed } from '../helpers.ts';

const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const temp = () => mkdtempSync(join(tmpdir(), 'yuan-win-'));
// 打印收到的参数。
const PRINT = 'process.stdout.write(JSON.stringify(process.argv.slice(2)))';
const ARGS = ['带 空格', 'say "hi"', '100%', '%PATH%', 'a&b|c', '(x)^!', '中文', 'C:\\dir\\', ''];

describe.skipIf(platform.info.os !== 'windows')('只有 Windows 上的事', () => {
  /** 照 npm 装出来的样子放一个 .cmd 垫片。 */
  function npmShim() {
    const dir = temp(); const cli = join(dir, 'node_modules', 'pkg', 'cli.js');
    mkdirSync(join(dir, 'node_modules', 'pkg'), { recursive: true }); writeFileSync(cli, PRINT);
    writeFileSync(join(dir, 'tool.cmd'), '@ECHO off\r\nSETLOCAL\r\nSET "_prog=node"\r\n"%_prog%"  "%dp0%\\node_modules\\pkg\\cli.js" %*\r\n');
    return { dir, cli };
  }

  it('npm 的 .cmd 垫片解到它真正指的程序，参数原样到', () => {
    const { dir, cli } = npmShim();
    expect(platform.shell.find('tool', [dir])).toBe(cli);
    const r = platform.proc.runSync(join(dir, 'tool.cmd'), ARGS, {});
    expect(JSON.parse(r.stdout)).toEqual(ARGS);
  });

  it('认不出真程序的批处理经 cmd 跑，空格、引号、%、&、中文原样到', () => {
    const dir = temp(); writeFileSync(join(dir, 'print.js'), PRINT);
    writeFileSync(join(dir, 'plain.cmd'), `@"${process.execPath}" "${join(dir, 'print.js')}" %*\r\n`);
    const r = platform.proc.runSync(join(dir, 'plain.cmd'), ARGS, {});
    expect(r.status, r.stderr).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual(ARGS);
  });

  it('direct：垫片换成真程序，找不到就抛 ENOENT', () => {
    const { dir, cli } = npmShim(); const env = { PATH: dir };
    expect(platform.proc.direct('tool', ['a'], env)).toEqual({ command: process.execPath, args: [cli, 'a'] });
    expect(() => platform.proc.direct('没有这个', [], env)).toThrow(expect.objectContaining({ code: 'ENOENT' }));
  });

  it('助手还没热时就起了的子孙也管得到：组长不被误杀，停的时候一个不剩', async () => {
    const pids = join(mkdtempSync(join(tmpdir(), 'yuan-cold-')), 'pids');
    const child = `const g = require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' }); require('node:fs').writeFileSync(${JSON.stringify(pids)}, process.pid + ' ' + g.pid); setInterval(() => {}, 1000);`;
    const leader = `require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(child)}], { stdio: 'ignore', detached: true }).unref(); setInterval(() => {}, 1000);`;
    const real = host.call; let assigned = false;
    // 等子孙都起来了才让它进 Job。
    host.call = async (op, args) => { if (op === 'assign') { await waitFor(() => existsSync(pids) && readFileSync(pids, 'utf8').includes(' ')); await delay(200); } const r = await real(op, args); if (op === 'assign') assigned = true; return r; };
    try {
      const group = platform.proc.startGroup(process.execPath, ['-e', leader], { stdio: ['ignore', 'pipe', 'pipe'] }).pid as number;
      await waitFor(() => assigned);
      const all = [group, ...readFileSync(pids, 'utf8').split(' ').map(Number)];
      expect(all.map((pid) => alive(pid))).toEqual([true, true, true]);
      await platform.proc.terminate(group);
      await waitFor(() => !all.some((pid) => alive(pid)));
    } finally { host.call = real; }
  });
  it('一拍里连着起十二组 Git Bash，各自放一个后台进程：停了一个不漏，同步等也等得到', async () => {
    await warmed();
    const started = Array.from({ length: 12 }, () => {
      const child = platform.proc.startGroup(platform.shell.sh(), ['-c', '(true | cat); sleep 30 & cat /proc/$!/winpid; wait'], { env: platform.shell.env({ ...process.env }), stdio: ['ignore', 'pipe', 'pipe'] });
      let out = ''; child.stdout.setEncoding('utf8').on('data', (text: string) => { out += text; });
      return { group: child.pid as number, said: () => out };
    });
    await waitFor(() => started.every((one) => one.said().includes('\n')));
    const all = started.flatMap((one) => [one.group, Number(one.said())]);
    expect(all.every((pid) => alive(pid))).toBe(true);
    for (const { group } of started) platform.proc.terminateSync(group);
    // 对账就是这样同步等的，事件循环一直不转。
    for (const end = Date.now() + 3000; all.some((pid) => alive(pid)) && Date.now() < end;) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    expect(all.filter((pid) => alive(pid))).toEqual([]);
  });
  it('进了 Job 的一组，kill 不卡住 core，马上就没', async () => {
    const start = () => platform.proc.startGroup(process.execPath, ['-e', 'console.log(1); setInterval(() => {}, 1000)'], { stdio: ['ignore', 'pipe', 'pipe'] });
    await warmed();
    const child = start(); const closed = new Promise((done) => { child.once('close', done); });
    await new Promise((done) => { child.stdout.once('data', done); });
    await delay(500);
    const at = Date.now(); platform.proc.kill(child.pid as number);
    expect(Date.now() - at).toBeLessThan(100);
    await closed;
  });

  const system32 = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32');
  it.each([
    ['PowerShell', join(system32, 'WindowsPowerShell', 'v1.0', 'powershell.exe'), (command: string) => ['-NoProfile', '-NonInteractive', '-Command', `${command}; exit $LASTEXITCODE`]],
    ['cmd', join(system32, 'cmd.exe'), (command: string) => ['/d', '/c', command]],
  ])('从 %s 里敲 git push 被拦，git status 放行', (_name, shell, args) => {
    const dir = temp(); const repo = join(dir, 'repo'); execFileSync('git', ['init', '-q', repo]);
    const shims = installFloorShims(dir); const log = join(dir, 'floor.log'); writeFileSync(log, '');
    const env = { ...process.env, PATH: [shims.dir, process.env.PATH].join(delimiter), YUAN_FLOOR_LOG: log };
    const status = spawnSync(shell, args('git status'), { cwd: repo, env, encoding: 'utf8' });
    expect(status.status, status.stderr).toBe(0);
    expect(readFileSync(log, 'utf8')).toBe('');
    expect(spawnSync(shell, args('git push origin main'), { cwd: repo, env }).status).toBe(1);
    expect(readFileSync(log, 'utf8')).toBe('push\tgit push origin main\n');
  });

  it('onStopRequest 听着的时候 requestStop 叫得到；收掉以后请不动就抛', async () => {
    const dir = temp(); let stops = 0;
    const off = platform.service.onStopRequest(dir, () => { stops++; });
    await platform.service.requestStop(dir, process.pid);
    await waitFor(() => stops === 1);
    off();
    await expect(platform.service.requestStop(dir, process.pid)).rejects.toThrow();
    expect(stops).toBe(1);
  });

  it('给主人粘贴的命令：带空格和引号的照 PowerShell 的写法', () => {
    expect(platform.service.typed(['C:\\Program Files\\y\\yuan.cmd', '--data-dir', "D:\\it's"], 'C:\\Users\\x')).toBe("& 'C:\\Program Files\\y\\yuan.cmd' --data-dir 'D:\\it''s'");
  });
});
