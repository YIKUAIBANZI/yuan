import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, expect, it } from 'vitest';
import { Ledger } from '../src/ledger/db.ts';

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

it('0050 升到 0051：旧的两条定时都在，conv 是 NULL（落在主线）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'yuan-mig-')); dirs.push(dir);
  const db = new Database(join(dir, 'ledger.db'));
  const migrations = new URL('../migrations/', import.meta.url);
  for (const f of readdirSync(migrations).filter((f) => Number(f.slice(0, 4)) <= 50).sort()) db.exec(readFileSync(new URL(f, migrations), 'utf8'));
  db.pragma('user_version = 50');
  const cols = (db.prepare('PRAGMA table_info(schedules)').all() as { name: string }[]).map((c) => c.name);
  expect(cols).not.toContain('conv');
  const ins = db.prepare("INSERT INTO schedules (id,name,kind,cron,at,prompt,enabled,next_at,created_at,updated_at) VALUES (?,?,?,?,?,?,1,?,'2026-12-01T00:00:00Z','2026-12-01T00:00:00Z')");
  ins.run('sch-1', '喝水', 'cron', '0 10 * * *', null, '提醒喝水', '2026-12-05T02:00:00Z');
  ins.run('sch-2', '体检', 'once', null, '2026-12-20T01:00:00Z', '去体检', '2026-12-20T01:00:00Z');
  db.close();
  const ledger = new Ledger(dir);
  try {
    expect(ledger.db.pragma('user_version', { simple: true })).toBeGreaterThanOrEqual(51);
    expect(ledger.db.prepare('SELECT id,name,prompt,conv FROM schedules ORDER BY id').all()).toEqual([
      { id: 'sch-1', name: '喝水', prompt: '提醒喝水', conv: null }, { id: 'sch-2', name: '体检', prompt: '去体检', conv: null }]);
  } finally { ledger.db.close(); }
});
