import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { afterEach, expect, it, vi } from 'vitest';
import { BackupError, backupInCore, createBackup, listSnapshots, sha256, takeBackupLock, tableCounts } from '../src/ops/backup.ts';
import { RestoreError, restoreBackup } from '../src/ops/restore.ts';
import { backupCheck } from '../src/doctor.ts';
import { createCore } from '../src/start.ts';
import { Ledger } from '../src/ledger/db.ts';
import { memoryFixture } from './memory-fixture.ts';
import { present, saveConfig, testConfig, waitFor } from './helpers.ts';
import { SLOW } from './slow.ts';

vi.setConfig({ testTimeout: 30000 * SLOW });
const closers: (() => unknown)[] = [];
afterEach(async () => { for (const close of closers.splice(0).reverse()) await close(); });
const cli = (args: string[]) => spawnSync(process.execPath, ['apps/core/bin/yuan.mjs', ...args], { encoding: 'utf8', timeout: 30000, env: { HOME: tmpdir(), PATH: process.env.PATH, LANG: 'zh_CN.UTF-8' } });
const gitIn = (dir: string, ...args: string[]) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', env: { PATH: process.env.PATH, HOME: dir, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } }).trim();
const counts = (file: string) => { const db = new Database(file, { readonly: true, fileMustExist: true }); try { return tableCounts(db); } finally { db.close(); } };
const tree = (root: string) => existsSync(root) ? readdirSync(root, { recursive: true }).map(String).sort() : [];

// 有账本行、记忆提交、原话、配置的数据目录。
function populated() {
  const f = memoryFixture(); f.writer.ensureMemoryRepo();
  for (const [said, text] of [['我喜欢早上跑步', '喜欢早上跑步'], ['我在做元', '在做元']] as const) {
    const u = f.writer.user(said); f.ledger.recordUser(u);
    f.writer.editMemory('profile.md', () => [{ type: 'add', section: '档案', status: 'stated', text, src: [u.event_id], at: '2026-11-09' }], { by: 'yuan', message: text, srcEventIds: [u.event_id] });
  }
  return f;
}
const at = (i: number) => new Date(Date.UTC(2026, 10, 1 + i, 3, 0, 0));

it('F11 恢复演练：备份 → 恢复到空目录 → 表行数、记忆提交数和 HEAD、原话字节都一致，恢复出的目录能启动', async () => {
  const f = populated();
  mkdirSync(join(f.dataDir, 'looks')); writeFileSync(join(f.dataDir, 'looks/0123456789abcdef.png'), '主人的头像');
  const result = createBackup({ dataDir: f.dataDir, timezone: f.config.timezone, reason: 'manual' });
  expect(result.manifest.memory?.commits).toBeGreaterThanOrEqual(2);
  expect(Object.values(result.manifest.tables).reduce((a, b) => a + b, 0)).toBeGreaterThan(0);
  const target = join(mkdtempSync(join(tmpdir(), 'yuan-restore-')), 'data');
  restoreBackup(result.dir, target);
  expect(counts(join(target, 'ledger.db'))).toEqual(counts(join(f.dataDir, 'ledger.db')));
  expect(gitIn(join(target, 'memory'), 'rev-list', '--all', '--count')).toBe(gitIn(join(f.dataDir, 'memory'), 'rev-list', '--all', '--count'));
  expect(gitIn(join(target, 'memory'), 'rev-parse', 'HEAD')).toBe(gitIn(join(f.dataDir, 'memory'), 'rev-parse', 'HEAD'));
  expect(gitIn(join(target, 'memory'), 'status', '--porcelain')).toBe('');
  expect(readFileSync(join(target, 'memory/profile.md'))).toEqual(readFileSync(join(f.dataDir, 'memory/profile.md')));
  for (const file of tree(join(f.dataDir, 'archive')).filter(p => p.endsWith('.jsonl'))) expect(readFileSync(join(target, 'archive', file))).toEqual(readFileSync(join(f.dataDir, 'archive', file)));
  expect(readFileSync(join(target, 'config/yuan.yaml'))).toEqual(readFileSync(join(f.dataDir, 'config/yuan.yaml')));
  expect(readFileSync(join(target, 'looks/0123456789abcdef.png'), 'utf8')).toBe('主人的头像');
  // 恢复出来的目录能直接启动，启动时读到的原话和记忆与原目录一致。
  const config = testConfig(target, 'http://127.0.0.1:1'); config.models.router = null; saveConfig(target, config);
  const core = await createCore({ dataDir: target, env: { HOME: target, PATH: process.env.PATH }, port: 0, output: () => {}, backupIntervalMs: 3_600_000 }); closers.push(core.close);
  expect(core.port).toBeGreaterThan(0);
});

