import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, expect, it } from 'vitest';
import { Ledger } from '../src/ledger/db.ts';

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

it('0051 升到 0052：旧的工人票原样保留，bot_id 为空', () => {
  const dir = mkdtempSync(join(tmpdir(), 'yuan-mig-')); dirs.push(dir);
  const db = new Database(join(dir, 'ledger.db'));
  const migrations = new URL('../migrations/', import.meta.url);
  for (const f of readdirSync(migrations).filter((f) => Number(f.slice(0, 4)) <= 51).sort()) db.exec(readFileSync(new URL(f, migrations), 'utf8'));
  db.pragma('user_version = 51');
  db.prepare('INSERT INTO tickets(id,title,goal,status,mandate,created_at,updated_at) VALUES(?,?,?,?,?,?,?)').run('tk-w', '工人的票', '目标', 'queued', '{}', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z');
  db.close();
  const ledger = new Ledger(dir);
  try {
    expect(ledger.db.pragma('user_version', { simple: true })).toBeGreaterThanOrEqual(52);
    expect(ledger.db.prepare('SELECT id,title,status,bot_id FROM tickets').all()).toEqual([{ id: 'tk-w', title: '工人的票', status: 'queued', bot_id: null }]);
  } finally { ledger.db.close(); }
});
