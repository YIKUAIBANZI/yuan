import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, expect, it, vi } from 'vitest';
import { Ledger } from '../../src/ledger/db.ts';
import { redact } from '../../src/memory/redact.ts';
import { createBackup } from '../../src/ops/backup.ts';

// 随机源换成固定种子：后缀怎么取都能复现。
const rng = vi.hoisted(() => ({ a: 12345, next() { this.a = (Math.imul(this.a, 1664525) + 1013904223) >>> 0; return this.a / 4294967296; } }));
vi.mock('node:crypto', async (orig) => {
  const actual = await orig<typeof import('node:crypto')>();
  return { ...actual, randomInt: (a: number, b?: number) => { const [lo, hi] = b === undefined ? [0, a] : [a, b]; return lo + Math.floor(rng.next() * (hi - lo)); },
    randomBytes: (n: number) => Buffer.from(Array.from({ length: n }, () => Math.floor(rng.next() * 256))) };
});

const dir = mkdtempSync(join(tmpdir(), 'yuan-prop-backup-'));
new Ledger(dir).close();
afterAll(() => rmSync(dir, { recursive: true, force: true }));

it('任意时刻备份出来的目录名，过脱敏器原样不动', () => {
  const names = new Set<string>();
  for (let i = 0; i < 220; i++) {
    const now = new Date(Date.UTC(2026, 0, 1) + Math.floor(rng.next() * 3 * 365 * 86_400_000));
    const { name } = createBackup({ dataDir: dir, timezone: 'Asia/Shanghai', reason: 'manual', now, keep: 1 });
    names.add(name);
    for (const said of [`backups/${name}`, `备份好了：/Users/me/yuan-data/backups/${name}`]) expect(redact(said).text).toBe(said);
  }
  expect(names.size).toBe(220);
}, 60_000);