it('校验值和整份一次算的一样（空文件、1 MiB 上下、大文件），算大文件不把它整个读进内存', () => {
  const dir = mkdtempSync(join(tmpdir(), 'yuan-sha-'));
  const whole = (b: Buffer) => createHash('sha256').update(b).digest('hex');
  for (const size of [0, 1 << 20, (1 << 20) + 1]) {
    const file = join(dir, `f${size}`); const bytes = randomBytes(size); writeFileSync(file, bytes);
    expect(sha256(file), `${size}`).toBe(whole(bytes));
  }
  const size = 64 << 20;
  const big = join(dir, 'big'); const bytes = randomBytes(size); writeFileSync(big, bytes);
  // 子进程里量峰值常驻内存：不受测试进程里别的东西和回收时机影响。maxRSS 单位是 KiB。
  const script = `const { sha256 } = await import(${JSON.stringify(new URL('../src/ops/backup.ts', import.meta.url).href)});
    const before = process.resourceUsage().maxRSS; const hash = sha256(${JSON.stringify(big)});
    console.log(JSON.stringify({ hash, grew: (process.resourceUsage().maxRSS - before) * 1024 }));`;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', timeout: 30000 });
  expect(child.status, child.stderr).toBe(0);
  const out = JSON.parse(child.stdout) as { hash: string; grew: number };
  expect(out.hash).toBe(whole(bytes));
  expect(out.grew).toBeLessThan(size / 2);
});

it('保留 7 份：第 8 份落稳后才删最早的一份；.tmp 和锁不算一份', () => {
  const f = populated(); const tz = f.config.timezone;
  const names = Array.from({ length: 8 }, (_, i) => createBackup({ dataDir: f.dataDir, timezone: tz, reason: 'daily', now: at(i) }));
  expect(names[7]?.pruned).toEqual([names[0]?.name]);
  expect(listSnapshots(f.dataDir)).toEqual(names.slice(1).map(n => n.name));
  expect(readdirSync(join(f.dataDir, 'backups')).filter(n => n.startsWith('.tmp-'))).toEqual([]);
});

it('F13 每一步故障（含磁盘满）：不留半份、旧的 7 份一个字节不少；core 内失败出告警卡 + 日志', () => {
  const f = populated(); const tz = f.config.timezone;
  for (let i = 0; i < 7; i++) createBackup({ dataDir: f.dataDir, timezone: tz, reason: 'daily', now: at(i) });
  const before = listSnapshots(f.dataDir); const beforeTree = tree(join(f.dataDir, 'backups'));
  for (const step of ['ledger', 'memory', 'archive', 'config', 'looks', 'manifest', 'fsync', 'rename']) {
    expect(() => createBackup({ dataDir: f.dataDir, timezone: tz, reason: 'manual', now: at(20), fault: s => { if (s === step) throw new Error(`fault ${s}`); } })).toThrow(BackupError);
    expect(listSnapshots(f.dataDir), step).toEqual(before);
    expect(tree(join(f.dataDir, 'backups')), step).toEqual(beforeTree);
  }
  const events: unknown[] = [];
  const enospc = Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
  const out = backupInCore({ dataDir: f.dataDir, timezone: tz, reason: 'daily', now: at(21), ledger: f.ledger, emit: e => events.push(e), fault: s => { if (s === 'archive') throw enospc; } });
  expect(out).toBeNull();
  expect(listSnapshots(f.dataDir)).toEqual(before); expect(tree(join(f.dataDir, 'backups'))).toEqual(beforeTree);
  const card = f.ledger.db.prepare("SELECT kind,status,body FROM inbox_items WHERE id LIKE 'backup-failed:%'").get() as { kind: string; status: string; body: string };
  expect(card).toMatchObject({ kind: 'alert', status: 'open' });
  expect(JSON.parse(card.body)).toMatchObject({ type: 'backup_failed', title: '备份没做成', text: expect.stringContaining('磁盘空间不足') });
  expect(JSON.parse(card.body).text).toContain('已有的备份没有动');
  expect(events.length).toBeGreaterThan(0);
  const logs = readdirSync(join(f.dataDir, 'logs')).filter(n => n.startsWith('core-')).map(n => readFileSync(join(f.dataDir, 'logs', n), 'utf8')).join('');
  expect(logs).toContain('"backup_failed"'); expect(logs).toContain('"disk_full"');
  // 同一天同类失败只出一张卡。
  backupInCore({ dataDir: f.dataDir, timezone: tz, reason: 'daily', now: at(21), ledger: f.ledger, emit: () => {}, fault: s => { if (s === 'archive') throw enospc; } });
  expect(f.ledger.db.prepare("SELECT COUNT(*) AS n FROM inbox_items WHERE id LIKE 'backup-failed:%'").get()).toEqual({ n: 1 });
});

