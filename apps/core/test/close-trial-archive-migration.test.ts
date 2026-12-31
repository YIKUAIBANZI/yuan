import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { expect, it } from 'vitest';
import { Ledger } from '../src/ledger/db.ts';

it('0077：旧账本升上来，还开着的「试用时被纠正、要不要归档」收掉，90 天没用的和已了结的不动', () => {
  const d = mkdtempSync(join(tmpdir(), 'yuan-0077-'));
  new Ledger(d).close();
  const old = new Database(join(d, 'ledger.db'));
  const put = old.prepare("INSERT INTO learned (kind,artifact,line,action,at,settled_at,settled_as) VALUES ('skill_archive',?,?,'approve','now',?,?)");
  put.run('skill:周报', '「周报」试用时被你纠正过，要不要归档', null, null);
  put.run('skill:旧技能', '「旧技能」90 天没用过，要不要归档', null, null);
  put.run('skill:月报', '「月报」试用时被你纠正过，要不要归档', 'then', 'approve');
  old.exec('DROP TABLE ticket_versions; DROP INDEX events_quota; DROP INDEX tickets_bot; DROP INDEX inbound_assign; DROP INDEX tickets_uses; ALTER TABLE bots DROP COLUMN folder; ALTER TABLE plans DROP COLUMN project_dir; DROP INDEX events_usage'); old.pragma('user_version = 76'); old.close();

  const ledger = new Ledger(d);
  const rows = ledger.db.prepare('SELECT artifact,settled_at,settled_as FROM learned ORDER BY id').all() as { artifact: string; settled_at: string | null; settled_as: string | null }[];
  expect(rows).toEqual([
    { artifact: 'skill:周报', settled_at: expect.any(String), settled_as: 'reject' },
    { artifact: 'skill:旧技能', settled_at: null, settled_as: null },
    { artifact: 'skill:月报', settled_at: 'then', settled_as: 'approve' },
  ]);
  ledger.close(); rmSync(d, { recursive: true, force: true });
});
