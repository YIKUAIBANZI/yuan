import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { takeBackupLock } from '../../src/ops/backup-lock.ts';
import { everyOne } from './kit.ts';

// 在读锁和删锁之间插一步，只能从 fs 这层下手。
const hook = vi.hoisted(() => ({ after: undefined as undefined | (() => void) }));
vi.mock('node:fs', async (actual) => {
  const fs = await actual<typeof import('node:fs')>();
  return { ...fs, readFileSync: ((...args: Parameters<typeof fs.readFileSync>) => {
    const out = fs.readFileSync(...args);
    if (String(args[0]).endsWith('.lock')) { const run = hook.after; hook.after = undefined; run?.(); }
    return out;
  }) as typeof fs.readFileSync };
});

const dead = () => spawnSync(process.execPath, ['-e', '']).pid as number;
function locked(content: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'yuan-prop-lock-'));
  mkdirSync(join(dir, 'backups'));
  writeFileSync(join(dir, 'backups', '.lock'), content);
  return dir;
}

test('持锁期间拿不到，放开后能拿；坏内容和已死进程的旧锁能接管', () => {
  const n = everyOne(['', '垃圾', '0', '-1', '1.5', `${dead()}`], (content) => {
    const dir = locked(content);
    const release = takeBackupLock(dir);
    expect(() => takeBackupLock(dir)).toThrow('正在进行');
    release();
    expect(existsSync(join(dir, 'backups', '.lock'))).toBe(false);
    takeBackupLock(dir)();
  });
  expect(n).toBe(6);
});

test('锁里的进程号被无关进程占用时，备份锁仍能拿到', async () => {
  const other = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)']);
  await once(other, 'spawn');
  try {
    expect(() => takeBackupLock(locked(`${other.pid}\n`))()).not.toThrow();
    expect(() => takeBackupLock(locked(`${other.pid} Thu Nov  5 01:02:03 2026`))()).not.toThrow();
  } finally { other.kill(); }
});

test('拿着锁的是另一个还活着的进程，时区和语言不一样也认得，拿不到；它一死就能接管', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'yuan-prop-lock-'));
  const lock = new URL('../../src/ops/backup-lock.ts', import.meta.url).href;
  const holder = spawn(process.execPath, ['--no-warnings', '--input-type=module', '-e', `const { takeBackupLock } = await import(${JSON.stringify(lock)}); takeBackupLock(${JSON.stringify(dir)}); console.log('held'); setInterval(() => {}, 1000);`],
    { env: { ...process.env, TZ: 'America/New_York', LC_ALL: 'zh_CN.UTF-8' }, stdio: ['ignore', 'pipe', 'inherit'] });
  try {
    await once(holder.stdout, 'data');
    expect(() => takeBackupLock(dir)).toThrow('正在进行');
  } finally { holder.kill('SIGKILL'); await once(holder, 'exit'); }
  takeBackupLock(dir)();
});

test('两边同时撞见陈锁，只有一边能拿到', () => {
  const dir = locked(`${dead()}\n`);
  let second: (() => void) | undefined;
  hook.after = () => { second = takeBackupLock(dir); };
  let first: (() => void) | undefined;
  try { first = takeBackupLock(dir); } catch { first = undefined; }
  expect(second).toBeDefined();
  expect([first, second].filter(Boolean)).toHaveLength(1);
});