it('恢复 fail closed：sha 不对、清单外多文件、缺清单、目标非空都拒绝，目标保持原样；CLI 退出码非 0', () => {
  const f = populated();
  const good = createBackup({ dataDir: f.dataDir, timezone: f.config.timezone, reason: 'manual' });
  const root = mkdtempSync(join(tmpdir(), 'yuan-restore-bad-'));
  const variant = (name: string, mutate: (dir: string) => void) => { const dir = join(root, name); cpSync(good.dir, dir, { recursive: true }); mutate(dir); return dir; };
  const tampered = variant('sha', d => { const p = join(d, 'config/yuan.yaml'); writeFileSync(p, `${readFileSync(p, 'utf8')}# 改过\n`); });
  const extra = variant('extra', d => writeFileSync(join(d, 'archive/extra.txt'), 'x'));
  const noManifest = variant('nomanifest', d => writeFileSync(join(d, 'manifest.json'), '{'));
  const flipped = variant('ledger', d => { const p = join(d, 'ledger.db'); const b = readFileSync(p); const i = b.length - 10; b[i] = (b[i] ?? 0) ^ 0xff; writeFileSync(p, b); });
  for (const bad of [tampered, extra, noManifest, flipped]) {
    const target = join(root, `target-${bad.split('/').pop()}`);
    expect(() => restoreBackup(bad, target)).toThrow(RestoreError);
    expect(existsSync(target)).toBe(false);
    expect(readdirSync(root).filter(n => n.includes('.restore-'))).toEqual([]);
  }
  const busy = join(root, 'busy'); mkdirSync(busy); writeFileSync(join(busy, 'keep.txt'), '原来的');
  expect(() => restoreBackup(good.dir, busy)).toThrow(/不是空的/);
  expect(readdirSync(busy)).toEqual(['keep.txt']);
  const r = cli(['--data-dir', f.dataDir, 'restore', tampered, '--to', join(root, 'cli-target')]);
  expect(r.status).not.toBe(0); expect(r.stderr).toContain('校验不过'); expect(existsSync(join(root, 'cli-target'))).toBe(false);
  // 空目录可以作为目标；按名字找 dataDir/backups 下的快照。
  const empty = join(root, 'empty'); mkdirSync(empty);
  const ok = cli(['--data-dir', f.dataDir, 'restore', good.name, '--to', empty]);
  expect(ok.status, ok.stderr).toBe(0); expect(existsSync(join(empty, 'ledger.db'))).toBe(true);
  expect(cli(['--data-dir', f.dataDir, 'restore', good.name]).status).toBe(2);
  expect(cli(['--data-dir', f.dataDir, 'backup', '--to', empty]).status).toBe(2);
});

it('core 在跑时 CLI 备份：不拿 core 锁、core 锁里还是 core 的 pid；同时第二份备份被锁挡住', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'yuan-backup-live-')); const config = testConfig(dir, 'http://127.0.0.1:1'); config.models.router = null; saveConfig(dir, config);
  const core = await createCore({ dataDir: dir, env: { HOME: dir, PATH: process.env.PATH }, port: 0, output: () => {}, backupIntervalMs: 3_600_000 }); closers.push(core.close);
  const lock = readFileSync(join(dir, 'run/core.lock'), 'utf8').trim();
  const r = cli(['--data-dir', dir, 'backup']);
  expect(r.status, r.stderr).toBe(0); expect(r.stdout).toContain('备份好了');
  expect(readFileSync(join(dir, 'run/core.lock'), 'utf8').trim()).toBe(lock); expect(lock).toBe(String(process.pid));
  expect(listSnapshots(dir)).toHaveLength(1);
  const release = takeBackupLock(dir);
  try {
    expect(() => createBackup({ dataDir: dir, timezone: config.timezone, reason: 'manual' })).toThrow(/正在进行/);
    const locked = cli(['--data-dir', dir, 'backup']); expect(locked.status).toBe(1); expect(locked.stderr).toContain('正在进行');
  } finally { release(); }
  expect(existsSync(join(dir, 'backups/.lock'))).toBe(false);
});

it('每日备份：core 闲置时自动做当天第一份，之后当天不再重复', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'yuan-backup-daily-')); const config = testConfig(dir, 'http://127.0.0.1:1'); config.models.router = null; saveConfig(dir, config);
  const core = await createCore({ dataDir: dir, env: { HOME: dir, PATH: process.env.PATH }, port: 0, output: () => {}, backupIntervalMs: 50 }); closers.push(core.close);
  await waitFor(() => listSnapshots(dir).length === 1, 10000);
  await new Promise(r => setTimeout(r, 400));
  expect(listSnapshots(dir)).toHaveLength(1);
  expect(JSON.parse(readFileSync(join(dir, 'backups', present(listSnapshots(dir)[0]), 'manifest.json'), 'utf8')).reason).toBe('daily');
});

it('迁移前备份：旧账本升级前先做一份；备份做不成就不升级、启动失败', async () => {
  const migrations = fileURLToPath(new URL('../migrations/', import.meta.url));
  const files = readdirSync(migrations).filter(n => /^\d+.*\.sql$/.test(n)).sort();
  const latest = Number.parseInt(present(files.at(-1)), 10); const older = Number.parseInt(present(files.at(-2)), 10);
  const oldLedger = (dir: string) => {
    const db = new Database(join(dir, 'ledger.db'));
    for (const file of files.slice(0, -1)) { db.exec(readFileSync(join(migrations, file), 'utf8')); db.pragma(`user_version = ${Number.parseInt(file, 10)}`); }
    db.close();
  };
  const dir = mkdtempSync(join(tmpdir(), 'yuan-premig-')); const config = testConfig(dir, 'http://127.0.0.1:1'); config.models.router = null; saveConfig(dir, config);
  oldLedger(dir);
  const core = await createCore({ dataDir: dir, env: { HOME: dir, PATH: process.env.PATH }, port: 0, output: () => {}, backupIntervalMs: 3_600_000 }); closers.push(core.close);
  const snap = listSnapshots(dir); expect(snap).toHaveLength(1);
  const manifest = JSON.parse(readFileSync(join(dir, 'backups', present(snap[0]), 'manifest.json'), 'utf8'));
  expect(manifest).toMatchObject({ reason: 'pre_migration', migration_version: older });
  // 新账本（user_version=0）不触发迁移前备份。
  const fresh = mkdtempSync(join(tmpdir(), 'yuan-premig-fresh-')); const called: number[] = [];
  new Ledger(fresh, { beforeMigrate: (_db, v) => called.push(v) }).close(); expect(called).toEqual([]);

  const bad = mkdtempSync(join(tmpdir(), 'yuan-premig-bad-')); const c2 = testConfig(bad, 'http://127.0.0.1:1'); c2.models.router = null; saveConfig(bad, c2);
  oldLedger(bad); closers.push(takeBackupLock(bad)); // 另一份备份正占着锁
  await expect(createCore({ dataDir: bad, env: { HOME: bad, PATH: process.env.PATH }, port: 0, output: () => {} })).rejects.toThrow(/升级账本前的备份没做成/);
  const db = new Database(join(bad, 'ledger.db'), { readonly: true }); expect(db.pragma('user_version', { simple: true })).toBe(older); db.close();
  expect(older).toBeLessThan(latest);
  const logs = readdirSync(join(bad, 'logs')).filter(n => n.startsWith('core-')).map(n => readFileSync(join(bad, 'logs', n), 'utf8')).join('');
  expect(logs).toContain('"pre_migration"');
  expect(listSnapshots(bad)).toEqual([]);
});

it('doctor：没有备份或最近一次超过 3 天告警，3 天内通过', () => {
  const f = populated(); const now = new Date();
  expect(backupCheck(f.dataDir, now)).toMatchObject({ level: 'warn', detail: '还没有备份' });
  createBackup({ dataDir: f.dataDir, timezone: f.config.timezone, reason: 'manual', now });
  expect(backupCheck(f.dataDir, now).level).toBe('ok');
  expect(backupCheck(f.dataDir, new Date(now.getTime() + 2.9 * 86_400_000)).level).toBe('ok');
  expect(backupCheck(f.dataDir, new Date(now.getTime() + 3.1 * 86_400_000))).toMatchObject({ level: 'warn', detail: expect.stringContaining('超过 3 天') });
});
